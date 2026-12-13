import assert from "node:assert/strict";
import { test } from "node:test";

import { postgresStore } from "../src/postgres.ts";
import type { Sql } from "../src/postgres.ts";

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
