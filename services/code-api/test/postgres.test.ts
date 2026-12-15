import assert from "node:assert/strict";
import { test } from "node:test";

import type { JsonObject } from "../src/http.ts";
import { isoTimestamp, postgresStore } from "../src/postgres.ts";
import type { Sql } from "../src/postgres.ts";
import { MemoryStore } from "../src/store.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const AT = "2026-12-12T00:00:00.000Z";

function noop(): void {}

test("overlapping event inserts retry a duplicate seq", async () => {
  let committed = 0;
  let entered = 0;
  let release: () => void = noop;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const sql: Sql = {
    async query(text) {
      if (!text.includes("INSERT INTO code.code_events")) {return [];}
      const proposed = committed + 1;
      entered += 1;
      if (entered === 1) {
        await gate;
      } else if (entered === 2) {
        release();
      }
      if (proposed <= committed) {
        const error = new Error("duplicate key value violates unique constraint");
        Object.assign(error, { code: "23505" });
        throw error;
      }
      committed = proposed;
      return [{ seq: proposed, created_at: AT }];
    },
  };
  const store = postgresStore(sql);
  const [left, right] = await Promise.all([
    store.addEvent({ sessionId: "s", kind: "token", payload: { text: "a" }, at: AT }),
    store.addEvent({ sessionId: "s", kind: "token", payload: { text: "b" }, at: AT }),
  ]);
  assert.deepEqual([left.seq, right.seq].sort((a, b) => a - b), [1, 2]);
});

test("a default install skips a plugin that has been dismissed", async () => {
  const queries: Array<string> = [];
  const sql: Sql = {
    async query(text) {
      queries.push(text);
      return [];
    },
  };
  await postgresStore(sql).insertInstall({
    userId: USER, pluginId: "push-app", enabled: true, version: "1", config: {}, at: AT,
  });
  assert.match(queries[0] ?? "", /NOT EXISTS/);
  assert.match(queries[0] ?? "", /plugin_dismissals/);
});

test("reinstall updates version and config and leaves enabled alone", async () => {
  const queries: Array<string> = [];
  const sql: Sql = {
    async query(text) {
      queries.push(text);
      return [{ plugin_id: "superpowers" }];
    },
  };
  const updated = await postgresStore(sql).updateInstall(USER, "superpowers", "6.1.1", { replaced: true }, AT);
  assert.equal(updated, true);
  assert.match(queries[0] ?? "", /SET version = \$3, config = \$4::jsonb/);
  assert.doesNotMatch(queries[0] ?? "", /enabled/);
});

const RAW = "2026-12-13 11:08:35.577+00";
const ISO = "2026-12-13T11:08:35.577Z";

test("postgres timestamps are returned as ISO 8601 UTC", async () => {
  assert.equal(isoTimestamp(RAW), ISO);
  assert.equal(isoTimestamp(ISO), ISO);
  const sessionRow: JsonObject = {
    id: "s",
    owner_user_id: USER,
    title: "Code",
    status: "idle",
    repo_full_name: null,
    pr_url: null,
    conversation_id: null,
    approval_id: null,
    idempotency_key: null,
    created_at: RAW,
    updated_at: RAW,
  };
  const eventRows: Array<JsonObject> = [
    { seq: 4, kind: "token", payload: { text: "3" }, created_at: RAW },
    { seq: 5, kind: "done", payload: { summary: "ok" }, created_at: "2026-12-13 11:08:36.1+00" },
  ];
  const sql: Sql = {
    async query(text) {
      if (text.includes("code.code_sessions")) {return [sessionRow];}
      if (text.includes("ORDER BY seq DESC")) {return eventRows;}
      return [];
    },
  };
  const store = postgresStore(sql);
  const session = await store.getSession("s");
  assert.equal(session?.createdAt, ISO);
  assert.equal(session?.updatedAt, ISO);
  const events = await store.recentEvents("s", 2);
  assert.equal(events.length, 2);
  assert.deepEqual(events.map((event) => event.seq), [4, 5]);
  assert.equal(events[0]?.createdAt, ISO);
  assert.equal(events[1]?.createdAt, "2026-12-13T11:08:36.100Z");

  const memory = new MemoryStore();
  await memory.insertSession({
    id: "s", ownerUserId: USER, title: "Code", repoFullName: null, conversationId: null, approvalId: null, botId: null, model: null, idempotencyKey: null, at: RAW,
  });
  assert.equal((await memory.getSession("s"))?.createdAt, ISO);
});
