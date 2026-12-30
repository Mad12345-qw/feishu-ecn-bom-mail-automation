import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { buildMailRequest, downloadDirectUrlAttachment, postMailRequest } from "../src/feishuClient.js";

const directory = await mkdtemp(join(tmpdir(), "mail-stream-test-"));
let received = 0;
const chunk = Buffer.alloc(65536, 65);
const size = 64 * 1024 * 1024;
const server = createServer(async (req, res) => {
  if (req.method === "GET") {
    function* chunks() {
      for (let i = 0; i < size; i += chunk.length) yield chunk;
    }
    try {
      await pipeline(chunks(), res);
    } catch (error) {
      if (error.code !== "ERR_STREAM_PREMATURE_CLOSE" && error.code !== "ECONNRESET") throw error;
    }
    return;
  }
  for await (const data of req) received += data.length;
  res.end(JSON.stringify({ code: 0 }));
});
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port;
  const mail = { from: "sender@example.com", fromName: "", to: ["to@example.com"], cc: [], subject: "BOM", html: "<p>BOM</p>" };
  const files = [];
  for (const bytes of [0, 56, 57, 58, 65539]) {
    const file = join(directory, String(bytes));
    const content = Buffer.from(Uint8Array.from({ length: bytes }, (_, index) => index % 251));
    await writeFile(file, content);
    files.push({ filename: bytes + ".xlsx", file, bytes, content });
  }
  for (const attachments of [[], files]) {
    const { body, length } = buildMailRequest({ ...mail, attachments });
    let json = "";
    for await (const data of body) json += data;
    assert.equal(Buffer.byteLength(json), length);
    const mime = Buffer.from(JSON.parse(json).raw, "base64url").toString();
    if (!attachments.length) {
      assert.equal(Buffer.from(mime.split("\r\n\r\n")[1], "base64").toString(), mail.html);
      continue;
    }
    const boundary = mime.match(/boundary="([^"]+)"/)[1];
    const parts = mime.split("--" + boundary);
    assert.equal(parts.length, files.length + 3);
    for (const [index, attachment] of files.entries()) {
      const [headers, content] = parts[index + 2].split("\r\n\r\n");
      assert.ok(headers.includes('filename="' + attachment.filename + '"'));
      assert.ok(content.split("\r\n").every((line) => line.length <= 76));
      assert.deepEqual(Buffer.from(content, "base64"), attachment.content);
    }
  }
  await assert.rejects(downloadDirectUrlAttachment(url, "large.xlsx", {
    file: join(directory, "overflow"), maxBytes: 1024
  }), /storage budget exceeded/);
  global.gc?.();
  const baseline = process.memoryUsage().rss;
  let peak = baseline;
  const sample = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 5);
  try {
    const file = await downloadDirectUrlAttachment(url, "large.xlsx", { file: join(directory, "large"), maxBytes: size });
    assert.equal(file.bytes, size);
    console.log("Download RSS increase:", Math.ceil((peak - baseline) / 1024 / 1024));
    const { body, length } = buildMailRequest({ ...mail, attachments: [file] });
    assert.equal((await postMailRequest(url, { body, length, token: "test" })).code, 0);
    assert.equal(received, length);
    const delta = Math.ceil((peak - baseline) / 1024 / 1024);
    assert.ok(delta < 128, "Unbounded memory growth: " + delta + " MiB");
    console.log("64 MiB attachment: " + length + " request bytes, peak RSS increase " + delta + " MiB");
  } finally {
    clearInterval(sample);
  }
} finally {
  server.closeAllConnections();
  server.close();
  await rm(directory, { recursive: true, force: true, maxRetries: 3 });
}
