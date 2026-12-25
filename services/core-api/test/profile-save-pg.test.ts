// Two saves of one profile at the same time lose nothing. Real Postgres (BILLING_PG_URL), separate connections.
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

type Profile = { displayName: string; headline: string; intro: string; skills: Array<string>; contact: string | null; updatedAt: string; changeId?: string };
type Answer = { status: number; data: Profile; error?: { code: string; details: { field?: string } | null } };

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

const send = async (user: string, method: string, path: string, body?: unknown, key?: string): Promise<Answer> => {
  resetLimits();
  const headers = new Headers({ authorization: "Bearer save-test" });
  if (key) {headers.set("idempotency-key", key);}
  if (body !== undefined) {headers.set("content-type", "application/json");}
  const res = await handle(new Request("https://core.example" + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  }), env, { query: dbFor(user), transaction: pg!.transaction, now: () => NOW });
  const parsed: Omit<Answer, "status"> = await res.json();
  return { ...parsed, status: res.status };
};

const read = async (user: string): Promise<Profile> => (await send(user, "GET", "/api/v1/me/profile")).data;
const patch = (user: string, body: JsonObject, key?: string): Promise<Answer> => send(user, "PATCH", "/api/v1/me/profile", body, key);

const person = async (): Promise<string> => {
  const id = crypto.randomUUID();
  await pg!.query("INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1::uuid, 'test', $1::uuid::text, 'before')", [id]);
  await read(id);
  return id;
};

/** Holds the profile row until every request waits for a lock. They queue in the order given. */
const together = async (user: string, requests: Array<() => Promise<Answer>>): Promise<Array<Answer>> => {
  const waiting: Array<Promise<Answer>> = [];
  const locked = async (): Promise<number> => Number((await pg!.query(
    "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rows[0].n);
  await pg!.transaction!(async (q) => {
    await q("SELECT 1 FROM profiles WHERE user_id = $1 FOR UPDATE", [user]);
    for (const request of requests) {
      waiting.push(request());
      for (let tries = 0; await locked() < waiting.length; tries += 1) {
        assert.ok(tries < 200, "a request never waited for a lock");
        await new Promise((resolve) => { setTimeout(resolve, 25); });
      }
    }
  });
  return Promise.all(waiting);
};

test("two saves of different fields at the same moment are both kept", skip, async () => {
  const user = await person();
  const answers = await together(user, [
    () => patch(user, { displayName: "after", headline: "one" }),
    () => patch(user, { intro: "two", skills: ["Go"] }),
  ]);
  assert.deepEqual(answers.map((a) => a.status), [200, 200]);
  const now = await read(user);
  assert.deepEqual([now.displayName, now.headline, now.intro, now.skills], ["after", "one", "two", ["Go"]]);
});

test("a save of nothing new keeps updatedAt; one new value among the same ones is written", skip, async () => {
  const user = await person();
  const body = {
    displayName: "after", skills: ["Go"], contact: "010",
    careers: [{ company: "A", role: "dev", startedOn: "2025-01-01", endedOn: null, description: "" }],
  };
  assert.equal((await patch(user, body)).status, 200);
  const was = await read(user);
  const nothingNew: Array<JsonObject> = [{}, { somethingNew: 1 }, body];
  for (const same of nothingNew) {
    const answer = await patch(user, same, crypto.randomUUID());
    assert.equal(answer.status, 200, JSON.stringify(same));
    assert.equal(answer.data.changeId, undefined);
    assert.deepEqual(await read(user), was, JSON.stringify(same));
  }
  assert.equal((await patch(user, { ...body, headline: "new" })).status, 200);
  const now = await read(user);
  assert.equal(now.headline, "new");
  assert.notEqual(now.updatedAt, was.updatedAt);
});

test("a stale expectedUpdatedAt is refused and nothing is written", skip, async () => {
  const user = await person();
  const stale = (await read(user)).updatedAt;
  assert.equal((await patch(user, { contact: "010" })).status, 200, "contact alone is a change");
  const was = await read(user);
  const refused = await patch(user, { displayName: "x", headline: "x", contact: "x", expectedUpdatedAt: stale }, crypto.randomUUID());
  assert.equal(refused.status, 409);
  assert.equal(refused.error?.code, "PROFILE_CHANGED");
  assert.deepEqual(await read(user), was);
  const kept = await pg!.query("SELECT count(*)::int AS n FROM profile_changes WHERE user_id = $1", [user]);
  assert.equal(Number(kept.rows[0].n), 0);
});

test("of two saves with the same expectedUpdatedAt at the same moment, one wins", skip, async () => {
  const user = await person();
  const expectedUpdatedAt = (await read(user)).updatedAt;
  const answers = await together(user, [
    () => patch(user, { skills: ["Go"], expectedUpdatedAt }),
    () => patch(user, { skills: ["Rust"], expectedUpdatedAt }),
  ]);
  assert.deepEqual(answers.map((a) => a.status).sort((x, y) => x - y), [200, 409]);
  assert.deepEqual((await read(user)).skills, answers.find((a) => a.status === 200)?.data.skills);
});

test("without the field, and with null, a save works as before", skip, async () => {
  const user = await person();
  await patch(user, { headline: "a" });
  assert.equal((await patch(user, { headline: "b" })).status, 200);
  assert.equal((await patch(user, { headline: "c", expectedUpdatedAt: null })).status, 200);
  assert.equal((await read(user)).headline, "c");
});

test("the updatedAt a save answers is accepted by the next one, to the microsecond", skip, async () => {
  const user = await person();
  await pg!.query("UPDATE profiles SET updated_at = '2026-11-20 00:00:00.123456+00' WHERE user_id = $1", [user]);
  const seen = (await read(user)).updatedAt;
  assert.equal(seen, "2026-11-20T00:00:00.123456Z");
  const first = await patch(user, { headline: "a", expectedUpdatedAt: seen });
  assert.equal(first.status, 200);
  // The row is newer than the clock of the request, so it moves by one millisecond.
  assert.equal(first.data.updatedAt, "2026-11-20T00:00:00.124456Z");
  const second = await patch(user, { headline: "b", expectedUpdatedAt: first.data.updatedAt });
  assert.equal(second.status, 200);
  assert.notEqual(second.data.updatedAt, first.data.updatedAt);
});

test("an expectedUpdatedAt that is not in the updatedAt format is 400", skip, async () => {
  const user = await person();
  for (const bad of ["yesterday", "2026-11-10T00:00:00.123Z", "2026-11-10T09:00:00+09:00", "2026-13-01T00:00:00Z", "", 5]) {
    const answer = await patch(user, { headline: "a", expectedUpdatedAt: bad });
    assert.equal(answer.status, 400, String(bad));
    assert.equal(answer.error?.details?.field, "expectedUpdatedAt", String(bad));
  }
});

test("a change with an Idempotency-Key is kept and can be undone", skip, async () => {
  const user = await person();
  await patch(user, { headline: "mine" });
  const changed = await patch(user, { headline: "the Bot", expectedUpdatedAt: (await read(user)).updatedAt }, crypto.randomUUID());
  assert.ok(changed.data.changeId);
  const undone = await send(user, "POST", `/api/v1/me/profile/changes/${changed.data.changeId}/undo`, undefined, crypto.randomUUID());
  assert.equal(undone.status, 200);
  assert.equal(undone.data.headline, "mine");
  assert.ok(undone.data.updatedAt > changed.data.updatedAt);
});
