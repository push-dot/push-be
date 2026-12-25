// A side write that fails leaves state behind: the answer stays as it is, and the log hears of it.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { handleInboundEmail } from "../src/email-handler.ts";
import { handle } from "../src/handler.ts";
import { runProposedFollowups } from "../src/routes/routines.ts";
import { USER, ctxFor, recorder } from "../test-support/recorder.ts";

const ID = "00000000-0000-4000-8000-0000000000c1";

const logged = (t: TestContext): Array<string> => {
  const lines: Array<string> = [];
  t.mock.method(console, "error", (...args: Array<unknown>) => { lines.push(args.join(" ")); });
  return lines;
};
const away = (): never => { throw new Error("secret words"); };

test("an archive whose evidence and idempotency writes fail still answers, and both are logged", async (t) => {
  const lines = logged(t);
  const row = { id: ID, revision: 2, application_id: null, title: "t", pinned: false, archived: true, company_id: null, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" };
  const { query } = recorder((sql) => {
    if (sql.includes("UPDATE career_evidence") || sql.startsWith("UPDATE idempotency_keys")) {return away();}
    if (sql.startsWith("INSERT INTO idempotency_keys")) {return [{ id: ID }];}
    if (sql.startsWith("UPDATE conversations")) {return [{ ...row, revision: 3 }];}
    if (sql.includes("FROM conversations")) {return [row];}
    return null;
  });
  const res = await handle(new Request(`https://core.example/api/v1/conversations/${ID}/archive`, {
    method: "POST",
    headers: { authorization: "Bearer t", "content-type": "application/json", "idempotency-key": ID },
    body: JSON.stringify({ expectedRevision: 2 }),
  }), { APP_ENV: "production" }, { query });
  assert.equal(res.status, 200);
  assert.match(lines.join("\n"), /evidence of an archived chat not archived: Error/);
  assert.match(lines.join("\n"), /idempotency answer not kept: Error/);
  assert.doesNotMatch(lines.join("\n"), /secret words/);
});

test("a follow-up that cannot be marked failed is logged", async (t) => {
  const lines = logged(t);
  const { query } = recorder((sql) => {
    if (sql.includes("FOR UPDATE SKIP LOCKED")) {return [{ id: ID, user_id: USER, bot_id: ID, payload: {} }];}
    if (/^\s*SELECT (now|clock_timestamp)/i.test(sql)) {return [{ now: "2026-01-01T00:00:00Z" }];}
    if (sql.includes("updated_at < $2")) {return [];}
    return away();
  });
  assert.equal(await runProposedFollowups(ctxFor({ query })), 0);
  assert.match(lines.join("\n"), /follow-up left running: Error/);
  assert.doesNotMatch(lines.join("\n"), /secret words/);
});

test("an inbound mail whose text cannot be read is logged", async (t) => {
  const lines = logged(t);
  await handleInboundEmail({
    from: "a@b.example", to: "c@d.example", headers: new Headers(), rawSize: 10, setReject: () => {},
    raw: new ReadableStream({ pull: away }),
  }, { APP_ENV: "production", EMAIL_INBOUND_ENABLED: "true", EMAIL_INBOUND_SECRET: "s" }, { query: recorder().query });
  assert.match(lines.join("\n"), /inbound mail text not read: Error/);
  assert.doesNotMatch(lines.join("\n"), /secret words|b\.example/);
});
