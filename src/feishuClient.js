import { config } from "./config.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import http from "node:http";
import https from "node:https";
import { once } from "node:events";

const FEISHU_BASE_URL = "https://open.feishu.cn/open-apis";
const FEISHU_AUTH_URL = "https://accounts.feishu.cn/open-apis/authen/v1/authorize";
const USER_TOKEN_PATH = path.join(config.rootDir, "data", "feishu-user-token.json");
const USER_TOKEN_ENV_KEY = "FEISHU_USER_TOKEN_B64";
const USER_TOKEN_REFRESH_LEEWAY_MS = 30 * 60 * 1000;
const FEISHU_JSON_TIMEOUT_MS = 30_000;
const FEISHU_BINARY_TIMEOUT_MS = 120_000;
const UPSTASH_TIMEOUT_MS = 15_000;

async function fetchWithTimeout(url, options = {}, timeoutMs) {
  try {
    return await fetch(url, {
      ...options,
      signal: options.signal || AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      throw new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
    throw error;
  }
}

let cachedTenantToken = null;
let cachedTenantTokenExpiresAt = 0;
let cachedUserToken = null;
let userTokenRefreshPromise = null;

async function requestJson(url, options = {}) {
  const response = await fetchWithTimeout(url, {
    ...options,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...(options.headers || {})
    }
  }, FEISHU_JSON_TIMEOUT_MS);
  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    const contentType = response.headers.get("content-type") || "unknown";
    throw new Error(`Feishu API returned non-JSON response (HTTP ${response.status}, content-type ${contentType})`);
  }
  if (!response.ok || (data.code && data.code !== 0)) {
    const message = data.msg || data.message || response.statusText;
    throw new Error(`Feishu API failed: ${message}`);
  }
  return data;
}

async function requestBinary(url, options = {}, destination) {
  const response = await fetchWithTimeout(url, options, FEISHU_BINARY_TIMEOUT_MS);
  const contentType = response.headers.get("content-type") || "application/octet-stream";

  if (!response.ok) {
    let message = response.statusText;
    try {
      const reader = response.body?.getReader();
      const first = await reader?.read();
      await reader?.cancel();
      const text = Buffer.from(first?.value || []).subarray(0, 8192).toString("utf8");
      const data = text ? JSON.parse(text) : {};
      message = data.msg || data.message || message;
    } catch {
      // Binary or empty error bodies do not need extra parsing.
    }
    throw new Error(message);
  }

  const hash = crypto.createHash("sha256");
  let bytes = 0;
  await pipeline(Readable.fromWeb(response.body), new Transform({
    transform(chunk, encoding, callback) {
      bytes += chunk.length;
      if (bytes > destination.maxBytes) return callback(new Error("Mail attachment storage budget exceeded; no mail sent"));
      hash.update(chunk);
      callback(null, chunk);
    }
  }), fs.createWriteStream(destination.file, { mode: 0o600 }));
  return { contentType, file: destination.file, bytes, hash: hash.digest("hex") };
}

export async function getTenantAccessToken() {
  const now = Date.now();
  if (cachedTenantToken && cachedTenantTokenExpiresAt > now + 60_000) {
    return cachedTenantToken;
  }

  const data = await requestJson(`${FEISHU_BASE_URL}/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    body: JSON.stringify({
      app_id: config.feishu.appId,
      app_secret: config.feishu.appSecret
    })
  });

  cachedTenantToken = data.tenant_access_token;
  cachedTenantTokenExpiresAt = now + Number(data.expire || 7200) * 1000;
  return cachedTenantToken;
}

export async function feishuApi(path, options = {}) {
  const token = await getTenantAccessToken();
  return requestJson(`${FEISHU_BASE_URL}${path}`, {
    ...options,
    headers: {
      authorization: `Bearer ${token}`,
      ...(options.headers || {})
    }
  });
}

async function downloadFeishuMedia(fileToken, fallbackName, destination) {
  const token = await getTenantAccessToken();
  const media = await requestBinary(`${FEISHU_BASE_URL}/drive/v1/medias/${encodeURIComponent(fileToken)}/download`, {
    headers: {
      authorization: `Bearer ${token}`
    }
  }, destination);

  return {
    filename: fallbackName,
    ...media
  };
}

export async function downloadFeishuMediaWithUserFallback(fileToken, fallbackName, destination) {
  try {
    return await downloadFeishuMedia(fileToken, fallbackName, destination);
  } catch (tenantError) {
    const token = await getUserAccessToken();
    const media = await requestBinary(`${FEISHU_BASE_URL}/drive/v1/medias/${encodeURIComponent(fileToken)}/download`, {
      headers: {
        authorization: `Bearer ${token}`
      }
    }, destination);
    return {
      filename: fallbackName,
      ...media,
      tenantError: tenantError.message
    };
  }
}

export async function downloadDirectUrlAttachment(url, fallbackName, destination) {
  const media = await requestBinary(url, {}, destination);
  return {
    filename: fallbackName,
    ...media
  };
}

export async function exportFeishuDriveFile({ token, type, fileExtension, filename }, destination) {
  const task = await userFeishuApi("/drive/v1/export_tasks", {
    method: "POST",
    body: JSON.stringify({
      file_extension: fileExtension,
      token,
      type
    })
  });
  const ticket = task.data?.ticket || task.ticket;
  if (!ticket) {
    throw new Error("Feishu export task did not return a ticket");
  }

  let fileToken = "";
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 1000));
    const status = await userFeishuApi(`/drive/v1/export_tasks/${encodeURIComponent(ticket)}?token=${encodeURIComponent(token)}`);
    const result = status.data?.result || status.data || status;
    fileToken = result.file_token || result.fileToken || "";
    const jobStatus = result.job_status || result.jobStatus || result.status;
    if (fileToken) break;
    if (jobStatus === 3 || jobStatus === "failed" || jobStatus === "fail") {
      throw new Error(`Feishu export task failed: ${JSON.stringify(result)}`);
    }
  }

  if (!fileToken) {
    throw new Error("Feishu export task timed out before returning file_token");
  }

  const userToken = await getUserAccessToken();
  const media = await requestBinary(`${FEISHU_BASE_URL}/drive/v1/export_tasks/file/${encodeURIComponent(fileToken)}/download`, {
    headers: {
      authorization: `Bearer ${userToken}`
    }
  }, destination);
  return {
    filename,
    ...media
  };
}

export function buildFeishuOAuthUrl({ redirectUri, state }) {
  const url = new URL(FEISHU_AUTH_URL);
  url.searchParams.set("client_id", config.feishu.appId);
  url.searchParams.set("app_id", config.feishu.appId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", state);
  url.searchParams.set("scope", [
    "offline_access",
    "mail:user_mailbox:readonly",
    "mail:user_mailbox.message:send",
    "mail:user_mailbox.message:readonly"
  ].join(" "));
  return url.toString();
}

export function createOAuthState() {
  return crypto.randomBytes(18).toString("hex");
}

export async function exchangeOAuthCode({ code, redirectUri }) {
  const data = await requestJson(`${FEISHU_BASE_URL}/authen/v2/oauth/token`, {
    method: "POST",
    body: JSON.stringify({
      grant_type: "authorization_code",
      client_id: config.feishu.appId,
      client_secret: config.feishu.appSecret,
      code,
      redirect_uri: redirectUri
    })
  });

  return await saveUserToken(data.data || data);
}

export async function refreshUserAccessToken(refreshToken) {
  const data = await requestJson(`${FEISHU_BASE_URL}/authen/v2/oauth/token`, {
    method: "POST",
    body: JSON.stringify({
      grant_type: "refresh_token",
      client_id: config.feishu.appId,
      client_secret: config.feishu.appSecret,
      refresh_token: refreshToken
    })
  });

  return await saveUserToken(data.data || data);
}

export async function getUserAccessToken() {
  const stored = await readUserToken();
  const now = Date.now();
  if (!stored?.access_token && !stored?.refresh_token) {
    throw new Error("Missing Feishu user authorization. Open /oauth/feishu/start first.");
  }

  if (stored.access_token && stored.access_token_expires_at > now + USER_TOKEN_REFRESH_LEEWAY_MS) {
    return stored.access_token;
  }

  if (!hasUsableRefreshToken(stored, now)) {
    if (stored.access_token && stored.access_token_expires_at > now + 60_000) {
      return stored.access_token;
    }
    throw new Error("Feishu user access token expired and no refresh token was returned. Please reauthorize.");
  }

  try {
    const refreshed = await refreshUserTokenOnce(stored);
    return refreshed.access_token;
  } catch (error) {
    if (stored.access_token && stored.access_token_expires_at > now + 60_000) {
      return stored.access_token;
    }
    throw error;
  }
}

export async function getUserAuthStatus() {
  let stored = null;
  let readError = "";
  let refreshError = "";
  try {
    stored = await readUserToken();
    if (shouldRefreshUserToken(stored)) {
      try {
        stored = await refreshUserTokenOnce(stored);
      } catch (error) {
        refreshError = error.message;
      }
    }
  } catch (error) {
    readError = error.message;
  }

  return {
    authorized: Boolean(stored?.access_token || stored?.refresh_token),
    hasRefreshToken: Boolean(stored?.refresh_token),
    accessTokenValid: Boolean(stored?.access_token && stored.access_token_expires_at > Date.now() + 60_000),
    refreshTokenValid: Boolean(stored?.refresh_token && stored.refresh_token_expires_at > Date.now() + 60_000),
    persistentStoreConfigured: isUpstashConfigured(),
    persistentStore: isUpstashConfigured() ? "upstash" : "local",
    ...(readError ? { readError } : {}),
    ...(refreshError ? { refreshError } : {})
  };
}

export function shouldRefreshUserToken(stored, now = Date.now()) {
  if (!stored?.access_token) return hasUsableRefreshToken(stored, now);
  return stored.access_token_expires_at <= now + USER_TOKEN_REFRESH_LEEWAY_MS
    && hasUsableRefreshToken(stored, now);
}

function hasUsableRefreshToken(stored, now = Date.now()) {
  return Boolean(
    stored?.refresh_token
    && stored.refresh_token_expires_at > now + 60_000
  );
}

async function refreshUserTokenOnce(stored) {
  if (!userTokenRefreshPromise) {
    userTokenRefreshPromise = refreshUserAccessToken(stored.refresh_token)
      .finally(() => {
        userTokenRefreshPromise = null;
      });
  }
  return userTokenRefreshPromise;
}

export async function exportUserTokenForRenderEnv() {
  const stored = await readUserToken();
  if (!stored?.access_token && !stored?.refresh_token) {
    return {
      ok: false,
      reason: "Missing Feishu user authorization. Open /oauth/feishu/start first."
    };
  }

  return {
    ok: true,
    envKey: USER_TOKEN_ENV_KEY,
    envValue: Buffer.from(JSON.stringify(stored), "utf8").toString("base64url"),
    status: await getUserAuthStatus()
  };
}

export async function userFeishuApi(path, options = {}) {
  const token = await getUserAccessToken();
  return requestJson(`${FEISHU_BASE_URL}${path}`, {
    ...options,
    headers: {
      authorization: `Bearer ${token}`,
      ...(options.headers || {})
    }
  });
}

export async function sendFeishuMail({ to, cc = [], subject, html, attachments = [] }) {
  if (!config.feishu.senderMailboxId) {
    throw new Error("Missing FEISHU_SENDER_MAILBOX_ID");
  }

  const { body, length } = buildMailRequest({
    from: config.feishu.senderMailboxId,
    fromName: config.feishu.senderDisplayName,
    to,
    cc,
    subject,
    html,
    attachments
  });

  return postMailRequest(FEISHU_BASE_URL + "/mail/v1/user_mailboxes/" + encodeURIComponent(config.feishu.senderMailboxId) + "/messages/send", {
    body, length, token: await getUserAccessToken()
  });
}

export async function postMailRequest(url, { body, length, token }) {
  const client = new URL(url).protocol === "https:" ? https : http;
  const request = client.request(url, {
    method: "POST",
    signal: AbortSignal.timeout(120_000),
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json; charset=utf-8",
      "content-length": String(length)
    }
  });
  const responsePromise = once(request, "response").then(async ([response]) => {
    let text = "";
    response.setEncoding("utf8");
    for await (const chunk of response) {
      text += chunk;
      if (text.length > 1024 * 1024) throw new Error("Feishu mail response exceeded 1 MiB");
    }
    let result;
    try { result = JSON.parse(text); } catch {
      throw new Error("Feishu mail API returned non-JSON response (HTTP " + response.statusCode + ")");
    }
    if (response.statusCode < 200 || response.statusCode >= 300 || result.code !== 0) {
      throw new Error("Feishu mail API failed: " + (result.msg || response.statusCode));
    }
    return result;
  });
  try {
    const [result] = await Promise.all([responsePromise, pipeline(body, request)]);
    return result;
  } catch (error) {
    request.destroy();
    throw error;
  }
}

export async function sendFeishuChatText({ chatId, text }) {
  if (!chatId) {
    throw new Error("Missing FEISHU_SYNC_CHAT_ID");
  }

  return feishuApi("/im/v1/messages?receive_id_type=chat_id", {
    method: "POST",
    body: JSON.stringify({
      receive_id: chatId,
      msg_type: "text",
      content: JSON.stringify({ text })
    })
  });
}

function isUpstashConfigured() {
  return Boolean(config.upstash.redisRestUrl && config.upstash.redisRestToken);
}

async function saveUserToken(data) {
  const now = Date.now();
  const token = {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    access_token_expires_at: now + Number(data.expires_in || 7200) * 1000,
    refresh_token_expires_at: now + Number(data.refresh_token_expires_in || 30 * 24 * 3600) * 1000,
    updated_at: new Date(now).toISOString()
  };

  if (isUpstashConfigured()) {
    await writeUserTokenToUpstash(token);
  }

  cachedUserToken = token;
  writeUserTokenToLocalFile(token);
  return token;
}

async function readUserToken() {
  if (cachedUserToken) return cachedUserToken;

  const upstashToken = await readUserTokenFromUpstash();
  if (upstashToken) {
    cachedUserToken = upstashToken;
    return upstashToken;
  }

  if (fs.existsSync(USER_TOKEN_PATH)) {
    try {
      cachedUserToken = JSON.parse(fs.readFileSync(USER_TOKEN_PATH, "utf8"));
      return cachedUserToken;
    } catch {
      return readUserTokenFromEnv();
    }
  }
  return readUserTokenFromEnv();
}

async function readUserTokenFromUpstash() {
  if (!isUpstashConfigured()) return null;

  const data = await upstashRequest(`/get/${encodeURIComponent(config.upstash.userTokenKey)}`);
  if (data.result === null || data.result === undefined || data.result === "") return null;

  if (typeof data.result === "object") return data.result;

  try {
    return JSON.parse(String(data.result));
  } catch (error) {
    throw new Error(`Upstash user token is not valid JSON: ${error.message}`);
  }
}

async function writeUserTokenToUpstash(token) {
  await upstashRequest(`/set/${encodeURIComponent(config.upstash.userTokenKey)}`, {
    method: "POST",
    body: JSON.stringify(token)
  });
}

async function upstashRequest(pathname, options = {}) {
  const baseUrl = config.upstash.redisRestUrl.replace(/\/+$/, "");
  const response = await fetchWithTimeout(`${baseUrl}${pathname}`, {
    ...options,
    headers: {
      authorization: `Bearer ${config.upstash.redisRestToken}`,
      "content-type": "text/plain; charset=utf-8",
      ...(options.headers || {})
    }
  }, UPSTASH_TIMEOUT_MS);

  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }

  if (!response.ok || data.error) {
    const message = data.error || data.message || response.statusText;
    throw new Error(`Upstash Redis failed: ${message}`);
  }

  return data;
}

function writeUserTokenToLocalFile(token) {
  fs.mkdirSync(path.dirname(USER_TOKEN_PATH), { recursive: true });
  fs.writeFileSync(USER_TOKEN_PATH, JSON.stringify(token, null, 2), "utf8");
}

function readUserTokenFromEnv() {
  const encoded = process.env[USER_TOKEN_ENV_KEY];
  if (encoded) {
    try {
      cachedUserToken = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
      return cachedUserToken;
    } catch {
      return null;
    }
  }

  const rawJson = process.env.FEISHU_USER_TOKEN_JSON;
  if (rawJson) {
    try {
      cachedUserToken = JSON.parse(rawJson);
      return cachedUserToken;
    } catch {
      return null;
    }
  }

  return null;
}

export function buildMailRequest({ from, fromName, to, cc, subject, html, attachments }) {
  const boundary = attachments.length ? "mixed_" + crypto.randomBytes(12).toString("hex") : "";
  const htmlHeaders = ["Content-Type: text/html; charset=UTF-8", "Content-Transfer-Encoding: base64"];
  const headers = [
    `From: ${formatAddress(from, fromName)}`,
    `To: ${to.join(", ")}`,
    ...(cc.length ? [`Cc: ${cc.join(", ")}`] : []),
    `Subject: ${encodeMimeHeader(subject)}`,
    "MIME-Version: 1.0",
    ...(boundary ? ['Content-Type: multipart/mixed; boundary="' + boundary + '"'] : htmlHeaders)
  ];
  const crlf = "\r\n";
  const first = Buffer.from(headers.join(crlf) + crlf.repeat(2) + (boundary ? "--" + boundary + crlf + htmlHeaders.join(crlf) + crlf.repeat(2) : ""));
  const htmlBytes = Buffer.from(html);
  const parts = attachments.map((attachment) => {
    const name = encodeMimeHeader(attachment.filename || "attachment");
    const type = attachment.contentType || "application/octet-stream";
    const header = Buffer.from([
      "", "--" + boundary, 'Content-Type: ' + type + '; name="' + name + '"',
      'Content-Disposition: attachment; filename="' + name + '"',
      "Content-Transfer-Encoding: base64", "", ""
    ].join(crlf));
    return { ...attachment, header };
  });
  const end = Buffer.from(boundary ? crlf + "--" + boundary + "--" : "");
  const mimeLength = first.length + mimeBase64Length(htmlBytes.length) + end.length
    + parts.reduce((size, part) => size + part.header.length + mimeBase64Length(part.bytes), 0);
  async function* mime() {
    yield first;
    yield* mimeBase64([htmlBytes]);
    for (const part of parts) {
      yield part.header;
      yield* mimeBase64(fs.createReadStream(part.file));
    }
    yield end;
  }
  const prefix = '{"raw":"';
  const suffix = '"}';
  async function* json() {
    yield prefix;
    let carry = Buffer.alloc(0);
    for await (const chunk of mime()) {
      const data = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      const end = data.length - data.length % 3;
      if (end) yield data.subarray(0, end).toString("base64url");
      carry = data.subarray(end);
    }
    if (carry.length) yield carry.toString("base64url");
    yield suffix;
  }
  return { body: json(), length: prefix.length + Math.ceil(mimeLength * 4 / 3) + suffix.length };
}

function mimeBase64Length(bytes) {
  return Math.ceil(bytes / 3) * 4 + Math.floor(bytes / 57) * 2;
}

async function* mimeBase64(input) {
  let carry = Buffer.alloc(0);
  for await (const chunk of input) {
    const data = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    const end = data.length - data.length % 57;
    if (end) {
      const encoded = Buffer.from(data.subarray(0, end).toString("base64"), "ascii");
      const wrapped = Buffer.allocUnsafe(end / 57 * 78);
      for (let read = 0, write = 0; read < encoded.length; read += 76, write += 78) {
        encoded.copy(wrapped, write, read, read + 76);
        wrapped[write + 76] = 13;
        wrapped[write + 77] = 10;
      }
      yield wrapped;
    }
    carry = data.subarray(end);
  }
  if (carry.length) yield Buffer.from(carry.toString("base64"), "ascii");
}

function formatAddress(email, name) {
  return name ? `${encodeMimeHeader(name)} <${email}>` : email;
}

function encodeMimeHeader(value) {
  if (/^[\x20-\x7E]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}
