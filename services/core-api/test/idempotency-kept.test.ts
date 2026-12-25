// An answer that cannot be kept must not leave the Idempotency-Key free to run the thing again.
import assert from "node:assert/strict";
import { test } from "node:test";

import { handle } from "../src/handler.ts";
import type { Deps } from "../src/handler.ts";
import { recorder } from "../test-support/recorder.ts";
import type { Row } from "../test-support/recorder.ts";

const ID = "00000000-0000-4000-8000-0000000000c1";
type Kept = { hash: unknown; status: unknown; body: unknown; headers: unknown };

// One conversation and one idempotency row; `refuses` picks the writes of the answer that fail.
const world = (refuses: (attempt: number) => boolean) => {
  const row = { id: ID, revision: 2, application_id: null, title: "t", pinned: false, archived: true, company_id: null, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" };
  let kept: Kept | null = null;
  const writes: Array<unknown> = [];
  let ran = 0;
  const base = recorder((sql, params) => {
    if (sql.startsWith("UPDATE idempotency_keys")) {
      writes.push(params[1]);
      if (refuses(writes.length)) {throw new Error("secret words");}
      kept = { hash: kept?.hash, status: params[1], body: params[2], headers: params[3] };
      return [];
    }
    if (sql.includes("FROM idempotency_keys")) {
      // Older than the pending window, so only a stored answer keeps the route from running again.
      const stored: Row = { id: ID, request_hash: String(kept?.hash), response_status: Number(kept?.status), response_body: kept?.body instanceof Uint8Array ? kept.body : null, response_headers: String(kept?.headers), created_at: "2000-01-01T00:00:00Z" };
      return [stored];
    }
    if (sql.startsWith("UPDATE conversations")) {ran += 1; return [{ ...row, revision: 3 }];}
    if (sql.includes("FROM conversations")) {return [row];}
    return null;
  });
  // The recorder takes every insert of a key, so this one is answered before it.
  const query: Deps["query"] = async (sql, params = []) => {
    if (!sql.startsWith("INSERT INTO idempotency_keys")) {return base.query(sql, params);}
    if (kept) {return { rows: [], rowCount: 0 };}
    kept = { hash: params[4], status: null, body: null, headers: null };
    return { rows: [{ id: ID }], rowCount: 1 };
  };
  const send = () => handle(new Request(`https://core.example/api/v1/conversations/${ID}/archive`, {
    method: "POST",
    headers: { authorization: "Bearer t", "content-type": "application/json", "idempotency-key": ID },
    body: JSON.stringify({ expectedRevision: 2 }),
  }), { APP_ENV: "production" }, { query });
  return { send, writes, ran: () => ran };
};

test("a write of the answer that fails once is made again, and the key gives the answer back", async (t) => {
  t.mock.method(console, "error", () => {});
  const w = world((attempt) => attempt === 1);
  const first = await w.send();
  const second = await w.send();
  assert.deepEqual([first.status, second.status, w.ran()], [200, 200, 1]);
  assert.equal(await second.text(), await first.text());
});

test("an answer that cannot be kept leaves the key refusing, so the request never runs again", async (t) => {
  const lines: Array<string> = [];
  t.mock.method(console, "error", (line: string) => { lines.push(line); });
  const w = world((attempt) => attempt <= 2);
  assert.equal((await w.send()).status, 200);
  const again = await w.send();
  const body: { error: { code: string } } = await again.json();
  assert.deepEqual([again.status, body.error.code, w.ran()], [409, "IDEMPOTENCY_CONFLICT", 1]);
  assert.deepEqual(w.writes, [200, 200, 409]);
  assert.equal(lines.length, 1);
  assert.match(lines[0] ?? "", /^idempotency answer not kept: Error/);
  assert.doesNotMatch(lines[0] ?? "", /secret words/);
});
