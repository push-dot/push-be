import assert from "node:assert/strict";
import { test } from "node:test";

import type { QueryResult } from "../src/db.ts";
import { dispatchNotificationJobs } from "../src/routes/notification-jobs.ts";
import { runTaskReminders } from "../src/routes/notification-watches.ts";
import type { Ctx, UserRow } from "../src/types.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const TASK = "22222222-2222-4222-8222-222222222222";
const NOW = new Date("2026-10-22T00:00:00Z");
const WAITING_SINCE = "2026-10-19T00:00:00.000Z";
const USER_ROW: UserRow = {
  id: USER,
  displayName: "Ada",
  locale: "ko",
  email: "ada@example.com",
  provider: "email",
  plan: "FREE",
  subscriptionStatus: "ACTIVE",
  stripeCustomerId: null,
  periodEndsAt: null,
  createdAt: "",
  accountType: "PERSONAL",
  companyId: null,
  companyRole: null,
};

const result = (rows: QueryResult["rows"]): QueryResult => ({ rows, rowCount: rows.length });

const world = () => {
  const claimed = new Set<string>();
  const inserts: Array<Array<unknown>> = [];
  const query: Ctx["deps"]["query"] = async (sql, params = []) => {
    if (sql.includes("FROM bot_tasks")) {
      return result([{ id: TASK, user_id: USER, title: "서류 보내기", waiting_since: WAITING_SINCE }]);
    }
    if (sql.includes("INSERT INTO notification_dedupes")) {
      const key = String(params[0]);
      if (claimed.has(key)) {return result([]);}
      claimed.add(key);
      return result([{ dedupe_key: key }]);
    }
    if (sql.includes("INSERT INTO notifications")) {
      inserts.push(params);
      return result([{ id: String(params[0]) }]);
    }
    if (sql.includes("user_devices")) {return result([]);}
    return result([]);
  };
  return { query, inserts, claimed };
};

const ctx = (query: Ctx["deps"]["query"]): Ctx => ({
  request: new Request("https://core.example/api/v1/internal/notifications/run", { method: "POST" }),
  env: { APP_ENV: "production", QUEUE_BACKEND: "postgres" },
  deps: { query, now: () => NOW },
  rid: "rid",
  url: new URL("https://core.example/api/v1/internal/notifications/run"),
  user: USER_ROW,
  now: NOW,
});

test("a task waiting three days is pushed exactly once", async () => {
  const w = world();
  assert.equal(await runTaskReminders(ctx(w.query)), 1);
  assert.equal(await runTaskReminders(ctx(w.query)), 0);
  assert.equal(w.inserts.length, 1);
  assert.equal(w.inserts[0][1], USER);
  assert.equal(w.inserts[0][3], "할 일을 확인해 주세요");
  assert.deepEqual(JSON.parse(String(w.inserts[0][5])), { kind: "bot_task", id: TASK });
  const key = [...w.claimed][0];
  assert.equal(key, `task-waiting:${TASK}:${Date.parse(WAITING_SINCE)}`);
});
test("the hourly run leaves tasks, routines and event checks alone while they are switched off", async () => {
  const seen: Array<string> = [];
  const query: Ctx["deps"]["query"] = async (sql) => { seen.push(sql); return result([]); };
  const run = async (extra: Partial<Ctx["env"]>): Promise<number> => {
    seen.length = 0;
    const base = ctx(query);
    const request = new Request(base.url, { method: "POST", headers: { authorization: "Bearer job" } });
    const res = await dispatchNotificationJobs({ ...base, request, env: { ...base.env, INTERNAL_JOB_TOKEN: "job", ...extra } }, base.url.pathname);
    assert.equal(res?.status, 200);
    return seen.filter((sql) => /bot_tasks|bot_routines|bot_event_triggers/.test(sql)).length;
  };
  assert.equal(await run({}), 0);
  assert.ok((await run({ BOT_CHECKS_ENABLED: "true" })) >= 3);
});
