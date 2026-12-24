import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { dispatchSuggestionOutcomes } from "../src/routes/check-feedback.ts";
import type { Ctx } from "../src/types.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";
import { ctxFor, readJson } from "../test-support/recorder.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const ctxAs = (userId: string, request: Request, url = new URL(request.url)): Ctx => {
  const base = ctxFor(
    { query: db!.pg.query, transaction: db!.pg.transaction },
    { APP_ENV: "production" },
    new Date(),
  );
  return { ...base, request, url, user: { ...base.user, id: userId } };
};

const post = async (userId: string, itemKey: string, outcome: string, key: string): Promise<Response> => {
  const request = new Request("https://core.example/api/v1/me/suggestion-outcomes", {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify({ itemKey, outcome }),
  });
  const res = await dispatchSuggestionOutcomes(ctxAs(userId, request), "/api/v1/me/suggestion-outcomes");
  assert.ok(res);
  return res;
};

const summary = async (userId: string, from: Date, to: Date) => {
  const url = new URL("https://core.example/api/v1/me/suggestion-outcomes/summary");
  url.searchParams.set("from", from.toISOString());
  url.searchParams.set("to", to.toISOString());
  const res = await dispatchSuggestionOutcomes(
    ctxAs(userId, new Request(url), url),
    "/api/v1/me/suggestion-outcomes/summary",
  );
  assert.ok(res);
  assert.equal(res.status, 200);
  return readJson<{
    data: {
      totals: { accepted: number; started: number; dismissed: number };
      items: Array<{ itemKey: string; accepted: number; started: number; dismissed: number }>;
    };
  }>(res);
};

const windowAroundNow = (): [Date, Date] => [new Date(Date.now() - 60_000), new Date(Date.now() + 60_000)];

test("the same idempotency key records one row: 201 then 200", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const key = crypto.randomUUID();
  const first = await post(user.id, "suggestion:remote-work", "accepted", key);
  assert.equal(first.status, 201);
  assert.deepEqual(await readJson(first), { data: { itemKey: "suggestion:remote-work", outcome: "accepted" } });

  const second = await post(user.id, "suggestion:remote-work", "dismissed", key);
  assert.equal(second.status, 200);
  assert.deepEqual(await readJson(second), { data: { itemKey: "suggestion:remote-work", outcome: "accepted" } });

  const rows = await db.pg.query(
    "SELECT item_key, outcome FROM suggestion_outcomes WHERE user_id = $1",
    [user.id],
  );
  assert.deepEqual(rows.rows, [{ item_key: "suggestion:remote-work", outcome: "accepted" }]);
});

test("the summary counts accepted, started and dismissed per item and in totals", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  await post(user.id, "suggestion:a", "accepted", crypto.randomUUID());
  await post(user.id, "suggestion:a", "started", crypto.randomUUID());
  await post(user.id, "suggestion:b", "dismissed", crypto.randomUUID());

  const [from, to] = windowAroundNow();
  const body = await summary(user.id, from, to);
  assert.deepEqual(body.data.totals, { accepted: 1, started: 1, dismissed: 1 });
  assert.deepEqual(body.data.items, [
    { itemKey: "suggestion:a", accepted: 1, started: 1, dismissed: 0 },
    { itemKey: "suggestion:b", accepted: 0, started: 0, dismissed: 1 },
  ]);
});

test("another user's outcomes are not counted", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const mine = await db.person("PRO");
  const other = await db.person("PRO");
  await post(mine.id, "suggestion:a", "accepted", crypto.randomUUID());
  await post(other.id, "suggestion:a", "dismissed", crypto.randomUUID());
  await post(other.id, "suggestion:b", "started", crypto.randomUUID());

  const [from, to] = windowAroundNow();
  const body = await summary(mine.id, from, to);
  assert.deepEqual(body.data.totals, { accepted: 1, started: 0, dismissed: 0 });
  assert.deepEqual(body.data.items, [
    { itemKey: "suggestion:a", accepted: 1, started: 0, dismissed: 0 },
  ]);
});

test("deleting the user deletes their outcomes", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  await post(user.id, "suggestion:a", "accepted", crypto.randomUUID());
  await db.pg.query("DELETE FROM users WHERE id = $1", [user.id]);
  const rows = await db.pg.query("SELECT 1 FROM suggestion_outcomes WHERE user_id = $1", [user.id]);
  assert.equal(rows.rows.length, 0);
});