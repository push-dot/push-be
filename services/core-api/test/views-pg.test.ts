// One reader counts once a day, on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";
import { parseJson } from "../test-support/recorder.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";
const GUEST = "00000000-0000-0000-0000-000000000000";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

type Body = { data: { id: string; viewCount: number } };
// 23:00 and, an hour later, 00:00 of the next day in Korea; both the same UTC day.
const TODAY = new Date("2030-05-10T14:00:00Z");
const TOMORROW = new Date("2030-05-10T15:00:00Z");
const read = async (user: Person, path: string, at: Date = TODAY) => {
  const res = await db!.call(user, "GET", path, undefined, { now: () => at });
  return { status: res.status, ...parseJson<Body>(JSON.stringify(res.body ?? {})) };
};
const views = async (table: "posts" | "job_postings", id: string): Promise<number> =>
  Number((await db!.pg.query(`SELECT view_count FROM ${table} WHERE id = $1::uuid`, [id])).rows[0]?.view_count);

test("a post counts one reader once a Korean day, its author and a guest never", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const [author, reader, other] = [await db.person("FREE"), await db.person("FREE"), await db.person("FREE")];
  const made = await db.call(author, "POST", "/posts", { category: "dev", title: "t", body: "b" });
  const id = String(made.data.id);
  const path = `/posts/${id}`;
  for (let n = 0; n < 10; n += 1) {await read(reader, path);}
  assert.equal(await views("posts", id), 1);
  await Promise.all([read(other, path), read(other, path)]);
  assert.equal(await views("posts", id), 2);
  await read(author, path);
  await read({ id: GUEST, plan: "FREE" }, path);
  assert.equal(await views("posts", id), 2);
  assert.equal((await read(reader, path, TOMORROW)).data.viewCount, 2, "the answer is the count before this read");
  assert.equal(await views("posts", id), 3);
  await db.pg.query("UPDATE posts SET hidden_at = now() WHERE id = $1::uuid", [id]);
  assert.equal((await read(await db.person("FREE"), path)).status, 404);
  assert.equal(await views("posts", id), 3);
});

test("without the post_views table a post is still read", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const [author, reader] = [await db.person("FREE"), await db.person("FREE")];
  const id = String((await db.call(author, "POST", "/posts", { category: "dev", title: "t", body: "b" })).data.id);
  await db.pg.query("ALTER TABLE post_views RENAME TO post_views_away");
  try {
    assert.equal((await read(reader, `/posts/${id}`)).status, 200);
  } finally {
    await db.pg.query("ALTER TABLE post_views_away RENAME TO post_views");
  }
});

test("a posting counts a reader once a Korean day and nobody of its company", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const reader = await db.person("FREE");
  const id = await db.posting("조회");
  const colleague = await db.employer("조회동료", `${crypto.randomUUID()}@views.test`);
  await db.pg.query("UPDATE company_members SET company_id = (SELECT company_id FROM job_postings WHERE id = $2::uuid) WHERE user_id = $1::uuid", [colleague.id, id]);
  const writer = await db.person("FREE");
  await db.pg.query("UPDATE job_postings SET created_by = $2::uuid WHERE id = $1::uuid", [id, writer.id]);
  const path = `/postings/${id}`;
  await read(reader, path);
  await read(reader, path);
  await read(colleague, path);
  await read(writer, path);
  assert.equal(await views("job_postings", id), 1);
  await read(reader, path, TOMORROW);
  assert.equal(await views("job_postings", id), 2);
});
