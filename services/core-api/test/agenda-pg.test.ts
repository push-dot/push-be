import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { isJsonObject } from "../src/json.ts";
import type { JsonObject } from "../src/json.ts";
import { kstDayBounds } from "../src/routes/agenda.ts";
import { encodeCursor } from "../src/time.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const sectionOf = (payload: JsonObject, name: string): JsonObject => {
  const sections = payload.sections;
  assert.ok(Array.isArray(sections));
  const found = sections.find((entry) => isJsonObject(entry) && entry.section === name);
  assert.ok(isJsonObject(found), name);
  return found;
};

const itemsOf = (section: JsonObject): Array<JsonObject> => {
  const items = section.items;
  assert.ok(Array.isArray(items));
  return items.filter(isJsonObject);
};

const countsOf = (payload: JsonObject): JsonObject => {
  const counts = payload.counts;
  assert.ok(isJsonObject(counts));
  return counts;
};

test("the agenda lists what needs me, what runs and what finished today", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const pg = db.pg;
  const user = await db.person("PRO");
  const other = await db.person("FREE");
  const now = new Date();
  const { start } = kstDayBounds(now);
  const today = (hours: number): string => new Date(start.getTime() + hours * 3_600_000).toISOString();
  const yesterday = new Date(start.getTime() - 3_600_000).toISOString();
  const expiresAt = new Date(now.getTime() + 3_600_000).toISOString();
  const expiredAt = new Date(now.getTime() - 3_600_000).toISOString();

  const insert = async (sql: string, params: Array<unknown>): Promise<string> => {
    const result = await pg.query(sql, params);
    return String(result.rows[0]?.id);
  };

  const openTask = await insert(
    "INSERT INTO bot_tasks (user_id, title, status, created_at, updated_at) VALUES ($1, 'open task', 'open', $2, $2) RETURNING id",
    [user.id, today(5)]);
  await insert(
    "INSERT INTO bot_tasks (user_id, title, status, created_at, updated_at) VALUES ($1, 'done today', 'done', $2, $2) RETURNING id",
    [user.id, today(2)]);
  const doneYesterday = await insert(
    "INSERT INTO bot_tasks (user_id, title, status, created_at, updated_at) VALUES ($1, 'done yesterday', 'done', $2, $2) RETURNING id",
    [user.id, yesterday]);
  const otherTask = await insert(
    "INSERT INTO bot_tasks (user_id, title, status, created_at, updated_at) VALUES ($1, 'other user task', 'open', $2, $2) RETURNING id",
    [other.id, today(5)]);

  await insert(
    "INSERT INTO operations (id, user_id, type, status, created_at, updated_at) VALUES ($1, $2, 'BROWSER_HANDOVER', 'RUNNING', $3, $3) RETURNING id",
    [crypto.randomUUID(), user.id, today(5)]);
  await insert(
    `INSERT INTO operations (id, user_id, type, status, input_request, created_at, updated_at)
     VALUES ($1, $2, 'BROWSER_HANDOVER', 'NEEDS_INPUT', $3::jsonb, $4, $4) RETURNING id`,
    [crypto.randomUUID(), user.id, JSON.stringify({ code: "HANDOVER", message: "Need a human", fields: [] }), today(4)]);
  await insert(
    "INSERT INTO operations (id, user_id, type, status, created_at, updated_at) VALUES ($1, $2, 'JOB_ANALYSIS', 'SUCCEEDED', $3, $3) RETURNING id",
    [crypto.randomUUID(), user.id, today(1)]);

  const approval = await insert(
    `INSERT INTO approvals (id, user_id, kind, target_id, payload_hash, status, expires_at, tool_args, created_at, updated_at)
     VALUES ($1, $2, 'SECURE_INPUT', $1, 'hash', 'PENDING', $3, $4::jsonb, $5, $5) RETURNING id`,
    [crypto.randomUUID(), user.id, expiresAt,
      JSON.stringify({ kind: "secret", label: "Vault secret", value: "TOPSECRET-123", site: "https://example.com", mode: "persistent" }),
      today(3)]);
  const expired = await insert(
    `INSERT INTO approvals (id, user_id, kind, target_id, payload_hash, status, expires_at, tool_args, created_at, updated_at)
     VALUES ($1, $2, 'SECURE_INPUT', $1, 'hash', 'PENDING', $3, $4::jsonb, $5, $5) RETURNING id`,
    [crypto.randomUUID(), user.id, expiredAt, JSON.stringify({ kind: "secret", label: "Expired" }), today(2)]);

  const res = await db.call(user, "GET", "/me/agenda", undefined, { now: () => now });
  assert.equal(res.status, 200);
  const payload = res.body.data;
  assert.ok(isJsonObject(payload));
  assert.deepEqual(countsOf(payload), { needsMe: 3, inProgress: 1, doneToday: 2 });

  const needsMe = sectionOf(payload, "needs_me");
  const inProgress = sectionOf(payload, "in_progress");
  const doneToday = sectionOf(payload, "done_today");
  assert.deepEqual(itemsOf(needsMe).map((item) => item.source), ["task", "operation", "vault_request"]);
  assert.equal(itemsOf(needsMe)[0]?.id, openTask);
  assert.deepEqual(itemsOf(inProgress).map((item) => item.source), ["operation"]);
  assert.deepEqual(itemsOf(doneToday).map((item) => item.source), ["task", "operation"]);
  for (const section of [needsMe, inProgress, doneToday]) {
    assert.equal(section.nextCursor, null);
  }
  const needsInput = itemsOf(needsMe).find((item) => item.source === "operation");
  assert.equal(needsInput?.title, "Need a human");

  const titles = [needsMe, inProgress, doneToday].flatMap((section) =>
    itemsOf(section).map((item) => String(item.title)));
  assert.ok(titles.length > 0);
  for (const title of titles) {
    assert.doesNotMatch(title, /^[A-Z_]+$/);
  }
  const doneOperation = itemsOf(doneToday).find((item) => item.source === "operation");
  assert.equal(doneOperation?.title, "공고 분석하기");

  const english = await db.call(user, "GET", "/me/agenda?tab=all", undefined, { now: () => now }, {
    headers: { "accept-language": "en-US" },
  });
  assert.equal(english.status, 200);
  const englishPayload = english.body.data;
  assert.ok(isJsonObject(englishPayload));
  const englishOperation = itemsOf(sectionOf(englishPayload, "done_today")).find((item) => item.source === "operation");
  assert.equal(englishOperation?.title, "Analyze a job posting");

  const serialized = JSON.stringify(res.body);
  assert.equal(serialized.includes("TOPSECRET-123"), false);
  for (const absent of [otherTask, doneYesterday, expired]) {
    assert.equal(serialized.includes(absent), false);
  }

  const first = await db.call(user, "GET", "/me/agenda?tab=needs_me&limit=2", undefined, { now: () => now });
  assert.equal(first.status, 200);
  const firstPayload = first.body.data;
  assert.ok(isJsonObject(firstPayload));
  const firstPage = sectionOf(firstPayload, "needs_me");
  assert.deepEqual(itemsOf(firstPage).map((item) => item.source), ["task", "operation"]);
  const cursor = firstPage.nextCursor;
  assert.equal(typeof cursor, "string");

  const second = await db.call(user, "GET", `/me/agenda?tab=needs_me&limit=2&cursor=${encodeURIComponent(String(cursor))}`, undefined, { now: () => now });
  assert.equal(second.status, 200);
  const secondPayload = second.body.data;
  assert.ok(isJsonObject(secondPayload));
  const secondPage = sectionOf(secondPayload, "needs_me");
  assert.deepEqual(itemsOf(secondPage).map((item) => item.source), ["vault_request"]);
  assert.equal(secondPage.nextCursor, null);
  assert.equal(itemsOf(secondPage)[0]?.id, approval);

  const bad = await db.call(user, "GET", "/me/agenda?tab=needs_me&cursor=nope");
  assert.equal(bad.status, 400);
  assert.equal(bad.error?.code, "VALIDATION_ERROR");
  assert.equal(bad.error?.details.field, "cursor");
});

test("chat message operations never appear in the agenda or change its counts", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const pg = db.pg;
  const user = await db.person("PRO");
  const now = new Date();
  const { start } = kstDayBounds(now);
  const today = (hours: number): string => new Date(start.getTime() + hours * 3_600_000).toISOString();
  await pg.query(
    "INSERT INTO operations (id, user_id, type, status, created_at, updated_at) VALUES ($1, $2, 'JOB_ANALYSIS', 'RUNNING', $3, $3)",
    [crypto.randomUUID(), user.id, today(5)]);

  const before = await db.call(user, "GET", "/me/agenda?tab=all", undefined, { now: () => now });
  assert.equal(before.status, 200);
  const beforePayload = before.body.data;
  assert.ok(isJsonObject(beforePayload));
  const countsBefore = countsOf(beforePayload);

  await pg.query(
    `INSERT INTO operations (id, user_id, type, status, input_request, created_at, updated_at)
     VALUES ($1, $2, 'CHAT_MESSAGE', 'NEEDS_INPUT', $3::jsonb, $4, $4)`,
    [crypto.randomUUID(), user.id, JSON.stringify({ message: "chat needs input" }), today(4)]);
  await pg.query(
    "INSERT INTO operations (id, user_id, type, status, created_at, updated_at) VALUES ($1, $2, 'CHAT_MESSAGE', 'RUNNING', $3, $3)",
    [crypto.randomUUID(), user.id, today(3)]);
  await pg.query(
    "INSERT INTO operations (id, user_id, type, status, created_at, updated_at) VALUES ($1, $2, 'CHAT_MESSAGE', 'SUCCEEDED', $3, $3)",
    [crypto.randomUUID(), user.id, today(2)]);

  const after = await db.call(user, "GET", "/me/agenda?tab=all", undefined, { now: () => now });
  assert.equal(after.status, 200);
  const afterPayload = after.body.data;
  assert.ok(isJsonObject(afterPayload));
  assert.deepEqual(countsOf(afterPayload), countsBefore);
  const sections = afterPayload.sections;
  assert.ok(Array.isArray(sections));
  const items = sections.flatMap((section) => (isJsonObject(section) ? itemsOf(section) : []));
  const operationTypes = items.flatMap((item) => {
    const operation = item.operation;
    return isJsonObject(operation) && typeof operation.type === "string" ? [operation.type] : [];
  });
  assert.deepEqual(operationTypes, ["JOB_ANALYSIS"]);
  for (const item of items) {
    assert.doesNotMatch(String(item.title), /^[A-Z_]+$/);
  }
});

test("active bot suggestions show in needs_me and leave once done or dismissed", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const pg = db.pg;
  const user = await db.person("PRO");
  const other = await db.person("FREE");

  const active = String((await pg.query(
    `INSERT INTO bot_suggestions (user_id, item_key, title, body, status)
     VALUES ($1, 'suggestion:a', '이력서 다시 볼까요', '지난주 공고 마감이 사흘 남았어요', 'active') RETURNING id`,
    [user.id])).rows[0]?.id);
  await pg.query(
    `INSERT INTO bot_suggestions (user_id, item_key, title, status)
     VALUES ($1, 'suggestion:done', 'done suggestion', 'done')`,
    [user.id]);
  await pg.query(
    `INSERT INTO bot_suggestions (user_id, item_key, title, status)
     VALUES ($1, 'suggestion:dismissed', 'dismissed suggestion', 'dismissed')`,
    [user.id]);
  const otherActive = String((await pg.query(
    `INSERT INTO bot_suggestions (user_id, item_key, title, status)
     VALUES ($1, 'suggestion:other', 'other user suggestion', 'active') RETURNING id`,
    [other.id])).rows[0]?.id);

  const res = await db.call(user, "GET", "/me/agenda?tab=needs_me");
  assert.equal(res.status, 200);
  const payload = res.body.data;
  assert.ok(isJsonObject(payload));
  assert.equal(countsOf(payload).needsMe, 1);
  const items = itemsOf(sectionOf(payload, "needs_me")).filter((item) => item.source === "suggestion");
  assert.equal(items.length, 1);
  const item = items[0];
  assert.ok(item);
  assert.equal(item.id, active);
  const suggestion = item.suggestion;
  assert.ok(isJsonObject(suggestion));
  assert.equal(suggestion.itemKey, "suggestion:a");
  assert.equal(suggestion.body, "지난주 공고 마감이 사흘 남았어요");
  assert.deepEqual(suggestion.actions, [
    { id: "done", label: "했어요", method: "POST", path: `/api/v1/me/suggestions/${active}/done` },
    { id: "dismiss", label: "관심 없어요", method: "POST", path: `/api/v1/me/suggestions/${active}/dismiss` },
  ]);
  assert.equal(JSON.stringify(payload).includes(otherActive), false);

  const english = await db.call(user, "GET", "/me/agenda?tab=needs_me", undefined, {}, {
    headers: { "accept-language": "en-US" },
  });
  assert.equal(english.status, 200);
  const englishPayload = english.body.data;
  assert.ok(isJsonObject(englishPayload));
  const englishSuggestion = itemsOf(sectionOf(englishPayload, "needs_me"))
    .find((entry) => entry.source === "suggestion")?.suggestion;
  assert.ok(isJsonObject(englishSuggestion));
  assert.deepEqual(englishSuggestion.actions, [
    { id: "done", label: "Done", method: "POST", path: `/api/v1/me/suggestions/${active}/done` },
    { id: "dismiss", label: "Not interested", method: "POST", path: `/api/v1/me/suggestions/${active}/dismiss` },
  ]);

  await pg.query("UPDATE bot_suggestions SET status = 'done' WHERE id = $1", [active]);
  const after = await db.call(user, "GET", "/me/agenda?tab=needs_me");
  assert.equal(after.status, 200);
  const afterPayload = after.body.data;
  assert.ok(isJsonObject(afterPayload));
  assert.equal(countsOf(afterPayload).needsMe, 0);
  assert.equal(itemsOf(sectionOf(afterPayload, "needs_me")).some((entry) => entry.source === "suggestion"), false);
});

test("the agenda lists the unchecked checklist items of active applications", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const pg = db.pg;
  const user = await db.person("PRO");
  const job = crypto.randomUUID();
  const active = crypto.randomUUID();
  const rejected = crypto.randomUUID();
  await pg.query(
    "INSERT INTO jobs (id, user_id, company, title, source_kind, source_text) VALUES ($1, $2, 'Acme', 'Backend', 'TEXT', 's')",
    [job, user.id]);
  await pg.query(
    "INSERT INTO applications (id, user_id, job_id, company, title, stage) VALUES ($1, $2, $3, 'Acme', 'Backend', 'PREPARING')",
    [active, user.id, job]);
  await pg.query(
    "INSERT INTO applications (id, user_id, job_id, company, title, stage) VALUES ($1, $2, $3, 'Acme', 'Backend', 'REJECTED')",
    [rejected, user.id, job]);
  await pg.query(
    "INSERT INTO documents (id, user_id, application_id, title, kind, template, status) VALUES ($1, $2, $3, 'Resume', 'RESUME', 'SIMPLE', 'FINALIZED')",
    [crypto.randomUUID(), user.id, active]);

  const res = await db.call(user, "GET", "/me/agenda?tab=needs_me&limit=100");
  assert.equal(res.status, 200);
  const payload = res.body.data;
  assert.ok(isJsonObject(payload));
  assert.equal(countsOf(payload).needsMe, 4);
  const items = itemsOf(sectionOf(payload, "needs_me"));
  assert.deepEqual(items.map((item) => String(item.id)).sort(), [
    `${active}:analysis`,
    `${active}:applied`,
    `${active}:evidence`,
    `${active}:interview_prep`,
  ].sort());
  for (const item of items) {
    assert.equal(item.source, "application_check");
    assert.equal(item.section, "needs_me");
    assert.equal(item.applicationId, active);
    assert.equal(item.company, "Acme");
    assert.equal(typeof item.at, "string");
  }
  assert.equal(JSON.stringify(payload).includes(rejected), false);

  const seen: Array<string> = [];
  let cursor: string | null = null;
  do {
    const path = `/me/agenda?tab=needs_me&limit=2${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`;
    const pageRes: Awaited<ReturnType<BotsPg["call"]>> = await db.call(user, "GET", path);
    assert.equal(pageRes.status, 200);
    const pagePayload = pageRes.body.data;
    assert.ok(isJsonObject(pagePayload));
    const section = sectionOf(pagePayload, "needs_me");
    seen.push(...itemsOf(section).map((item) => String(item.id)));
    cursor = typeof section.nextCursor === "string" ? section.nextCursor : null;
  } while (cursor !== null);
  assert.equal(seen.length, new Set(seen).size);

  const all = await db.call(user, "GET", "/me/agenda?tab=all&limit=100");
  assert.equal(all.status, 200);
  const allPayload = all.body.data;
  assert.ok(isJsonObject(allPayload));
  const allIds = itemsOf(sectionOf(allPayload, "needs_me")).map((item) => String(item.id));
  assert.deepEqual([...seen].sort(), [...allIds].sort());

  const bad = await db.call(user, "GET", "/me/agenda?tab=needs_me&cursor=nope");
  assert.equal(bad.status, 400);
  const badId = await db.call(user, "GET",
    `/me/agenda?tab=needs_me&cursor=${encodeURIComponent(encodeCursor(new Date(), `${active}:bogus`))}`);
  assert.equal(badId.status, 400);
});

test("a user deletes a suggestion and a task; the key of the suggestion stays hidden", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const pg = db.pg;
  const user = await db.person("FREE");
  const other = await db.person("FREE");
  const idOf = async (sql: string): Promise<string> => String((await pg.query(sql, [user.id])).rows[0]?.id);
  const suggestion = await idOf("INSERT INTO bot_suggestions (user_id, item_key, title, body) VALUES ($1, 'suggestion:x', '제목', '내용') RETURNING id");
  const task = await idOf("INSERT INTO bot_tasks (user_id, title) VALUES ($1, '할 일') RETURNING id");
  await pg.query("INSERT INTO bot_task_events (task_id, user_id, to_status, revision) VALUES ($1, $2, 'open', 1)", [task, user.id]);
  for (const [person, key] of [[user, "suggestion:x"], [user, "suggestion:y"], [other, "suggestion:x"]] as const) {
    await pg.query("INSERT INTO suggestion_outcomes (user_id, item_key, outcome, idempotency_key) VALUES ($1, $2, 'started', gen_random_uuid()::text)", [person.id, key]);
  }
  for (const path of [`/me/suggestions/${suggestion}`, `/me/tasks/${task}`]) {
    assert.equal((await db.call(other, "DELETE", path)).status, 404);
    assert.equal((await db.call(user, "DELETE", path)).status, 200);
    assert.equal((await db.call(user, "DELETE", path)).status, 404);
  }
  for (const table of ["bot_suggestions", "bot_tasks", "bot_task_events"]) {
    assert.equal((await pg.query(`SELECT 1 FROM ${table} WHERE user_id = $1`, [user.id])).rows.length, 0, table);
  }
  const outcomes = async (id: string) => (await pg.query("SELECT item_key FROM suggestion_outcomes WHERE user_id = $1", [id])).rows.map((row) => row.item_key);
  assert.deepEqual(await outcomes(user.id), ["suggestion:y"]);
  assert.deepEqual(await outcomes(other.id), ["suggestion:x"]);
  const hidden = await pg.query("SELECT action FROM check_feedback WHERE user_id = $1 AND item_key = 'suggestion:x' AND expires_at > now() + interval '29 days'", [user.id]);
  assert.deepEqual(hidden.rows.map((row) => row.action), ["hide"]);
});

test("a suggestion tied to a time leaves the list when the time is over", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const pg = db.pg;
  const user = await db.person("PRO");
  const other = await db.person("FREE");
  // 00:30 on 25 December in Seoul, still the 24th in UTC.
  const now = new Date("2026-12-24T15:30:00.000Z");
  const before = "2026-12-24T14:00:00.000Z";
  const after = "2026-12-24T17:00:00.000Z";

  const job = crypto.randomUUID();
  const application = crypto.randomUUID();
  await pg.query(
    "INSERT INTO jobs (id, user_id, company, title, source_kind, source_text) VALUES ($1, $2, 'Acme', 'Backend', 'TEXT', 's')",
    [job, user.id]);
  // REJECTED: no unchecked checklist items beside the suggestions.
  await pg.query(
    "INSERT INTO applications (id, user_id, job_id, company, title, stage) VALUES ($1, $2, $3, 'Acme', 'Backend', 'REJECTED')",
    [application, user.id, job]);
  const event = async (owner: string, startsAt: string, endsAt: string, id: string = crypto.randomUUID()): Promise<string> => {
    await pg.query(
      "INSERT INTO calendar_events (id, user_id, type, title, starts_at, ends_at) VALUES ($1, $2, 'INTERVIEW', 'e', $3, $4)",
      [id, owner, startsAt, endsAt]);
    return id;
  };
  const interview = async (scheduledAt: string): Promise<string> => {
    const id = crypto.randomUUID();
    await pg.query(
      "INSERT INTO interviews (id, user_id, application_id, title, scheduled_at) VALUES ($1, $2, $3, 'i', $4)",
      [id, user.id, application, scheduledAt]);
    return id;
  };
  const closed = await db.posting("Closed Co");
  await pg.query("UPDATE job_postings SET closed_at = $2 WHERE id = $1", [closed, before]);
  const open = await db.posting("Open Co");

  const open_: Array<string> = [];
  const over: Array<string> = [];
  const add = async (list: Array<string>, key: string, kind: string | null = null, sourceId: string | null = null) => {
    const result = await pg.query(
      "INSERT INTO bot_suggestions (user_id, item_key, title, source_kind, source_id) VALUES ($1, $2, 't', $3, $4) RETURNING id",
      [user.id, `suggestion:${key}`, kind, sourceId]);
    list.push(String(result.rows[0]?.id));
  };
  // a. the day in the key
  await add(over, "day:2026-12-24");
  await add(open_, "day:2026-12-25");
  await add(open_, "made-up:2026-13-99");
  // b. calendar event
  await add(over, "b-ended", "calendar_event", await event(user.id, before, before));
  await add(over, "b-deleted", "calendar_event", crypto.randomUUID());
  await add(over, "b-no-uuid", "calendar_event", "not-a-uuid");
  await add(over, "b-others", "calendar_event", await event(other.id, after, after));
  await add(open_, "b-running", "calendar_event", await event(user.id, before, after));
  // c. interview, by interview id or event id
  await add(over, "c-interview", "interview", await interview(before));
  await add(over, "c-event", "interview", await event(user.id, before, before));
  await add(open_, "c-later", "interview", await interview(after));
  await add(open_, "c-unknown", "interview", "not-a-uuid");
  await add(open_, "c-others", "interview", await event(other.id, before, before));
  // d. posting
  await add(over, "d-closed", "posting", closed);
  await add(open_, "d-open", "posting", open);
  await add(open_, "d-no-uuid", "posting", "not-a-uuid");

  const read = async (tab: string, at: Date) => {
    const res = await db!.call(user, "GET", `/me/agenda?tab=${tab}&limit=100`, undefined, { now: () => at });
    assert.equal(res.status, 200);
    const payload = res.body.data;
    assert.ok(isJsonObject(payload));
    return {
      count: countsOf(payload).needsMe,
      ids: itemsOf(sectionOf(payload, "needs_me")).map((item) => String(item.id)),
    };
  };
  const list = await read("needs_me", now);
  assert.deepEqual([...list.ids].sort(), [...open_].sort());
  assert.equal(list.count, open_.length);
  const first = await read("all", now);
  assert.equal(first.count, open_.length);
  assert.deepEqual(first.ids, list.ids.slice(0, 5));

  // Before the events end and on the earlier day, the same rows are on the list.
  const earlier = await read("needs_me", new Date("2026-12-24T13:00:00.000Z"));
  const [dayOver, ended, , , , interviewOver, eventOver] = over;
  for (const id of [dayOver, ended, interviewOver, eventOver]) {
    assert.ok(earlier.ids.includes(String(id)));
  }
  assert.equal(earlier.count, earlier.ids.length);
  const rows = await pg.query("SELECT status FROM bot_suggestions WHERE user_id = $1", [user.id]);
  assert.equal(rows.rows.filter((row) => row.status === "active").length, over.length + open_.length);
});
