import assert from "node:assert/strict";
import { config } from "../src/config.js";
import { sendConfiguredApprovalInstance } from "../src/workflow.js";

const id = "6CA3C324-54CF-4FD4-A754-3CBA7F188A07";
const serial = "202612190001";
const bom = { appToken: "base", tableId: "bom", name: "BOM" };
const ecn = { appToken: "base", tableId: "ecn", name: "ECN" };
config.approval.bomApprovalCodes = ["definition"];
config.approval.bomApprovalNames = ["BOM"];
config.bitable.sources = [bom, ecn];
config.bitable.triggerSourceNames = ["BOM"];
config.bitable.lookupSourceNames = ["ECN"];
config.recipientConfig = null;
config.upstash.redisRestUrl = "https://redis.example.com";
config.upstash.redisRestToken = "test";
config.includeDynamicRecipients = false;
config.includeFactoryRecipients = false;
config.safeTestMode = false;
config.emailDryRun = true;
config.fixedRecipients = ["test@example.com"];
const calls = [];
let status = "CANCELED";
globalThis.fetch = async (input) => {
  const url = new URL(input);
  if (url.hostname === "redis.example.com" && url.pathname.startsWith("/get/")) {
    return Response.json({ result: null });
  }
  const path = url.pathname;
  const page = url.searchParams.get("page_token");
  calls.push(path + (page || ""));
  let data;
  if (path.endsWith("/internal")) return Response.json({ code: 0, tenant_access_token: "test" });
  if (path.endsWith("/instances/" + id)) {
    data = { approval_code: "definition", approval_name: "BOM", instance_code: id, serial_number: serial, status, form: "[]" };
  } else if (path.endsWith("/bom/records")) {
    const fields = page ? {
      "SourceID": id,
      "组装厂": "real-factory",
      "ECN关联": "ECN-12345",
      "BOM释放附件": [{ file_token: "bom-file", name: "bom.xlsx" }]
    } : { "申请编号": serial, "组装厂": "wrong-factory" };
    data = { items: [{ record_id: "bom-" + page, fields }], has_more: !page, page_token: "next" };
  } else if (path.endsWith("/ecn/records")) {
    const fields = page ? {
      "ECN编号": "ECN-12345",
      "ECN附件": [{ file_token: "ecn-file", name: "ecn.xlsx" }]
    } : { "ECN编号": "ECN-54321" };
    data = { items: [{ record_id: "ecn-" + page, fields }], has_more: !page, page_token: "next" };
  } else throw new Error("Unexpected request: " + path);
  return Response.json({ code: 0, data });
};

assert.equal((await sendConfiguredApprovalInstance({ instanceCode: id })).status, "skipped_final_status_not_approved");
assert.ok(!calls.some((path) => path.includes("/bitable/")));
status = "APPROVED";
const first = sendConfiguredApprovalInstance({ instanceCode: id });
assert.equal(first, sendConfiguredApprovalInstance({ instanceCode: id }));
const { result } = await first;
assert.equal(result.status, "dry_run_ready");
assert.equal(result.assemblyFactory, "real-factory");
assert.deepEqual(result.attachments.map(({ name }) => name), ["bom.xlsx", "ecn.xlsx"]);
assert.equal(calls.filter((path) => path.endsWith("/recordsnext")).length, 2);
console.log("Approval pagination, match priority, attachments and duplicate request checks passed");
