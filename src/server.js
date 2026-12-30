import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config, configQualityIssues, missingRequiredConfig } from "./config.js";
import { buildFeishuOAuthUrl, createOAuthState, exchangeOAuthCode, exportUserTokenForRenderEnv, getUserAuthStatus, sendFeishuChatText, sendFeishuMail } from "./feishuClient.js";
import { guardFeishuEventTriggerSource, isDuplicateEvent, mapFeishuEventToRecord, processApprovalInstanceEvent, processBusinessRecord, sendConfiguredApprovalInstance, sendConfiguredBitableRecord, summarizeFeishuEvent, syncConfiguredApprovalInstances, syncConfiguredBitableRecords } from "./workflow.js";

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function sendJsonWithSizeGuard(res, statusCode, payload, fallbackPayload, maxBytes = 50000) {
  const raw = JSON.stringify(payload);
  if (Buffer.byteLength(raw, "utf8") <= maxBytes) {
    res.writeHead(statusCode, { "content-type": "application/json; charset=utf-8" });
    return res.end(raw);
  }

  const fallback = {
    ...fallbackPayload,
    responseTruncated: true,
    originalResponseBytes: Buffer.byteLength(raw, "utf8"),
    note: "Full sync response exceeded the response size guard and was replaced with a compact summary."
  };
  res.writeHead(statusCode, { "content-type": "application/json; charset=utf-8" });
  return res.end(JSON.stringify(fallback));
}

function summarizeSyncResult(result) {
  const flatResults = Array.isArray(result?.results) ? result.results : [];
  const statusCounts = { ...(result?.statusCounts || {}) };
  const errorSamples = [...(result?.errorSamples || [])];

  if (!result?.statusCounts) {
    for (const item of flatResults) {
      const status = item.status || item.result?.status || item.result?.result?.status || "unknown";
      statusCounts[status] = (statusCounts[status] || 0) + 1;
      const error = item.error || item.result?.error || item.result?.result?.error;
      if (error && errorSamples.length < 5) {
        errorSamples.push({
          instanceCode: item.instanceCode ? String(item.instanceCode).slice(0, 8) + "..." : undefined,
          serialNumber: item.serialNumber,
          status,
          error
        });
      }
    }
  }

  return {
    status: result?.status,
    sourceCount: result?.sourceCount,
    total: result?.total,
    processed: result?.processed,
    statusCounts,
    errorSamples,
    sources: Array.isArray(result?.sources)
      ? result.sources.map((source) => ({
        approvalCode: source.approvalCode,
        source: source.source,
        role: source.role,
        total: source.total,
        processed: source.processed,
        statusCounts: source.statusCounts,
        errorSamples: source.errorSamples,
        resultSampleTruncated: source.resultSampleTruncated,
        queryPageCount: source.queryPageCount,
        queryTotalCount: source.queryTotalCount,
        error: source.error,
        resultCount: Array.isArray(source.results) ? source.results.length : 0
      }))
      : []
  };
}

function sendHtml(res, statusCode, html) {
  res.writeHead(statusCode, { "content-type": "text/html; charset=utf-8" });
  res.end(html);
}

const MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024;

async function readBody(req) {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    totalBytes += chunk.length;
    if (totalBytes > MAX_REQUEST_BODY_BYTES) {
      const error = new Error("request body too large");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

const LOG_FILE_MAX_BYTES = 2 * 1024 * 1024;
const LOG_FILE_KEEP_LINES = 1000;

function appendLog(entry) {
  const payload = { time: new Date().toISOString(), ...entry };
  console.log(JSON.stringify(payload));
  try {
    fs.mkdirSync(path.join(config.rootDir, "logs"), { recursive: true });
    const logPath = path.join(config.rootDir, "logs", "events.jsonl");
    fs.appendFileSync(logPath, `${JSON.stringify(payload)}\n`, "utf8");
    if (fs.statSync(logPath).size > LOG_FILE_MAX_BYTES) {
      const lines = fs.readFileSync(logPath, "utf8").split(/\r?\n/).filter(Boolean);
      fs.writeFileSync(logPath, `${lines.slice(-LOG_FILE_KEEP_LINES).join("\n")}\n`, "utf8");
    }
  } catch (error) {
    console.error(JSON.stringify({ time: new Date().toISOString(), type: "log_write_error", error: error.message }));
  }
}

const serviceStartedAt = Date.now();

const approvalSyncState = {
  running: false,
  startedAt: null,
  finishedAt: null,
  lastSuccessAt: null,
  lastTrigger: null,
  lastStatus: null,
  lastSummary: null,
  lastError: null
};

const operationalAlertSentAt = new Map();
const pendingOAuthStates = new Map();
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

function publicApprovalSyncState() {
  return {
    running: approvalSyncState.running,
    startedAt: approvalSyncState.startedAt,
    finishedAt: approvalSyncState.finishedAt,
    lastSuccessAt: approvalSyncState.lastSuccessAt,
    lastTrigger: approvalSyncState.lastTrigger,
    lastStatus: approvalSyncState.lastStatus,
    lastSummary: approvalSyncState.lastSummary,
    lastError: approvalSyncState.lastError,
    elapsedSeconds: approvalSyncState.running && approvalSyncState.startedAt
      ? Math.round((Date.now() - Date.parse(approvalSyncState.startedAt)) / 1000)
      : 0
  };
}

function startApprovalSyncInBackground(trigger = "cron") {
  if (approvalSyncState.running) {
    return { started: false, state: publicApprovalSyncState() };
  }

  approvalSyncState.running = true;
  approvalSyncState.startedAt = new Date().toISOString();
  approvalSyncState.lastTrigger = trigger;
  approvalSyncState.finishedAt = null;
  approvalSyncState.lastStatus = "running";
  approvalSyncState.lastError = null;

  setImmediate(async () => {
    try {
      const result = await syncConfiguredApprovalInstances();
      const summary = summarizeSyncResult(result);
      approvalSyncState.lastStatus = result.status || "synced";
      approvalSyncState.lastSummary = summary;
      if (result.status === "synced") {
        approvalSyncState.lastSuccessAt = new Date().toISOString();
      }
      appendLog({ type: "approval_sync", trigger, mode: "background", result: summary });
    } catch (error) {
      approvalSyncState.lastStatus = "failed";
      approvalSyncState.lastError = error.message;
      appendLog({ type: "approval_sync", trigger, mode: "background", error: error.message, stack: error.stack });
    } finally {
      approvalSyncState.running = false;
      approvalSyncState.finishedAt = new Date().toISOString();
    }
  });

  return { started: true, state: publicApprovalSyncState() };
}

function approvalSyncIsStale() {
  const staleMs = Math.max(1, config.approval.syncStaleMinutes) * 60 * 1000;
  const lastActivityAt = Date.parse(
    approvalSyncState.finishedAt
    || approvalSyncState.startedAt
    || new Date(serviceStartedAt).toISOString()
  );
  return Date.now() - lastActivityAt >= staleMs;
}

function recoverStaleApprovalSync(trigger) {
  if (!config.approval.autoSyncEnabled || approvalSyncState.running || !approvalSyncIsStale()) {
    return { started: false, state: publicApprovalSyncState() };
  }
  return startApprovalSyncInBackground(trigger);
}

function initializeApprovalSyncScheduler() {
  if (!config.approval.autoSyncEnabled) {
    appendLog({ type: "approval_sync_scheduler", status: "disabled" });
    return;
  }

  const startupDelayMs = Math.max(0, config.approval.startupSyncDelaySeconds) * 1000;
  const intervalMs = Math.max(1, config.approval.internalSyncIntervalMinutes) * 60 * 1000;
  const startupTimer = setTimeout(() => {
    startApprovalSyncInBackground("startup_recovery");
  }, startupDelayMs);
  startupTimer.unref();

  const intervalTimer = setInterval(() => {
    startApprovalSyncInBackground("internal_interval");
  }, intervalMs);
  intervalTimer.unref();

  appendLog({
    type: "approval_sync_scheduler",
    status: "started",
    startupDelaySeconds: config.approval.startupSyncDelaySeconds,
    intervalMinutes: config.approval.internalSyncIntervalMinutes,
    staleMinutes: config.approval.syncStaleMinutes
  });
}

function readRecentEvents() {
  const logPath = path.join(config.rootDir, "logs", "events.jsonl");
  if (!fs.existsSync(logPath)) return [];
  const fd = fs.openSync(logPath, "r");
  let lines;
  try {
    const size = fs.fstatSync(fd).size;
    const tail = Buffer.alloc(Math.min(size, 256 * 1024));
    const offset = size - tail.length;
    const count = fs.readSync(fd, tail, 0, tail.length, offset);
    lines = tail.subarray(0, count).toString("utf8").split(/\r?\n/);
    if (offset) lines.shift();
  } finally {
    fs.closeSync(fd);
  }
  return lines
    .filter(Boolean)
    .slice(-50)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { raw: line };
      }
    });
}

function isMailAuthSendReady(userMailAuth) {
  return Boolean(userMailAuth?.authorized && userMailAuth?.hasRefreshToken && userMailAuth?.refreshTokenValid);
}

function buildFeishuOAuthStartLine() {
  if (!config.service.publicBaseUrl || !config.feishu.verificationToken) {
    return "授权链接：请联系系统管理员获取。";
  }
  const url = new URL("/oauth/feishu/start", config.service.publicBaseUrl);
  url.searchParams.set("token", config.feishu.verificationToken);
  return `授权链接：${url.toString()}`;
}

async function sendOperationalAlert(key, text) {
  if (!config.feishu.syncChatId) return { status: "skipped", reason: "FEISHU_SYNC_CHAT_ID not configured" };

  const cooldownMs = Math.max(1, config.operations.alertCooldownMinutes) * 60 * 1000;
  const now = Date.now();
  const lastSentAt = operationalAlertSentAt.get(key) || 0;
  if (now - lastSentAt < cooldownMs) {
    return { status: "skipped", reason: "alert_cooldown" };
  }

  try {
    const result = await sendFeishuChatText({
      chatId: config.feishu.syncChatId,
      text
    });
    operationalAlertSentAt.delete(key);
    operationalAlertSentAt.set(key, now);
    while (operationalAlertSentAt.size > 200) {
      operationalAlertSentAt.delete(operationalAlertSentAt.keys().next().value);
    }
    appendLog({ type: "operational_alert", key, status: "sent" });
    return { status: "sent", result };
  } catch (error) {
    appendLog({ type: "operational_alert", key, status: "failed", error: error.message });
    return { status: "failed", error: error.message };
  }
}

async function runOperationalSelfCheck({ notify = true } = {}) {
  const envQualityIssues = configQualityIssues();
  const missingConfig = missingRequiredConfig();
  const userMailAuth = await getUserAuthStatus();
  const approvalState = publicApprovalSyncState();
  const issues = [];

  if (missingConfig.length) {
    issues.push(`缺少必要配置：${missingConfig.join(", ")}`);
  }
  if (envQualityIssues.length) {
    issues.push(`环境变量质量异常：${envQualityIssues.map((item) => item.key).join(", ")}`);
  }
  if (!isMailAuthSendReady(userMailAuth)) {
    issues.push("飞书发件邮箱授权不可用，需要点击授权链接重新授权。");
  }
  if (userMailAuth.refreshError) {
    issues.push(`飞书发件邮箱自动续期失败：${userMailAuth.refreshError}`);
  }
  if (approvalState.lastStatus === "failed" || approvalState.lastStatus === "partial") {
    issues.push(`最近一次审批同步状态异常：${approvalState.lastStatus}${approvalState.lastError ? `，${approvalState.lastError}` : ""}`);
  }
  if (approvalState.running && approvalState.elapsedSeconds > 300) {
    issues.push(`审批同步运行时间超过 5 分钟：${approvalState.elapsedSeconds} 秒`);
  }
  if (config.approval.autoSyncEnabled && approvalSyncIsStale()) {
    issues.push(`审批同步已超过 ${config.approval.syncStaleMinutes} 分钟没有活动，系统将自动重新拉起。`);
  }

  const result = {
    ok: issues.length === 0,
    service: "feishu-ecn-bom-mail-automation",
    checkedAt: new Date().toISOString(),
    issues,
    sendReady: isMailAuthSendReady(userMailAuth) && !config.emailDryRun && !config.safeTestMode,
    safeTestMode: config.safeTestMode,
    emailDryRun: config.emailDryRun,
    userMailAuth,
    approvalSyncState: approvalState
  };

  if (notify && issues.length) {
    result.alert = await sendOperationalAlert(
      `self_check:${issues.join("|")}`,
      [
        "BOM/ECN邮件自动化自检告警",
        ...issues.map((issue) => `- ${issue}`),
        "",
        buildFeishuOAuthStartLine(),
        "影响：如涉及发件授权，自动邮件会暂停或发送失败。",
        "处理：如为授权问题，请使用有公共发件邮箱权限的飞书账号点击上方链接完成授权；已成功发送过的记录不会重复发送。",
        `时间：${new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}`
      ].filter(Boolean).join("\n")
    );
  }

  appendLog({ type: "operational_self_check", ok: result.ok, issueCount: issues.length });
  return result;
}

function safeTokenEquals(left, right) {
  const a = Buffer.from(String(left || ""));
  const b = Buffer.from(String(right || ""));
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function handleFeishuWebhook(req, res) {
  const body = await readBody(req);
  const providedToken = body?.token || body?.header?.token || "";

  if (body.type === "url_verification" && body.challenge) {
    if (!safeTokenEquals(providedToken, config.feishu.verificationToken)) {
      return sendJson(res, 403, { error: "invalid verification token" });
    }
    return sendJson(res, 200, { challenge: body.challenge });
  }

  if (!safeTokenEquals(providedToken, config.feishu.verificationToken)) {
    return sendJson(res, 403, { error: "invalid event token" });
  }

  const summary = summarizeFeishuEvent(body);
  if (isDuplicateEvent(summary.eventId)) {
    const duplicate = { status: "duplicate_ignored", eventId: summary.eventId, eventType: summary.eventType };
    appendLog({ type: "feishu_webhook", summary, result: duplicate });
    return sendJson(res, 200, duplicate);
  }

  const approvalResult = await processApprovalInstanceEvent(body);
  if (approvalResult) {
    appendLog({ type: "feishu_approval_webhook", summary, result: approvalResult });
    return sendJson(res, 200, approvalResult);
  }

  const sourceGuard = guardFeishuEventTriggerSource(body);
  if (!sourceGuard.ok) {
    const skipped = {
      status: sourceGuard.status || "skipped_non_trigger_source",
      reason: sourceGuard.reason,
      source: sourceGuard.source,
      eventSource: sourceGuard.eventSource
    };
    appendLog({ type: "feishu_webhook", summary, result: skipped });
    return sendJson(res, 200, skipped);
  }

  const record = mapFeishuEventToRecord(body);
  const result = await processBusinessRecord(record);
  appendLog({ type: "feishu_webhook", summary, result });
  return sendJson(res, 200, result);
}

async function handleDemoSend(req, res, url) {
  if (!assertDebugToken(req, url)) return sendJson(res, 403, { error: "forbidden" });

  const record = await readBody(req);
  const result = await processBusinessRecord(record);
  appendLog({ type: "demo_send", result });
  return sendJson(res, 200, result);
}

async function handleBitableSync(req, res, url) {
  const token = url.searchParams.get("token") || req.headers["x-debug-token"];
  if (!safeTokenEquals(token, config.feishu.verificationToken)) {
    return sendJson(res, 403, { error: "forbidden" });
  }

  if (!config.bitable.syncEnabled) {
    const result = { status: "disabled", reason: "BITABLE_SYNC_ENABLED=false" };
    appendLog({ type: "bitable_sync", result });
    return sendJson(res, 200, result);
  }

  const result = await syncConfiguredBitableRecords();
  appendLog({ type: "bitable_sync", result });
  return sendJson(res, 200, result);
}

async function handleApprovalSync(req, res, url) {
  const token = url.searchParams.get("token") || req.headers["x-debug-token"];
  if (!safeTokenEquals(token, config.feishu.verificationToken)) {
    return sendJson(res, 403, { error: "forbidden" });
  }

  const waitForCompletion = url.searchParams.get("wait") === "true";
  if (!waitForCompletion) {
    const background = startApprovalSyncInBackground("cron");
    const status = background.started ? "accepted" : "already_running";
    appendLog({ type: "approval_sync_request", mode: "background", status, state: background.state });
    return sendJson(res, 200, {
      status,
      mode: "background",
      message: background.started
        ? "Approval sync started in background. Cron can return immediately to avoid timeout."
        : "Approval sync is already running. This cron tick was acknowledged without starting a duplicate run.",
      state: background.state
    });
  }

  if (approvalSyncState.running) {
    appendLog({ type: "approval_sync_request", mode: "wait", status: "already_running", state: publicApprovalSyncState() });
    return sendJson(res, 200, {
      status: "already_running",
      mode: "wait",
      message: "Approval sync is already running. Retry after it finishes.",
      state: publicApprovalSyncState()
    });
  }

  approvalSyncState.running = true;
  approvalSyncState.startedAt = new Date().toISOString();
  approvalSyncState.lastTrigger = "manual_wait";
  approvalSyncState.finishedAt = null;
  approvalSyncState.lastStatus = "running";
  approvalSyncState.lastError = null;

  try {
    const result = await syncConfiguredApprovalInstances();
    const summary = summarizeSyncResult(result);
    approvalSyncState.lastStatus = result.status || "synced";
    approvalSyncState.lastSummary = summary;
    if (result.status === "synced") {
      approvalSyncState.lastSuccessAt = new Date().toISOString();
    }
    const compact = url.searchParams.get("full") !== "true";
    const response = compact ? summary : result;
    appendLog({ type: "approval_sync", trigger: "manual_wait", mode: "wait", compact, result: summary });
    return sendJsonWithSizeGuard(res, 200, response, summary);
  } catch (error) {
    approvalSyncState.lastStatus = "failed";
    approvalSyncState.lastError = error.message;
    appendLog({ type: "approval_sync", trigger: "manual_wait", mode: "wait", error: error.message, stack: error.stack });
    throw error;
  } finally {
    approvalSyncState.running = false;
    approvalSyncState.finishedAt = new Date().toISOString();
  }
}

async function handleTestMail(req, res, url) {
  if (!assertDebugToken(req, url)) return sendJson(res, 403, { error: "forbidden" });
  if (!config.testRecipients.length) return sendJson(res, 400, { error: "TEST_RECIPIENTS is empty" });

  const result = await sendFeishuMail({
    to: config.testRecipients,
    subject: `BOM邮件自动化真实发信测试 - ${new Date().toISOString()}`,
    html: `<p>这是一封飞书邮箱 API 真实发信测试邮件。</p>
<p>如果收到，说明客户飞书邮箱发信链路已经打通。</p>`
  });
  appendLog({ type: "test_mail", to: config.testRecipients, result });
  return sendJson(res, 200, { status: "sent", to: config.testRecipients, result });
}

async function handleSendBitableRecord(req, res, url) {
  if (!assertDebugToken(req, url)) return sendJson(res, 403, { error: "forbidden" });

  const result = await sendConfiguredBitableRecord({
    sourceName: url.searchParams.get("source") || "",
    recordId: url.searchParams.get("recordId") || "",
    force: url.searchParams.get("force") === "true"
  });
  appendLog({ type: "debug_send_bitable_record", result });
  return sendJson(res, 200, result);
}

async function handleSendApprovalInstance(req, res, url) {
  if (!assertDebugToken(req, url)) return sendJson(res, 403, { error: "forbidden" });

  const result = await sendConfiguredApprovalInstance({
    instanceCode: url.searchParams.get("instanceCode") || "",
    force: url.searchParams.get("force") === "true"
  });
  appendLog({ type: "debug_send_approval_instance", result });
  return sendJson(res, 200, result);
}

async function handleUserTokenEnvExport(req, res, url) {
  if (!assertDebugToken(req, url)) return sendJson(res, 403, { error: "forbidden" });
  if (process.env.ALLOW_USER_TOKEN_ENV_EXPORT !== "true") {
    return sendJson(res, 403, {
      error: "token_env_export_disabled",
      hint: "This migration-only endpoint is disabled. Set ALLOW_USER_TOKEN_ENV_EXPORT=true in the service environment to enable it."
    });
  }

  const result = await exportUserTokenForRenderEnv();
  appendLog({
    type: "oauth_token_env_export",
    ok: result.ok,
    authorized: result.status?.authorized || false,
    hasRefreshToken: result.status?.hasRefreshToken || false
  });
  return sendJson(res, result.ok ? 200 : 400, result);
}

function assertDebugToken(req, url) {
  const token = url.searchParams.get("token") || req.headers["x-debug-token"];
  return safeTokenEquals(token, config.feishu.verificationToken);
}

function getPublicBaseUrl(req) {
  const forwardedProto = req.headers["x-forwarded-proto"];
  const proto = Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto || "https";
  return `${proto}://${req.headers.host}`;
}

function handleOAuthStart(req, res, url) {
  if (!assertDebugToken(req, url)) return sendJson(res, 403, { error: "forbidden" });

  const redirectUri = `${getPublicBaseUrl(req)}/oauth/feishu/callback`;
  const state = createOAuthState();
  const now = Date.now();
  for (const [key, expiresAt] of pendingOAuthStates) {
    if (expiresAt <= now) pendingOAuthStates.delete(key);
  }
  pendingOAuthStates.set(state, now + OAUTH_STATE_TTL_MS);
  const authUrl = buildFeishuOAuthUrl({ redirectUri, state });
  appendLog({ type: "oauth_start", redirectUri });

  return sendHtml(res, 200, `<!doctype html>
<html><body style="font-family:Arial,'Microsoft YaHei',sans-serif;line-height:1.7;padding:32px;">
  <h2>飞书邮箱授权</h2>
  <p>请使用客户公用发件邮箱账号完成授权。</p>
  <p>如果提示 redirect_uri 不匹配，请先在飞书开放平台添加：</p>
  <pre>${escapeHtml(redirectUri)}</pre>
  <p>授权链接有效期 10 分钟，过期请重新打开本页面。</p>
  <p><a href="${escapeHtml(authUrl)}">点击开始授权</a></p>
</body></html>`);
}

async function handleOAuthCallback(req, res, url) {
  const state = url.searchParams.get("state") || "";
  const stateExpiresAt = pendingOAuthStates.get(state);
  pendingOAuthStates.delete(state);
  if (!state || !stateExpiresAt || stateExpiresAt <= Date.now()) {
    appendLog({ type: "oauth_callback", status: "rejected_invalid_state" });
    return sendHtml(res, 400, "<p>授权失败：授权链接已失效或 state 校验不通过，请重新打开授权链接再试一次。</p>");
  }

  const code = url.searchParams.get("code");
  if (!code) {
    return sendHtml(res, 400, "<p>授权失败：没有收到 code。</p>");
  }

  const redirectUri = `${getPublicBaseUrl(req)}/oauth/feishu/callback`;
  const token = await exchangeOAuthCode({ code, redirectUri });
  appendLog({ type: "oauth_callback", status: "authorized", refreshTokenExpiresAt: token.refresh_token_expires_at });

  return sendHtml(res, 200, `<!doctype html>
<html><body style="font-family:Arial,'Microsoft YaHei',sans-serif;line-height:1.7;padding:32px;">
  <h2>授权成功</h2>
  <p>飞书邮箱用户授权已保存。现在可以回到 Codex 继续测试真实发信。</p>
</body></html>`);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (req.method === "GET" && url.pathname === "/health") {
      const staleRecovery = recoverStaleApprovalSync("health_stale_recovery");
      const publicStatus = {
        ok: true,
        service: "feishu-ecn-bom-mail-automation",
        time: new Date().toISOString(),
        approvalSyncRunning: approvalSyncState.running
      };
      if (!assertDebugToken(req, url)) {
        return sendJson(res, 200, publicStatus);
      }

      const envQualityIssues = configQualityIssues();
      const userMailAuth = await getUserAuthStatus();
      return sendJson(res, 200, {
        ...publicStatus,
        missingConfig: missingRequiredConfig(),
        envQualityOk: envQualityIssues.length === 0,
        envQualityIssues,
        safeTestMode: config.safeTestMode,
        emailDryRun: config.emailDryRun,
        bitableConfigured: Boolean(config.bitable.sources.length),
        bitableSyncEnabled: config.bitable.syncEnabled,
        bitableSourceCount: config.bitable.sources.length,
        bitableSources: config.bitable.sources.map((source) => ({
          name: source.name,
          appToken: source.appToken ? `${source.appToken.slice(0, 6)}...${source.appToken.slice(-4)}` : "",
          tableId: source.tableId
        })),
        bitableSkipExistingOnStart: config.bitable.skipExistingOnStart,
        bitableTriggerSourceNames: config.bitable.triggerSourceNames,
        bitableLookupSourceNames: config.bitable.lookupSourceNames,
        recipientConfigBitableConfigured: Boolean(config.recipientConfig?.appToken && config.recipientConfig?.tableId),
        recipientConfigBitable: config.recipientConfig ? {
          name: config.recipientConfig.name,
          appToken: config.recipientConfig.appToken ? `${config.recipientConfig.appToken.slice(0, 6)}...${config.recipientConfig.appToken.slice(-4)}` : "",
          tableId: config.recipientConfig.tableId
        } : null,
        approvalSyncConfigured: Boolean(config.approval.bomApprovalCodes.length),
        approvalSyncLookbackMinutes: config.approval.syncLookbackMinutes,
        approvalQueryStartLookbackMinutes: config.approval.queryStartLookbackMinutes,
        approvalRecoveryOverlapMinutes: config.approval.recoveryOverlapMinutes,
        approvalQueryMaxPages: config.approval.queryMaxPages,
        approvalQueryRetryAttempts: config.approval.queryRetryAttempts,
        approvalAutoSyncEnabled: config.approval.autoSyncEnabled,
        approvalInternalSyncIntervalMinutes: config.approval.internalSyncIntervalMinutes,
        approvalStartupSyncDelaySeconds: config.approval.startupSyncDelaySeconds,
        approvalSyncStaleMinutes: config.approval.syncStaleMinutes,
        approvalStaleRecoveryStarted: staleRecovery.started,
        fieldMapping: {
          assemblyFactory: config.fieldMapping.assemblyFactory,
          bomAttachments: config.fieldMapping.bomAttachments,
          changeDepartment: config.fieldMapping.changeDepartment,
          changeDescription: config.fieldMapping.changeDescription
        },
        fixedRecipientCount: config.fixedRecipients.length,
        contactEmailMapCount: Object.keys(config.contactEmailMap || {}).length,
        blockedRecipientDomains: config.blockedRecipientDomains,
        includeDynamicRecipients: config.includeDynamicRecipients,
        includeFactoryRecipients: config.includeFactoryRecipients,
        senderDisplayName: config.feishu.senderDisplayName,
        publicBaseUrlConfigured: Boolean(config.service.publicBaseUrl),
        factoryRecipientSource: config.assemblyFactoriesSource,
        factoryRecipientNames: Object.keys(config.assemblyFactories),
        feishuGroupSyncConfigured: Boolean(config.feishu.syncChatId),
        sendReady: isMailAuthSendReady(userMailAuth) && !config.emailDryRun && !config.safeTestMode,
        approvalSyncState: publicApprovalSyncState(),
        userMailAuth
      });
    }

    if (req.method === "GET" && url.pathname === "/debug/events") {
      const token = url.searchParams.get("token") || req.headers["x-debug-token"];
      if (!safeTokenEquals(token, config.feishu.verificationToken)) {
        return sendJson(res, 403, { error: "forbidden" });
      }
      return sendJson(res, 200, { events: readRecentEvents() });
    }

    if (req.method === "POST" && url.pathname === "/webhook/feishu") {
      return await handleFeishuWebhook(req, res);
    }

    if (req.method === "POST" && url.pathname === "/demo/send") {
      return await handleDemoSend(req, res, url);
    }

    if ((req.method === "GET" || req.method === "POST") && url.pathname === "/sync/bitable") {
      return await handleBitableSync(req, res, url);
    }

    if ((req.method === "GET" || req.method === "POST") && url.pathname === "/sync/approvals") {
      return await handleApprovalSync(req, res, url);
    }

    if ((req.method === "GET" || req.method === "POST") && url.pathname === "/ops/self-check") {
      if (!assertDebugToken(req, url)) return sendJson(res, 403, { error: "forbidden" });
      const notify = url.searchParams.get("notify") !== "false";
      return sendJson(res, 200, await runOperationalSelfCheck({ notify }));
    }

    if ((req.method === "GET" || req.method === "POST") && url.pathname === "/debug/send-test-mail") {
      return await handleTestMail(req, res, url);
    }

    if ((req.method === "GET" || req.method === "POST") && url.pathname === "/debug/send-bitable-record") {
      return await handleSendBitableRecord(req, res, url);
    }

    if ((req.method === "GET" || req.method === "POST") && url.pathname === "/debug/send-approval-instance") {
      return await handleSendApprovalInstance(req, res, url);
    }

    if (req.method === "GET" && url.pathname === "/debug/user-token-env") {
      return await handleUserTokenEnvExport(req, res, url);
    }

    if (req.method === "GET" && url.pathname === "/oauth/feishu/start") {
      return handleOAuthStart(req, res, url);
    }

    if (req.method === "GET" && url.pathname === "/oauth/feishu/callback") {
      return await handleOAuthCallback(req, res, url);
    }

    return sendJson(res, 404, { error: "not found" });
  } catch (error) {
    appendLog({ type: "error", message: error.message, stack: error.stack });
    return sendJson(res, error.statusCode || 500, { error: error.message });
  }
});

server.listen(config.port, () => {
  console.log(`Feishu mail automation service listening on http://localhost:${config.port}`);
  initializeApprovalSyncScheduler();
});

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
