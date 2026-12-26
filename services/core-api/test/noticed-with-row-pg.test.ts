// An offer, its answer and its messages are written together with their queued notice (BILLING_PG_URL).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import type { Query, Transaction } from "../src/db.ts";
import type { Deps } from "../src/handler.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = URL_ ? false : "set BILLING_PG_URL to a migrated Postgres";
const DISPATCH = "https://dispatch.example";
const QUEUED = { QUEUE_BACKEND: "redis", DISPATCH_ORIGIN: DISPATCH, DISPATCH_SECRET: "[REDACTED-SECRET-05e62861]" };

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const live = (): BotsPg => {
  if (!db) {throw new Error("no database");}
  return db;
};

type Fault = "none" | "message" | "notice" | "commit" | "old schema" | "push";

const THROWS: Partial<Record<Fault, string>> = { message: "INSERT INTO offer_messages", notice: "INSERT INTO ai_jobs", push: "INSERT INTO notifications" };

const faultyQuery = (q: Query, fault: Fault): Query => async (sql, params) => {
  const marker = THROWS[fault];
  if (marker && sql.includes(marker)) {throw new Error(`${fault} failed`);}
  if (fault === "old schema" && sql.includes("responded_at = $3")) {await q("SELECT no_such_column FROM offers LIMIT 0");}
  return q(sql, params);
};

const faultyTransaction = (fault: Fault): Transaction => (work) => {
  const transaction = live().pg.transaction;
  if (!transaction) {throw new Error("no transaction");}
  return transaction(async (q) => {
    const out = await work(faultyQuery(q, fault));
    if (fault === "commit") {throw new Error("commit lost");}
    return out;
  });
};

const send = async (user: Person, path: string, body: unknown, fault: Fault, env: Record<string, string> = QUEUED) => {
  const kicks: Array<string> = [];
  const outside: typeof fetch = async (input) => {
    kicks.push(new URL(input instanceof Request ? input.url : String(input)).pathname);
    return Response.json({});
  };
  const deps: Partial<Deps> = { query: faultyQuery(live().queryAs(user), fault), transaction: faultyTransaction(fault), fetch: outside };
  const res = await live().call(user, "POST", path, body, deps, { env });
  return { status: res.status, kicks };
};

const count = async (sql: string, id: string) => Number((await live().pg.query(sql, [id])).rows[0].n);
const messages = (offerId: string) => count("SELECT count(*)::int AS n FROM offer_messages WHERE offer_id = $1", offerId);
const notices = (userId: string) => count("SELECT count(*)::int AS n FROM ai_jobs WHERE user_id = $1 AND type = 'notify'", userId);
const statusOf = async (offerId: string) => String((await live().pg.query("SELECT status FROM offers WHERE id = $1", [offerId])).rows[0].status);

const offered = async (status: "SENT" | "ACCEPTED") => {
  const sender = await live().employer("제안 회사", `offer-${randomUUID()}@notice.test`);
  const to = await live().person("FREE");
  const id = randomUUID();
  await live().pg.query(
    "INSERT INTO offers (id, sender_id, profile_user_id, message, status, company_id) VALUES ($1, $2, $3, 'join', $4, (SELECT company_id FROM company_members WHERE user_id = $2))",
    [id, sender.id, to.id, status]);
  return { sender, to, id };
};

const reachable = async () => {
  const sender = await live().employer("제안 회사", `create-${randomUUID()}@notice.test`);
  const to = await live().person("FREE");
  await live().pg.query("INSERT INTO profiles (user_id, open_to_offers) VALUES ($1, true)", [to.id]);
  return { sender, to };
};
const offersTo = (userId: string) => count("SELECT count(*)::int AS n FROM offers WHERE profile_user_id = $1", userId);

for (const fault of ["message", "notice", "commit"] as const) {
  test(`${fault} failure: an accepted offer stays open, nothing is written or kicked, and a second try works`, { skip: SKIP }, async () => {
    const { sender, to, id } = await offered("SENT");
    const path = `/me/offers/${id}/accept`;
    const failed = await send(to, path, { reply: "yes" }, fault);
    assert.deepEqual([failed.status, failed.kicks, await statusOf(id), await messages(id), await notices(sender.id)], [500, [], "SENT", 0, 0]);
    const again = await send(to, path, { reply: "yes" }, "none");
    assert.deepEqual([again.status, again.kicks, await statusOf(id), await messages(id), await notices(sender.id)],
      [200, ["/internal/kick"], "ACCEPTED", 1, 1]);
  });
}

for (const fault of ["notice", "commit"] as const) {
  test(`${fault} failure: an offer message leaves neither row`, { skip: SKIP }, async () => {
    const { sender, to, id } = await offered("ACCEPTED");
    const failed = await send(to, `/me/offers/${id}/messages`, { body: "hi" }, fault);
    assert.deepEqual([failed.status, failed.kicks, await messages(id), await notices(sender.id)], [500, [], 0, 0]);
    const again = await send(to, `/me/offers/${id}/messages`, { body: "hi" }, "none");
    assert.deepEqual([again.status, await messages(id), await notices(sender.id)], [201, 1, 1]);
  });

  test(`${fault} failure: a new offer leaves neither row`, { skip: SKIP }, async () => {
    const { sender, to } = await reachable();
    const failed = await send(sender, `/profiles/${to.id}/offer`, { message: "join" }, fault);
    assert.deepEqual([failed.status, failed.kicks, await offersTo(to.id), await notices(to.id)], [500, [], 0, 0]);
    const again = await send(sender, `/profiles/${to.id}/offer`, { message: "join" }, "none");
    assert.deepEqual([again.status, await offersTo(to.id), await notices(to.id)], [201, 1, 1]);
    const twice = await send(sender, `/profiles/${to.id}/offer`, { message: "join" }, "none");
    assert.deepEqual([twice.status, await notices(to.id)], [409, 1]);
  });
}

test("on a database without responded_at the offer is decided by a second transaction", { skip: SKIP }, async () => {
  const { sender, to, id } = await offered("SENT");
  const res = await send(to, `/me/offers/${id}/accept`, { reply: "yes" }, "old schema");
  assert.deepEqual([res.status, await statusOf(id), await messages(id), await notices(sender.id)], [200, "ACCEPTED", 1, 1]);
});

test("without the queue the push follows the commit, so its failure keeps the answer", { skip: SKIP }, async () => {
  const { to, id } = await offered("SENT");
  const res = await send(to, `/me/offers/${id}/accept`, { reply: "yes" }, "push", {});
  assert.deepEqual([res.status, await statusOf(id), await messages(id)], [500, "ACCEPTED", 1]);
});
