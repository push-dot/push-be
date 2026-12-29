import assert from "node:assert/strict";
import { test } from "node:test";

import type { DbValue, QueryResult, Row } from "../src/db.ts";
import { asJsonObject, isJsonObject } from "../src/json.ts";
import type { JsonObject } from "../src/json.ts";
import { runEventTriggers } from "../src/routes/event-wakeups.ts";
import { routineJobOutcome } from "../src/routes/routine-outcomes.ts";
import { runRoutines } from "../src/routes/routine-runs.ts";
import { routineSlot } from "../src/routes/routine-shared.ts";
import { consumeCheckBudget } from "../src/routes/routine-turns.ts";
import { listEventTriggers } from "../src/routes/event-triggers.ts";
import type { Ctx, UserRow } from "../src/types.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const BOT = "b0b0b0b0-b0b0-4b0b-8b0b-b0b0b0b0b0b0";
const ROUTINE = "r0r0r0r0-r0r0-4r0r-8r0r-r0r0r0r0r0r0";
const THREAD = "c0c0c0c0-c0c0-4c0c-8c0c-c0c0c0c0c0c0";
const NOW = new Date("2026-12-19T08:15:00+09:00");

const USER_ROW: UserRow = {
  id: USER, displayName: "Ada", locale: "ko", email: "ada@example.com", provider: "email",
  plan: "FREE", subscriptionStatus: "ACTIVE", stripeCustomerId: null, periodEndsAt: null,
  createdAt: "", accountType: "PERSONAL", companyId: null, companyRole: null,
};

const result = (rows: QueryResult["rows"]): QueryResult => ({ rows, rowCount: rows.length });
const emptyQuery: Ctx["deps"]["query"] = async () => result([]);
const calendarTriggerQuery: Ctx["deps"]["query"] = async (sql, params = []) => {
  if (sql.includes("FROM bot_event_triggers t")) {
    return result([{
      bot_id: BOT, service: "GOOGLE_CALENDAR", event_type: "CHANGE", enabled: true,
      last_checked_at: null, user_id: USER, bot_kind: "push", plan: "FREE",
      conversation_id: THREAD,
    }]);
  }
  return emptyQuery(sql, params);
};

const ctxFor = (
  query: Ctx["deps"]["query"],
  env: Ctx["env"] = {},
  now = NOW,
): Ctx => ({
  request: new Request("https://core.example/api/v1/internal/notifications/run", { method: "POST" }),
  env,
  deps: { query, fetch: async () => new Response("{}", { status: 200 }) },
  rid: "rid",
  url: new URL("https://core.example/api/v1/internal/notifications/run"),
  user: USER_ROW,
  now,
});

const routineRow = (overrides: Row = {}): Row => ({
  id: ROUTINE, user_id: USER, bot_id: BOT, kind: "look_around", interval_minutes: 720,
  enabled: true, consecutive_failures: 0, plan: "FREE", ...overrides,
});

const slotAt = (iso: string) => routineSlot("look_around", 720, new Date(iso));

test("a New York morning slot is 08:15 there, and a Kolkata slot is 08:45", () => {
  const ny = new Date("2027-01-11T13:15:00Z");
  const nySlot = routineSlot("look_around", 720, ny, "America/New_York");
  assert.equal(nySlot?.slotKey, "2027-01-11T08:15");
  assert.equal(nySlot?.scheduledFor.toISOString(), ny.toISOString());
  const kolkata = new Date("2027-01-11T03:15:00Z");
  const kolkataSlot = routineSlot("look_around", 720, kolkata, "Asia/Kolkata");
  assert.equal(kolkataSlot?.slotKey, "2027-01-11T08:45");
  assert.equal(kolkataSlot?.scheduledFor.toISOString(), kolkata.toISOString());
});

test("look_around only has the 08:15 and 13:15 KST slots", () => {
  const at = slotAt;
  assert.equal(at("2026-12-19T08:00:00+09:00")?.slotKey, "2026-12-19T08:15");
  assert.equal(at("2026-12-19T08:15:00+09:00")?.slotKey, "2026-12-19T08:15");
  assert.equal(at("2026-12-19T13:15:00+09:00")?.slotKey, "2026-12-19T13:15");
  assert.equal(at("2026-12-19T12:15:00+09:00")?.slotKey, "2026-12-19T08:15", "late by more than the grace");
  assert.equal(at("2026-12-19T07:15:00+09:00"), null);
  assert.equal(at("2026-12-19T22:15:00+09:00")?.slotKey, "2026-12-19T13:15");
});

test("a routine with SQL candidates queues one wakeup and skips a duplicate slot", async () => {
  const wakeups: Array<Array<unknown>> = [];
  const jobs: Array<Array<unknown>> = [];
  const query: Ctx["deps"]["query"] = async (sql, params = []) => {
    if (sql.includes("SELECT now() AS now")) {return result([{ now: NOW }]);}
    if (sql.includes("FROM bot_routines")) {return result([routineRow()]);}
    if (sql.includes("FROM job_postings p")) {
      return result([{
        item_key: "deadline:p1:2026-12-22", title: "백엔드 개발자",
        source_kind: "posting", source_id: "p1",
      }]);
    }
    if (sql.includes("FROM conversations WHERE bot_id")) {return result([{ id: THREAD }]);}
    if (sql.includes("INSERT INTO bot_wakeups")) {
      if (wakeups.some((w) => w[4] === params[4])) {return result([]);}
      wakeups.push(params);
      return result([{ id: "w1" }]);
    }
    if (sql.includes("INSERT INTO bot_check_usage")) {return result([{ model_calls: 1 }]);}
    if (sql.includes("SELECT c.company_id")) {
      return result([{ company_id: null, company_plan: null, user_plan: "FREE", last: null }]);
    }
    if (sql.includes("INSERT INTO chat_jobs")) {jobs.push(params); return result([{ job_id: String(params[0]) }]);}
    return result([]);
  };
  const ctx = ctxFor(query, { AI_ORIGIN: "https://ai.example", INTERNAL_JOB_TOKEN: "job" });
  assert.equal(await runRoutines(ctx), 1);
  assert.equal(await runRoutines(ctx), 0, "same routine and slot is claimed once");
  assert.equal(wakeups.length, 1);
  assert.equal(wakeups[0][6], "QUEUED");
  assert.equal(wakeups[0][8], true, "model_called");
  assert.equal(jobs.length, 1);
  const payload = JSON.parse(String(jobs[0][3]));
  assert.equal(payload.origin, "routine");
  assert.equal(payload.system_note, true);
  assert.equal(payload.routineId, ROUTINE);
});

test("no candidates leaves a skipped wakeup and never calls a model", async () => {
  const wakeups: Array<Array<unknown>> = [];
  const query: Ctx["deps"]["query"] = async (sql, params = []) => {
    if (sql.includes("SELECT now() AS now")) {return result([{ now: NOW }]);}
    if (sql.includes("FROM bot_routines")) {return result([routineRow()]);}
    if (sql.includes("INSERT INTO bot_wakeups")) {wakeups.push(params); return result([{ id: "w1" }]);}
    return result([]);
  };
  assert.equal(await runRoutines(ctxFor(query)), 0);
  assert.equal(wakeups.length, 1);
  assert.equal(wakeups[0][6], "SKIPPED");
  assert.equal(wakeups[0][7], "no_candidates");
  assert.equal(wakeups[0][8], false);
});

test("a slot missed by more than ten minutes is skipped by the DB clock", async () => {
  const wakeups: Array<Array<unknown>> = [];
  const query: Ctx["deps"]["query"] = async (sql, params = []) => {
    if (sql.includes("SELECT now() AS now")) {
      return result([{ now: new Date("2026-12-19T08:30:00+09:00") }]);
    }
    if (sql.includes("FROM bot_routines")) {return result([routineRow()]);}
    if (sql.includes("INSERT INTO bot_wakeups")) {wakeups.push(params); return result([{ id: "w1" }]);}
    return result([]);
  };
  assert.equal(await runRoutines(ctxFor(query)), 0);
  assert.equal(wakeups[0][6], "SKIPPED");
  assert.equal(wakeups[0][7], "missed");
});

test("the daily model budget is FREE 2, PRO 6 and ULTRA 24", async () => {
  for (const [plan, limit] of [["FREE", 2], ["PRO", 6], ["ULTRA", 24]] as const) {
    let calls = 0;
    const query: Ctx["deps"]["query"] = async (sql, params = []) => {
      if (!sql.includes("INSERT INTO bot_check_usage")) {return result([]);}
      if (calls >= Number(params[2])) {return result([]);}
      calls += 1;
      return result([{ model_calls: calls }]);
    };
    const allowed = [];
    for (let i = 0; i < limit + 1; i += 1) {
      allowed.push(await consumeCheckBudget(query, USER, plan, NOW));
    }
    assert.deepEqual(allowed, [...Array<boolean>(limit).fill(true), false]);
  }
});

test("F-10 registers internal, Gmail, Calendar, Drive and email triggers; a dark flag stays inactive", async () => {
  const rows = [
    { service: "INTERNAL", event_type: "DEADLINE", enabled: true, last_checked_at: null },
    { service: "INTERNAL", event_type: "INTERVIEW", enabled: true, last_checked_at: null },
    { service: "INTERNAL", event_type: "APPLICATION_CHANGE", enabled: true, last_checked_at: null },
    { service: "GMAIL", event_type: "MESSAGE", enabled: true, last_checked_at: null },
    { service: "GOOGLE_CALENDAR", event_type: "CHANGE", enabled: true, last_checked_at: null },
    { service: "GOOGLE_DRIVE", event_type: "FILE_CHANGE", enabled: true, last_checked_at: null },
    { service: "EMAIL", event_type: "RECEIVED", enabled: true, last_checked_at: null },
  ];
  const query: Ctx["deps"]["query"] = async (sql) => {
    if (sql.includes("FROM bots WHERE id")) {return result([{ id: BOT }]);}
    if (sql.includes("FROM bot_event_triggers")) {return result(rows);}
    if (sql.includes("FROM google_integrations")) {
      return result([{ scopes: ["https://www.googleapis.com/auth/gmail.readonly"] }]);
    }
    if (sql.includes("FROM user_email_aliases")) {return result([]);}
    return result([]);
  };
  const res = await listEventTriggers(ctxFor(query, {
    GOOGLE_GMAIL_BETA_ENABLED: "true",
    GOOGLE_CALENDAR_ENABLED: "false",
    GOOGLE_DRIVE_ENABLED: "false",
    EMAIL_INBOUND_ENABLED: "false",
  }), "push");
  const body = asJsonObject(await res.json());
  const data = asJsonObject(body.data);
  const triggers = (Array.isArray(data.triggers) ? data.triggers : []).filter(isJsonObject);
  assert.equal(triggers.length, 7);
  const gmail = triggers.find((t) => t.service === "GMAIL");
  const calendar = triggers.find((t) => t.service === "GOOGLE_CALENDAR");
  const drive = triggers.find((t) => t.service === "GOOGLE_DRIVE");
  assert.equal(gmail?.active, true);
  assert.equal(calendar?.featureEnabled, false);
  assert.equal(calendar?.active, false, "registered but not running while the flag is off");
  assert.equal(drive?.active, false);
});

type FailureWorld = {
  updates: Array<{ sql: string; params: Array<unknown> }>;
  notifications: Array<Array<unknown>>;
  ops: Array<Array<unknown>>;
  query: Ctx["deps"]["query"];
};

const failureWorld = (failures: number, error: DbValue, locale?: string): FailureWorld => {
  const world: FailureWorld = {
    updates: [],
    notifications: [],
    ops: [],
    query: async () => result([]),
  };
  world.query = async (sql, params = []) => {
    if (sql.includes("FROM ai_jobs WHERE id")) {
      return result([{ payload: { routineId: ROUTINE, wakeupId: "w1" }, error }]);
    }
    if (sql.includes("FROM bot_wakeups WHERE id")) {
      return result([{ id: "w1", user_id: USER, bot_id: BOT }]);
    }
    if (sql.includes("FROM bot_routines WHERE id")) {
      return result([routineRow({ consecutive_failures: failures - 1 })]);
    }
    if (sql.startsWith("UPDATE bot_routines")) {
      world.updates.push({ sql, params });
      return result([{ consecutive_failures: failures }]);
    }
    if (sql.includes("INSERT INTO notification_dedupes")) {
      return result([{ dedupe_key: String(params[0]) }]);
    }
    if (sql.includes("INSERT INTO notifications")) {
      world.notifications.push(params);
      return result([{ id: String(params[0]) }]);
    }
    if (sql.includes("INSERT INTO ops_alerts")) {
      world.ops.push(params);
      return result([{ id: "op" }]);
    }
    if (locale && sql.includes("SELECT locale FROM users")) {return result([{ locale }]);}
    return result([]);
  };
  return world;
};

const runFailure = async (world: FailureWorld) => {
  const ctx = ctxFor(world.query);
  const suppress = await routineJobOutcome(ctx, "job-1", "failed");
  return { suppress };
};

test("F-27 notifies on the first failure and disables on the fifth", async () => {
  const first = failureWorld(1, { code: "INTERNAL" });
  assert.equal((await runFailure(first)).suppress, true);
  assert.equal(first.notifications.length, 1);
  assert.equal(first.notifications[0][3], "점검을 마치지 못했어요");

  const fifth = failureWorld(5, { code: "INTERNAL" });
  await runFailure(fifth);
  assert.equal(fifth.updates.some((u) => String(u.params[0]) === ROUTINE && u.sql.includes("enabled = false")), true);
  assert.equal(fifth.notifications.some((n) => n[3] === "루틴을 멈췄어요"), true);
});

test("an English account hears that the routine paused", async () => {
  const fifth = failureWorld(5, { code: "INTERNAL" }, "en");
  await runFailure(fifth);
  const note = fifth.notifications.find((n) => n[3] === "Routine paused");
  assert.ok(note);
  assert.equal(note[4], "It failed several times in a row, so it's paused. You can turn it back on in Settings.");
});

const doneCheck = async (payload: JsonObject, cards: Array<Row> = []): Promise<boolean> => {
  const query: Ctx["deps"]["query"] = async (sql) => {
    if (sql.includes("FROM ai_jobs WHERE id")) {return result([{ payload, error: null }]);}
    if (sql.includes("FROM chat_events") && sql.includes("'result'") && sql.includes("'choice'")) {return result(cards);}
    if (sql.startsWith("UPDATE")) {return result([]);}
    return result([]);
  };
  return routineJobOutcome(ctxFor(query), "job-1", "done");
};

test("a finished event check without a card is silent", async () => {
  const event: JsonObject = { eventTrigger: { service: "GMAIL", eventType: "MESSAGE" } };
  assert.equal(await doneCheck(event), true);
  assert.equal(await doneCheck(event, [{ present: 1 }]), false);
  assert.equal(await doneCheck({ ...event, resume: true }), false);
  assert.equal(await doneCheck({}), false);
});

test("O-149 sends provider failures to ops only and O-148 credit failures do not count", async () => {
  const provider = failureWorld(1, { code: "PROVIDER_ERROR", details: { cause: "rate_limit" } });
  await runFailure(provider);
  assert.equal(provider.ops.length, 1);
  assert.equal(provider.notifications.length, 0);

  const credit = failureWorld(1, { code: "INSUFFICIENT_CREDITS" });
  await runFailure(credit);
  assert.equal(credit.updates.length, 0, "credit shortage is not a consecutive failure");
  assert.equal(credit.notifications.length, 0);
});
test("an external Gmail event wakes the bot after the rule filter and light-model decision", async () => {
  const calls: Array<string> = [];
  const wakeups: Array<Array<unknown>> = [];
  const jobs: Array<Array<unknown>> = [];
  const query: Ctx["deps"]["query"] = async (sql, params = []) => {
    if (sql.includes("FROM bots b") && sql.includes("NOT EXISTS")) {return result([]);}
    if (sql.includes("FROM bot_event_triggers t")) {
      return result([{
        bot_id: BOT, service: "GMAIL", event_type: "MESSAGE", enabled: true,
        last_checked_at: null, user_id: USER, bot_kind: "push", plan: "FREE",
        conversation_id: THREAD,
      }]);
    }
    if (sql.includes("FROM google_integrations")) {
      return result([{ scopes: ["https://www.googleapis.com/auth/gmail.readonly"] }]);
    }
    if (sql.includes("FROM user_email_aliases")) {return result([]);}
    if (sql.includes("FROM bot_service_connections")) {return result([]);}
    if (sql.includes("FROM google_messages")) {
      return result([{
        id: "m1", external_id: "m1", sender: "hr@acme.com", subject: "면접 안내",
        snippet: "내일 면접이 있어요", received_at: NOW.toISOString(),
      }]);
    }
    if (sql.includes("INSERT INTO bot_check_usage")) {return result([{ model_calls: 1 }]);}
    if (sql.includes("INSERT INTO bot_event_receipts")) {return result([{ event_key: "gmail:m1" }]);}
    if (sql.includes("UPDATE bot_event_triggers")) {return result([]);}
    if (sql.includes("INSERT INTO bot_wakeups")) {wakeups.push(params); return result([{ id: "w1" }]);}
    if (sql.includes("SELECT c.company_id")) {
      return result([{ company_id: null, company_plan: null, user_plan: "FREE", last: null }]);
    }
    if (sql.includes("INSERT INTO chat_jobs")) {jobs.push(params); return result([{ job_id: String(params[0]) }]);}
    return result([]);
  };
  const ctx = ctxFor(query, {
    AI_ORIGIN: "https://ai.example",
    GOOGLE_GMAIL_BETA_ENABLED: "true",
  });
  ctx.deps.fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/internal/events/classify")) {
      return new Response(JSON.stringify({
        data: { decisions: { "gmail:m1": { wake: true, title: "면접 안내", reason: "내일 면접" } } },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("{}", { status: 200 });
  };
  assert.equal(await runEventTriggers(ctx), 1);
  assert.equal(wakeups.length, 1);
  assert.equal(wakeups[0][9], "event");
  const payload = JSON.parse(String(jobs[0][3]));
  assert.equal(payload.origin, "routine");
  assert.deepEqual(payload.eventTrigger, { service: "GMAIL", eventType: "MESSAGE" });
  assert.equal(calls.some((url) => url.endsWith("/internal/events/classify")), true);
});

test("a dark Calendar/Drive flag registers the trigger but never runs it", async () => {
  const calls: Array<string> = [];
  const ctx = ctxFor(calendarTriggerQuery, { GOOGLE_CALENDAR_ENABLED: "false" });
  ctx.deps.fetch = async (input) => {
    calls.push(String(input));
    return new Response("{}", { status: 200 });
  };
  assert.equal(await runEventTriggers(ctx), 0);
  assert.deepEqual(calls, []);
});

test("an internal deadline event wakes without calling a model", async () => {
  const wakeups: Array<Array<unknown>> = [];
  const jobs: Array<Array<unknown>> = [];
  const query: Ctx["deps"]["query"] = async (sql, params = []) => {
    if (sql.includes("FROM bots b") && sql.includes("NOT EXISTS")) {return result([]);}
    if (sql.includes("FROM bot_event_triggers t")) {
      return result([{
        bot_id: BOT, service: "INTERNAL", event_type: "DEADLINE", enabled: true,
        last_checked_at: null, user_id: USER, bot_kind: "push", plan: "FREE",
        conversation_id: THREAD,
      }]);
    }
    if (sql.includes("FROM job_postings p")) {
      return result([{ id: "p1", title: "백엔드 개발자" }]);
    }
    if (sql.includes("INSERT INTO bot_event_receipts")) {return result([{ event_key: "deadline:p1:2026-12-22" }]);}
    if (sql.includes("INSERT INTO bot_wakeups")) {wakeups.push(params); return result([{ id: "w1" }]);}
    if (sql.includes("SELECT c.company_id")) {
      return result([{ company_id: null, company_plan: null, user_plan: "FREE", last: null }]);
    }
    if (sql.includes("INSERT INTO chat_jobs")) {jobs.push(params); return result([{ job_id: String(params[0]) }]);}
    return result([]);
  };
  const ctx = ctxFor(query, { AI_ORIGIN: "https://ai.example" });
  assert.equal(await runEventTriggers(ctx), 1);
  assert.equal(wakeups[0][9], "event");
  assert.equal(jobs.length, 1);
});

test("event triggers read each service's change query", async () => {
  const services = [
    ["INTERNAL", "INTERVIEW"],
    ["INTERNAL", "APPLICATION_CHANGE"],
    ["EMAIL", "RECEIVED"],
    ["GOOGLE_CALENDAR", "CHANGE"],
    ["GOOGLE_DRIVE", "FILE_CHANGE"],
  ] as const;
  const seen: Array<string> = [];
  const query: Ctx["deps"]["query"] = async (sql, params = []) => {
    seen.push(sql);
    if (sql.includes("FROM bots b") && sql.includes("NOT EXISTS")) {return result([]);}
    if (sql.includes("FROM bot_event_triggers t")) {
      return result(services.map(([service, eventType]) => ({
        bot_id: BOT, service, event_type: eventType, enabled: true,
        last_checked_at: null, user_id: USER, bot_kind: "push", plan: "FREE",
        conversation_id: THREAD,
      })));
    }
    if (sql.includes("FROM google_integrations")) {
      return result([{ scopes: ["https://www.googleapis.com/auth/calendar.events.owned"] }]);
    }
    if (sql.includes("FROM google_drive_connections")) {return result([{ needs_reauth: false }]);}
    if (sql.includes("FROM user_email_aliases")) {return result([{ user_id: USER }]);}
    return result([]);
  };
  const ctx = ctxFor(query, {
    GOOGLE_CALENDAR_ENABLED: "true",
    GOOGLE_DRIVE_ENABLED: "true",
    EMAIL_INBOUND_ENABLED: "true",
  });
  assert.equal(await runEventTriggers(ctx), 0);
  for (const table of ["calendar_events", "applications", "inbound_emails", "calendar_changes", "sources"]) {
    assert.ok(seen.some((sql) => sql.includes(`FROM ${table}`)), `${table} change query ran`);
  }
});
