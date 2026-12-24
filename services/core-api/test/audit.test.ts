import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

import {
  auditActorFromRequest,
  auditArgKeys,
  auditStep,
  purgeExpiredAuditPartitions,
  purgeOldAdminAccessLog,
  purgeOldBrowserActions,
  recordAuditEvent,
} from "../src/audit.ts";
import type { Query, QueryResult } from "../src/db.ts";

const recording = (rows: QueryResult["rows"] = []) => {
  const calls: Array<{ text: string; params: Array<unknown> }> = [];
  const query: Query = async (text, params = []) => {
    calls.push({ text, params });
    return { rows, rowCount: rows.length };
  };
  return { calls, query };
};

test("auditArgKeys keeps argument names and never their values", () => {
  const keys = auditArgKeys({ message: "비밀 문장", target_bot_id: "bot-2", "bad key": "x" });
  assert.deepEqual(keys, ["message", "target_bot_id"]);
  assert.ok(!JSON.stringify(keys).includes("비밀 문장"));
});

test("recordAuditEvent sends only argument keys to the write function", async () => {
  const { calls, query } = recording([{ id: "event-1" }]);
  const id = await recordAuditEvent(query, {
    eventCode: "memory.cross_bot_read",
    trigger: "bot_turn",
    step: "tool.execute",
    actor: { kind: "bot_turn", userId: "user-1", actAsUserId: "user-1" },
    targetId: "bot-2",
    args: { query: "비밀", target_bot_id: "bot-2" },
  });
  assert.ok(id);
  assert.equal(calls.length, 1);
  assert.match(calls[0].text, /record_bot_audit_event/);
  assert.deepEqual(calls[0].params.slice(1, 8), [
    "memory.cross_bot_read", "bot_turn", "tool.execute", "bot_turn", "user-1", "user-1", "bot-2",
  ]);
  assert.deepEqual(calls[0].params[8], ["query", "target_bot_id"]);
  assert.ok(!JSON.stringify(calls[0].params).includes("비밀"));
});

test("auditActorFromRequest uses the act-as header for the acting user", () => {
  const direct = new Request("https://core.example/api/v1/me");
  assert.deepEqual(auditActorFromRequest(direct, "user-1"), { kind: "user", userId: "user-1" });
  const internal = new Request("https://core.example/api/v1/me", {
    headers: { "x-push-act-as": "user-2" },
  });
  assert.deepEqual(auditActorFromRequest(internal, "user-1"), {
    kind: "bot_turn", userId: "user-1", actAsUserId: "user-2",
  });
  assert.deepEqual(auditActorFromRequest(internal, "user-1", "check"), {
    kind: "check", userId: "user-1", actAsUserId: "user-2",
  });
});

test("purgeExpiredAuditPartitions calls the 24-month default", async () => {
  const { calls, query } = recording([{ dropped: 2 }]);
  assert.equal(await purgeExpiredAuditPartitions(query), 2);
  assert.match(calls[0].text, /drop_expired_bot_audit_partitions/);
  assert.deepEqual(calls[0].params, [24]);
});

test("the hourly cron wires D13 retention", () => {
  const index = readFileSync(resolve(import.meta.dirname, "../src/index.ts"), "utf8");
  assert.match(index, /purgeExpiredAuditPartitions\(deps\.query, 12\)/);
  assert.match(index, /purgeOldBrowserActions\(deps\.query\)/);
  assert.match(index, /purgeOldAdminAccessLog\(deps\.query\)/);
});

test("D13 cron retention keeps audit partitions 12 months and raw access records 1 and 2 years", async () => {
  const { calls, query } = recording([{ dropped: 1 }]);
  assert.equal(await purgeExpiredAuditPartitions(query, 12), 1);
  assert.equal(await purgeOldBrowserActions(query), 1);
  assert.equal(await purgeOldAdminAccessLog(query), 1);
  assert.deepEqual(calls[0].params, [12]);
  assert.match(calls[1].text, /^DELETE FROM browser_actions WHERE id IN \(SELECT id FROM browser_actions/);
  assert.match(calls[1].text, /created_at < now\(\) - interval '1 year' LIMIT 5000/);
  assert.match(calls[2].text, /^DELETE FROM admin_access_log WHERE id IN \(SELECT id FROM admin_access_log/);
  assert.match(calls[2].text, /created_at < now\(\) - interval '2 years' LIMIT 5000/);
});
test("audit steps are sent snake_case, the only form record_bot_audit_event accepts", () => {
  const STEP = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$/;
  for (const [given, sent] of [
    ["disconnectNotion", "disconnect_notion"],
    ["createRoutine", "create_routine"],
    ["googleSync", "google_sync"],
    ["note_signup", "note_signup"],
    ["tool.execute", "tool.execute"],
  ]) {
    assert.equal(auditStep(given), sent);
    assert.match(auditStep(given), STEP);
  }
});
