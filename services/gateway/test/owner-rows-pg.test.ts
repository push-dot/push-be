// Whose conversation, run and file a signed-in request reaches, and which tokens sign in: several people and companies
// hold rows of the same kind, on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";

import { handle, resetLimits } from "../src/handler.ts";
import type { Deps, FrontEnv } from "../src/handler.ts";
import { queryToleratingCompany } from "../src/middleware/ratelimit-sql.ts";

const URL_ = process.env.BILLING_PG_URL;
const BASE = "https://push-be.example/api/v1";
const hashOf = (token: string): string => createHash("sha256").update(token).digest("hex");

type Person = { id: string; token: string };
type Cells = Record<string, string | number>;
type Sent = { id: string; attachments: Array<{ id: string; fileName?: string; title?: string }> };

const bodyOf = async <T>(res: Response): Promise<T> => {
  const parsed: T = await res.json();
  return parsed;
};

const world = async (url: string) => {
  const { livePg } = await import("../../core-api/test/parity/pg.ts");
  const pg = await livePg(url, 3);
  const insert = (table: string, row: Cells) => {
    const names = Object.keys(row);
    return pg.query(`INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(row));
  };
  const token = async (userId: string, expires: string, used = true): Promise<string> => {
    const [session, value] = [randomUUID(), randomUUID()];
    await insert("refresh_tokens", { id: session, user_id: userId, token_hash: randomUUID(), expires_at: expires });
    await insert("access_tokens", { id: randomUUID(), user_id: userId, refresh_token_id: session, token_hash: hashOf(value), expires_at: expires });
    if (used) {await pg.query("UPDATE access_tokens SET first_used_at = now() WHERE token_hash = $1", [hashOf(value)]);}
    return value;
  };
  const later = new Date(Date.now() + 3_600_000).toISOString();
  const person = async (): Promise<Person> => {
    const id = randomUUID();
    await insert("users", { id, provider: "test", provider_subject: id, display_name: `u-${id}` });
    return { id, token: await token(id, later) };
  };
  const company = async (...members: Array<Person>): Promise<string> => {
    const id = randomUUID();
    await insert("companies", { id, name: "c" });
    for (const member of members) {await insert("company_members", { company_id: id, user_id: member.id, role: "MEMBER" });}
    return id;
  };
  const conversation = async (owner: Person, more: Partial<Cells> = {}): Promise<string> => {
    const id = randomUUID();
    await insert("conversations", { id, user_id: owner.id, title: "t", ...more });
    return id;
  };
  const message = async (author: Person, conversationId: string, attachments: Array<unknown> = []): Promise<string> => {
    const id = randomUUID();
    await insert("messages", { id, user_id: author.id, conversation_id: conversationId, role: "USER", text: "x", attachments: JSON.stringify(attachments) });
    return id;
  };
  const running = async (user: Person, conversationId: string): Promise<string> => {
    const id = randomUUID();
    await insert("ai_jobs", { id, type: "chat", queue: "q:chat", user_id: user.id, status: "RUNNING", max_attempts: 3, payload: "{}", conversation_id: conversationId });
    return id;
  };
  const env: FrontEnv = {
    DATABASE_URL: url,
    CORE: { async fetch() { return Response.json({}); } },
    APP_ENV: "production",
    MANAGED_AI: "1",
    SSE_MAX_POLLS: "1",
  };
  const get = (who: Person, path: string, deps: Deps = { query: async (sql, params) => (await pg.query(sql, params)).rows, sleep: async () => {} }) =>
    handle(new Request(BASE + path, { headers: { authorization: `Bearer ${who.token}` } }), env, deps);
  /** A first request of a token and one that follows it take different statements. */
  const bothWays = async (who: Person, path: string): Promise<Array<Response>> => {
    resetLimits();
    return [await get(who, path), await get(who, path)];
  };
  return { pg, insert, token, person, company, conversation, message, running, env, get, bothWays, later };
};

const SKIP = { skip: URL_ ? false : "BILLING_PG_URL is not set" };

test("a person reads their own conversations, a company only its own, and nobody another's run", SKIP, async () => {
  const w = await world(String(URL_));
  try {
    const [mine, theirs] = [await w.person(), await w.person()];
    const [firm, other] = [await w.company(mine), await w.company(theirs)];
    const own = await w.conversation(mine);
    const atFirm = await w.conversation(mine, { company_id: firm });
    await w.conversation(theirs, { company_id: other });
    const foreign = await w.conversation(theirs);

    const one = async (id: string): Promise<number> => (await w.get(mine, `/conversations/${id}`)).status;
    resetLimits();
    assert.deepEqual([await one(own), await one(foreign), await one(atFirm)], [200, 404, 404]);

    const ids = async (res: Response): Promise<Array<string>> => (await bodyOf<{ data: Array<{ id: string }> }>(res)).data.map((row) => row.id);
    for (const res of await w.bothWays(mine, "/conversations")) {assert.deepEqual(await ids(res), [own]);}
    for (const res of await w.bothWays(mine, "/conversations?audience=EMPLOYER")) {assert.deepEqual(await ids(res), [atFirm]);}
    const written = await w.message(mine, own);
    await w.message(theirs, own);
    for (const res of await w.bothWays(mine, `/conversations/${own}/messages`)) {
      assert.deepEqual((await bodyOf<{ data: Array<Sent> }>(res)).data.map((row) => row.id), [written]);
    }
    await w.running(theirs, own);
    for (const res of await w.bothWays(mine, `/conversations/${own}/messages/stream/active`)) {assert.equal(res.status, 204);}
    // A token seen twice holds a rate lease: from then on the running job is read by a statement of its own.
    assert.equal((await w.get(mine, `/conversations/${own}/messages/stream/active`)).status, 204);

    const bot = randomUUID();
    await w.insert("bots", { id: bot, user_id: mine.id, kind: "company", display_name: "b", company_name: "c", deleted_at: new Date().toISOString() });
    await w.conversation(mine, { bot_id: bot });
    resetLimits();
    assert.equal((await w.get(mine, `/bots/${bot}/stream`)).status, 404);
  } finally {
    await w.pg.close();
  }
});

test("a message names a file of its own conversation only, and an application only once it was sent", SKIP, async () => {
  const w = await world(String(URL_));
  try {
    const [boss, stranger] = [await w.person(), await w.person()];
    const firm = await w.company(boss);
    const other = await w.company(stranger);
    const talk = await w.conversation(boss, { company_id: firm });
    const elsewhere = await w.conversation(stranger, { company_id: other });
    const file = randomUUID();
    await w.insert("conversation_attachments", { id: file, conversation_id: elsewhere, company_id: other, file_name: "their.pdf", mime_type: "application/pdf", size: 1, object_key: file });
    const posting = randomUUID();
    await w.insert("job_postings", { id: posting, company_id: firm, company: "c", title: "t", job_category: "dev", career_min: 0, location: "l", employment_type: "full_time", description: "d" });
    const application = async (sent: boolean): Promise<string> => {
      const person = await w.person();
      const [job, id] = [randomUUID(), randomUUID()];
      await w.insert("jobs", { id: job, user_id: person.id, company: "c", title: "t", source_kind: "posting", source_text: "t", source_posting_id: posting });
      await w.insert("applications", { id, user_id: person.id, job_id: job, company: "c", title: "t" });
      if (sent) {await w.insert("application_events", { id: randomUUID(), user_id: person.id, application_id: id, type: "APPLIED" });}
      else {await w.insert("application_events", { id: randomUUID(), user_id: person.id, application_id: id, type: "CREATED" });}
      return id;
    };
    const [sent, draft] = [await application(true), await application(false)];
    await w.message(boss, talk, [{ id: file, type: "FILE" }, { id: sent, type: "APPLICATION" }, { id: draft, type: "APPLICATION" }]);
    for (const res of await w.bothWays(boss, `/conversations/${talk}/messages`)) {
      const [first] = (await bodyOf<{ data: Array<Sent> }>(res)).data;
      assert.deepEqual(first.attachments.map((item) => [Boolean(item.fileName), Boolean(item.title)]), [[false, false], [false, true], [false, false]]);
    }
  } finally {
    await w.pg.close();
  }
});

test("a company stream ends for a reader who left, while others stay members", SKIP, async () => {
  const w = await world(String(URL_));
  try {
    const [reader, colleague] = [await w.person(), await w.person()];
    const firm = await w.company(reader, colleague);
    const talk = await w.conversation(reader, { company_id: firm });
    await w.running(reader, talk);
    let at = Date.parse("2026-10-18T00:00:00Z");
    let reads = 0;
    const deps: Deps = {
      sleep: async () => {},
      now: () => new Date(at),
      query: async (sql, params) => {
        if (!sql.includes("chat_events")) {return (await w.pg.query(sql, params)).rows;}
        reads += 1;
        at += 2000;
        if (reads === 1) {await w.pg.query("DELETE FROM company_members WHERE user_id = $1", [reader.id]);}
        return [{ id: reads, type: "token", payload: { text: "x" }, created_at: "2026-10-18T00:00:00Z" }];
      },
    };
    w.env.SSE_MAX_POLLS = "8";
    resetLimits();
    // The token's clock is the fake one, which is before its end.
    await (await w.get(reader, `/conversations/${talk}/messages/stream/active`, deps)).text();

    assert.equal(reads, 5);
  } finally {
    await w.pg.close();
  }
});

test("the first use of a token is taken only while it lives", SKIP, async () => {
  const w = await world(String(URL_));
  try {
    const user = await w.person();
    const run: Deps["query"] = async (sql, params) => (await w.pg.query(sql, params)).rows;
    const read = (value: string) => queryToleratingCompany(run, "SELECT true AS unused, 'kept' AS expires_at, $1::text AS asked", [hashOf(value)]);
    const written = async (value: string): Promise<boolean> =>
      (await run("SELECT first_used_at FROM access_tokens WHERE token_hash = $1", [hashOf(value)]))[0].first_used_at !== null;
    const live = await w.token(user.id, w.later, false);
    const ended = await w.token(user.id, new Date(Date.now() - 1000).toISOString(), false);

    assert.equal((await read(live))[0].expires_at, "kept");
    assert.ok(await written(live));
    assert.equal((await read(live))[0].expires_at, "kept");
    assert.equal((await read(ended))[0].expires_at, "1970-01-01T00:00:00.000000Z");
    assert.equal(await written(ended), false);
    assert.deepEqual(await read(randomUUID()), []);
  } finally {
    await w.pg.close();
  }
});

test("after a sign-out the same isolate refuses that token and keeps the other person signed in", SKIP, async () => {
  const w = await world(String(URL_));
  try {
    const [leaving, staying] = [await w.person(), await w.person()];
    w.env.CORE = {
      async fetch() {
        await w.pg.query("DELETE FROM access_tokens WHERE token_hash = $1", [hashOf(leaving.token)]);
        return Response.json({ data: {} });
      },
    };
    resetLimits();
    const status = async (who: Person): Promise<number> => (await w.get(who, "/conversations")).status;
    assert.deepEqual([await status(leaving), await status(leaving), await status(staying)], [200, 200, 200]);
    const out = await handle(new Request(`${BASE}/auth/logout`, { method: "POST", headers: { authorization: `Bearer ${leaving.token}` }, body: "{}" }), w.env,
      { query: async (sql, params) => (await w.pg.query(sql, params)).rows });

    assert.deepEqual([out.status, await status(leaving), await status(staying)], [200, 401, 200]);
  } finally {
    await w.pg.close();
  }
});

test("outside development the development token signs nobody in", async () => {
  resetLimits();
  const env: FrontEnv = { APP_ENV: "production", DEV_AUTH_TOKEN: "[REDACTED-SECRET-2e1b86c9]", DEV_USER_ID: randomUUID() };
  const res = await handle(new Request(`${BASE}/conversations`, { headers: { authorization: "Bearer dev" } }), env, { query: async () => [] });

  assert.equal(res.status, 401);
});

test("the internal Code route answers what the signature check says", async () => {
  const env: FrontEnv = { CODE_HMAC_SECRET: "secret", CODE: { async fetch() { return Response.json({}); } } };
  const headers = {
    "x-push-internal-ts": String(Math.floor(Date.now() / 1000)),
    "x-push-code-audience": "internal",
    "x-push-act-as": randomUUID(),
    "x-push-code-sig": "0".repeat(64),
    "x-push-body-sha256": "0".repeat(64),
    "content-length": "2000000",
  };
  const res = await handle(new Request(`${BASE}/internal/code/sessions`, { method: "POST", headers, body: "{}" }), env, { query: async () => [] });

  assert.equal(res.status, 413);
});
