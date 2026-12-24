// Terms 1.4 and the switches they describe, on a migrated Postgres (BILLING_PG_URL), for three accounts:
// one that agreed to 1.3 seen before and after the effective day, and one that agreed to 1.4.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { handle as codeApi } from "../../code-api/src/handler.ts";
import { postgresStore } from "../../code-api/src/postgres.ts";
import { agreedTerms } from "../../code-api/src/terms.ts";
import { SECRET as CODE_SECRET, signedRequest } from "../../code-api/test/sign.ts";
import { dispatch } from "../src/handler.ts";
import type { CoreEnv } from "../src/handler.ts";
import { HttpError, uuid5Url } from "../src/http.ts";
import { userForActAs } from "../src/internal-auth.ts";
import { asJsonObject } from "../src/json.ts";
import type { Query, Row } from "../src/db.ts";
import { runEventTriggers } from "../src/routes/event-wakeups.ts";
import { runTaskReminders } from "../src/routes/notification-jobs.ts";
import { runProposedFollowups, runRoutines } from "../src/routes/routines.ts";
import type { Ctx } from "../src/types.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };
const SECRET = "internal-test-secret";
// Published 2027-03-01, so 1.4 takes effect 2027-03-31 00:00 KST.
const BEFORE = new Date("2027-03-10T12:00:00+09:00");
const AFTER = new Date("2027-04-10T12:00:00+09:00");
const ENV: CoreEnv = {
  APP_ENV: "production", TERMS_1_4_PUBLISHED_ON: "2027-03-01", INTERNAL_API_SECRET: SECRET,
  NOTION_ENABLED: "true", NOTION_CLIENT_ID: "notion-client", NOTION_CLIENT_SECRET: "notion-secret",
  TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  GITHUB_READ_ENABLED: "true", BOT_CHECKS_ENABLED: "true", CODE_ENABLED: "true", OWN_CODE_KEYS_ENABLED: "true",
};

type Account = { name: string; terms: string; now: Date; on: boolean };
const ACCOUNTS: ReadonlyArray<Account> = [
  { name: "old account before the effective day", terms: "1.3", now: BEFORE, on: false },
  { name: "old account after the effective day", terms: "1.3", now: AFTER, on: true },
  { name: "new account during the notice", terms: "1.4", now: BEFORE, on: true },
];

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const person = async (terms: string): Promise<Person> => {
  const user = await db!.person("PRO");
  await db!.pg.query("UPDATE user_consents SET terms_version = $2 WHERE user_id = $1", [user.id, terms]);
  return user;
};

/** The context a signed call of this user gets: the user row is read by the real statement. */
const ctxOf = async (user: Person, now: Date, method = "GET", path = "/", body?: unknown, query: Query = db!.pg.query): Promise<Ctx> => {
  const url = new URL("https://core.example/api/v1" + path);
  return {
    request: new Request(url, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }),
    env: ENV, deps: { query, transaction: db!.pg.transaction, now: () => now }, rid: "r", url, now,
    user: await userForActAs(db!.pg.query, { userId: user.id, companyId: null }),
  };
};

const ask = async (user: Person, now: Date, method: string, path: string, body?: unknown): Promise<{ status: number; code?: string; data?: Row }> => {
  const ctx = await ctxOf(user, now, method, path, body);
  try {
    const res = await dispatch(ctx, ctx.url.pathname);
    const json: { data?: Row; error?: { code: string } } = res.status === 204 ? {} : await res.json();
    return { status: res.status, code: json.error?.code, data: json.data };
  } catch (error) {
    if (!(error instanceof HttpError)) {throw error;}
    return { status: error.status, code: error.code };
  }
};

const bot = async (userId: string): Promise<{ botId: string; conversationId: string }> => {
  const botId = await uuid5Url(`push:bot:${userId}`);
  const conversationId = crypto.randomUUID();
  await db!.pg.query("INSERT INTO bots (id, user_id, kind, display_name) VALUES ($1, $2, 'push', 'Push Bot')", [botId, userId]);
  await db!.pg.query("INSERT INTO conversations (id, user_id, title, bot_id) VALUES ($1, $2, 'Push Bot', $3)", [conversationId, userId, botId]);
  return { botId, conversationId };
};

for (const account of ACCOUNTS) {
  test(`switched features: ${account.name}`, SKIP, async () => {
    const user = await person(account.terms);
    const { botId, conversationId } = await bot(user.id);
    const off = async (method: string, path: string, code: string, body?: unknown) => {
      const res = await ask(user, account.now, method, path, body);
      assert.equal(res.code === code, !account.on, `${method} ${path} answered ${res.status} ${res.code}`);
    };
    const status = await ask(user, account.now, "GET", "/integrations/notion");
    assert.equal(status.data?.enabled, account.on);
    await off("GET", "/integrations/notion/pages", "FEATURE_DISABLED");
    await off("GET", "/integrations/github/contents?repo=acme/repo&path=a.md", "FEATURE_DISABLED");
    await off("POST", `/bots/${botId}/routines`, "FEATURE_DISABLED", {});
    const approvalId = crypto.randomUUID();
    await db!.pg.query(
      `INSERT INTO approvals (id, user_id, kind, target_id, payload_hash, status, conversation_id, title, options, tool_args)
       VALUES ($1, $2, 'TOOL_ACTION', $1, 'h', 'PENDING', $3, 'Code', '[{"id":"start_code","label":"Code"}]'::jsonb, '{}'::jsonb)`,
      [approvalId, user.id, conversationId]);
    await off("POST", `/conversations/${conversationId}/approvals/${approvalId}`, "CODE_UNAVAILABLE", { optionId: "start_code" });
    const keys = await ask(user, account.now, "GET", "/me/code-keys");
    assert.deepEqual([keys.data?.available, keys.data?.reason], account.on ? [true, null] : [false, "TERMS_UPDATE_REQUIRED"]);
  });
}

const codeQuery = async (text: string, params: Array<unknown> = []) => (await db!.pg.query(text, params)).rows.map(asJsonObject);

test("code-api opens a session only for a user the terms apply to", SKIP, async () => {
  for (const account of ACCOUNTS) {
    const user = await person(account.terms);
    const at = new Date();
    // The signature is checked against the real clock, so the publish day is what moves.
    const env = {
      APP_ENV: "production", CODE_ENABLED: "true", CODE_HMAC_SECRET: CODE_SECRET,
      TERMS_1_4_PUBLISHED_ON: account.now === AFTER ? "2026-01-01" : "2099-01-01",
    };
    const res = await codeApi(
      await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "t" }), { userId: user.id, key: crypto.randomUUID(), at }),
      env, {
        store: postgresStore({ query: codeQuery, transaction: () => Promise.resolve([]) }),
        host: { fetch: async () => new Response("{}") },
        now: () => at, nowMs: () => at.getTime(), termsOf: (id) => agreedTerms(codeQuery, id),
        transferOf: async () => ({ agreed: true, needs: null }), keyStateOf: async () => null,
      });
    assert.equal(res.status, account.on ? 201 : 403, account.name);
  }
});

test("a disconnect works for a user the terms do not apply to", SKIP, async () => {
  const user = await person("1.3");
  assert.equal((await ask(user, BEFORE, "DELETE", "/integrations/notion")).status, 204);
});

test("an act-as call of a user with 1.3 is refused, of a user with 1.4 is not", SKIP, async () => {
  const path = "/integrations/github/contents?repo=acme/repo&path=a.md";
  const actAs = (user: Person) => db!.call(user, "GET", path, undefined, { now: () => BEFORE },
    { env: ENV, headers: { "x-push-internal-secret": SECRET, "x-push-act-as": user.id } });
  assert.equal((await actAs(await person("1.3"))).error?.code, "FEATURE_DISABLED");
  assert.equal((await actAs(await person("1.4"))).error?.code, "GITHUB_NOT_CONNECTED");
});

test("the jobs leave out the rows of an account the terms do not apply to", SKIP, async () => {
  for (const now of [BEFORE, AFTER]) {
    const people = await Promise.all(["1.3", "1.4"].map(person));
    const rows = await Promise.all(people.map(async (user) => {
      const { botId } = await bot(user.id);
      await db!.pg.query(
        "INSERT INTO bot_tasks (user_id, bot_id, title, status, waiting_since) VALUES ($1, $2, '확인', 'waiting', '2026-01-01')",
        [user.id, botId]);
      await db!.pg.query(
        "INSERT INTO bot_routines (user_id, bot_id, kind, interval_minutes, created_at) VALUES ($1, $2, 'look_around', 720, '2026-01-01')",
        [user.id, botId]);
      await db!.pg.query("INSERT INTO bot_event_triggers (bot_id, service, event_type) VALUES ($1, 'INTERNAL', 'DEADLINE_NEAR')", [botId]);
      const followup = await db!.pg.query(
        `INSERT INTO bot_wakeups (user_id, bot_id, dedupe_key, slot_key, scheduled_for, status, model_called, source, payload)
         VALUES ($1, $2, $3, $3, '2000-01-01', 'QUEUED', false, 'proposed', '{}'::jsonb) RETURNING id`,
        [user.id, botId, `proposed:${crypto.randomUUID()}`]);
      return { user, botId, followup: String(followup.rows[0]?.id) };
    }));
    // The jobs go over every user of the shared database. This run is handed its own rows only, and its database time
    // is 2000, when no other test's follow-up is due yet.
    const mine = new Set(rows.flatMap(({ user, botId }) => [user.id, botId]));
    const query: Query = async (sql, params) => {
      if (/^\s*SELECT (now|clock_timestamp)\(\)/i.test(sql)) {return { rows: [{ now: "2000-06-01T00:00:00Z" }], rowCount: 1 };}
      const res = await db!.pg.query(sql, params);
      if (!/FROM bot_routines r|FROM bot_event_triggers t|FROM bot_tasks\s+WHERE status = 'waiting'|FROM bots b\s+WHERE/.test(sql)) {return res;}
      const kept = res.rows.filter((row) => mine.has(String(row.user_id ?? row.id)));
      return { rows: kept, rowCount: kept.length };
    };
    const ctx = await ctxOf(rows[0].user, now, "POST", "/internal/notifications/run", {}, query);
    await runTaskReminders(ctx);
    await runRoutines(ctx);
    await runProposedFollowups(ctx);
    await runEventTriggers(ctx);
    for (const [index, { user, followup }] of rows.entries()) {
      const on = index === 1 || now === AFTER;
      const count = async (sql: string) => Number((await db!.pg.query(sql, [user.id])).rows[0]?.n);
      const label = `${index === 0 ? "old" : "new"} account at ${now.toISOString()}`;
      assert.equal(await count("SELECT count(*) AS n FROM notifications WHERE user_id = $1"), on ? 1 : 0, label);
      assert.equal(await count("SELECT count(*) AS n FROM bot_wakeups WHERE user_id = $1 AND source = 'routine'"), on ? 1 : 0, label);
      assert.equal(await count(
        "SELECT count(*) AS n FROM bot_event_triggers t JOIN bots b ON b.id = t.bot_id WHERE b.user_id = $1 AND t.last_checked_at IS NOT NULL"), on ? 1 : 0, label);
      const state = await db!.pg.query("SELECT status FROM bot_wakeups WHERE id = $1", [followup]);
      assert.equal(state.rows[0]?.status !== "QUEUED", on, label);
    }
  }
});
