// A person is found only by words their profile has. Real Postgres (BILLING_PG_URL), separate connections.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import type { Query } from "../src/db.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv } from "../src/handler.ts";
import type { JsonObject } from "../src/json.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { livePg } from "./parity/pg.ts";
import type { LivePg } from "./parity/pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const NOW = new Date("2026-11-10T00:00:00.000Z");
const env: CoreEnv = { APP_ENV: "production" };
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };

let pg: LivePg | undefined;
before(async () => { if (URL_) {pg = await livePg(URL_);} });
after(async () => { await pg?.close(); });

const dbFor = (id: string): Query => async (sql, params = []) => {
  if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
  if (sql.includes("idempotency_keys")) {return sql.includes("INSERT") ? { rows: [{ id: crypto.randomUUID() }], rowCount: 1 } : { rows: [], rowCount: 0 };}
  if (sql.includes("access_tokens")) {
    return { rows: [{
      id, display_name: "p", locale: "ko", plan: "FREE", subscription_status: "NONE", stripe_customer_id: null,
      period_ends_at: null, created_at: "2026-11-01T00:00:00Z", token_expires_at: "2099-01-01T00:00:00Z",
      is_employer: false, email: `${id}@person.test`, company_id: null, company_role: null,
    }], rowCount: 1 };
  }
  return pg!.query(sql, params);
};

const send = async (user: string, method: string, path: string, body?: JsonObject): Promise<{ status: number; data: unknown }> => {
  resetLimits();
  const headers = new Headers({ authorization: "Bearer search-test" });
  if (method === "POST") {headers.set("idempotency-key", crypto.randomUUID());}
  if (body !== undefined) {headers.set("content-type", "application/json");}
  const res = await handle(new Request("https://core.example" + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  }), env, { query: dbFor(user), transaction: pg!.transaction, now: () => NOW });
  const parsed: { data?: unknown } = await res.json();
  return { status: res.status, data: parsed.data };
};

/** A unique word, so a search finds only this test's person. */
const word = (): string => "w" + crypto.randomUUID().replaceAll("-", "").slice(0, 12);

const isProfile = (value: unknown, user: string): boolean =>
  typeof value === "object" && value !== null && "userId" in value && value.userId === user;

/** Searched by another person: the list leaves out the one who searches. */
const found = async (user: string, q: string): Promise<boolean> => {
  const { data } = await send(await person(), "GET", `/api/v1/profiles?q=${q}`);
  return Array.isArray(data) && data.some((item) => isProfile(item, user));
};

const person = async (): Promise<string> => {
  const id = crypto.randomUUID();
  await pg!.query("INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1::uuid, 'test', $1::uuid::text, 'p')", [id]);
  await send(id, "GET", "/api/v1/me/profile");
  return id;
};

const hubDocument = async (user: string, title: string, lines: Array<[string, string]>): Promise<string> => {
  const id = crypto.randomUUID();
  const version = crypto.randomUUID();
  const content = { type: "doc", content: lines.map(([type, text]) => ({ type, content: [{ type: "text", text }] })) };
  await pg!.query("INSERT INTO documents (id, user_id, title, kind, template) VALUES ($1, $2, $3, 'HUB_PROFILE', 'SIMPLE')", [id, user, title]);
  await pg!.query("INSERT INTO document_versions (id, document_id, user_id, number, content) VALUES ($1, $2, $3, 1, $4)",
    [version, id, user, JSON.stringify(content)]);
  await pg!.query("UPDATE documents SET latest_version_id = $2 WHERE id = $1", [id, version]);
  return id;
};

const copy = (user: string, document: string, sections: Array<string>): Promise<{ status: number }> =>
  send(user, "POST", `/api/v1/documents/${document}/base-profile`, { sections });

test("a headline that is not copied is not searchable", skip, async () => {
  const user = await person();
  const [mine, title, skill] = [word(), word(), word()];
  await send(user, "PATCH", "/api/v1/me/profile", { headline: mine });
  const document = await hubDocument(user, title, [["heading", "skills"], ["paragraph", skill]]);
  assert.equal((await copy(user, document, ["skills"])).status, 200);
  assert.deepEqual([await found(user, mine), await found(user, skill), await found(user, title)], [true, true, false]);
});

test("a copy at the same moment as a save of the skills searches the saved skills", skip, async () => {
  const user = await person();
  const [old, fresh, title] = [word(), word(), word()];
  await send(user, "PATCH", "/api/v1/me/profile", { skills: [old] });
  const document = await hubDocument(user, title, [["paragraph", "intro"]]);
  const requests: Array<Promise<{ status: number }>> = [];
  const locked = async (): Promise<number> => Number((await pg!.query(
    "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rows[0].n);
  // The row is held until both wait for it, the save first.
  await pg!.transaction!(async (q) => {
    await q("SELECT 1 FROM profiles WHERE user_id = $1 FOR UPDATE", [user]);
    for (const request of [() => send(user, "PATCH", "/api/v1/me/profile", { skills: [fresh] }), () => copy(user, document, ["headline"])]) {
      requests.push(request());
      for (let tries = 0; await locked() < requests.length; tries += 1) {
        assert.ok(tries < 200, "a request never waited for a lock");
        await new Promise((resolve) => { setTimeout(resolve, 25); });
      }
    }
  });
  assert.deepEqual((await Promise.all(requests)).map((answer) => answer.status), [200, 200]);
  assert.deepEqual([await found(user, fresh), await found(user, title), await found(user, old)], [true, true, false]);
});
