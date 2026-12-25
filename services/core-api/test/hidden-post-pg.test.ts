// A post or comment the operator hid, on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { after, before, test } from "node:test";
import { promisify } from "node:util";

import type { Row } from "../src/db.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";
import { MemoryBucket } from "../test-support/memory-bucket.ts";
import { parseJson } from "../test-support/recorder.ts";

const exec = promisify(execFile);
const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

type Item = { id: string; body: string; hidden: boolean; deleted: boolean; commentCount: number; postCount: number };
type Body = { data: Item & Array<Item>; page: { nextCursor: string | null; total: number }; error: { code: string } };
const ask = async (user: Person, method: string, path: string, body?: unknown) => {
  const res = await db!.call(user, method, path, body);
  return { status: res.status, ...parseJson<Body>(JSON.stringify(res.body ?? {})) };
};
const rows = async (sql: string, params: Array<unknown>): Promise<Array<Row>> => (await db!.pg.query(sql, params)).rows;
const person = async (): Promise<Person> => {
  const user = await db!.person("FREE");
  assert.equal((await ask(user, "PATCH", "/me/profile", { displayName: `n${crypto.randomUUID().slice(0, 12)}`, headline: "h" })).status, 200);
  return user;
};
const word = () => `w${crypto.randomUUID().slice(0, 12)}`;
const post = async (user: Person, title: string, imageKeys: Array<string> = []): Promise<string> => {
  const res = await ask(user, "POST", "/posts", { category: "dev", title, body: title, imageKeys });
  assert.equal(res.status, 201);
  return res.data.id;
};
const comment = async (user: Person, postId: string, body: string, parentId?: string): Promise<string> => {
  const res = await ask(user, "POST", `/posts/${postId}/comments`, { body, parentId });
  assert.equal(res.status, 201, body);
  return res.data.id;
};
const hide = async (table: "posts" | "post_comments", id: string, until: string | null = null) =>
  db!.pg.query(`UPDATE ${table} SET hidden_at = now(), hidden_until = $2::timestamptz WHERE id = $1::uuid`, [id, until]);
const at = (minutes: number): string => new Date(Date.now() + minutes * 60_000).toISOString();
const ids = (list: Array<Item>) => list.map((item) => item.id);

test("a hidden post is gone for everybody but its author, until the end date", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const [author, reader] = [await person(), await person()];
  const tag = word();
  const shown = await post(author, `${tag} shown`);
  const postId = await post(author, `${tag} hidden`);
  const commentId = await comment(reader, postId, "said");
  assert.equal((await ask(reader, "POST", `/posts/${postId}/save`)).status, 204);
  const reported = await ask(reader, "POST", "/me/content-reports", { targetType: "post", targetId: postId, reason: "spam" });
  const unread = async () => (await ask(author, "GET", "/me/notifications")).data.length;
  assert.equal(await unread(), 1);
  await hide("posts", postId, at(60));

  for (const path of ["/posts?q=", "/search?type=posts&q=", "/posts?sort=popular&q="]) {
    assert.deepEqual(ids((await ask(reader, "GET", path + tag)).data), [shown], path);
  }
  for (const path of ["/me/saved-posts", "/me/commented-posts"]) {
    const list = await ask(reader, "GET", path);
    assert.deepEqual([list.data.length, list.page.total], [0, 0], path);
  }
  assert.equal((await ask(reader, "GET", `/profiles/${author.id}`)).data.postCount, 1);
  const base = `/posts/${postId}`;
  for (const [method, path, body] of [
    ["GET", base], ["GET", `${base}/comments`], ["POST", `${base}/comments`, { body: "x" }], ["POST", `${base}/comments`, { body: "x", parentId: commentId }],
    ["POST", `${base}/save`], ["PATCH", base, { title: "x" }], ["DELETE", base], ["PATCH", `${base}/comments/${commentId}`, { body: "x" }],
  ] as const) {
    assert.equal((await ask(reader, method, path, body)).status, 404, `${method} ${path}`);
  }
  const again = await ask(reader, "POST", "/me/content-reports", { targetType: "post", targetId: postId, reason: "spam" });
  assert.deepEqual([again.status, again.data.id], [200, reported.data.id]);
  assert.equal((await ask(await person(), "POST", "/me/content-reports", { targetType: "post", targetId: postId, reason: "spam" })).status, 404);

  const own = await ask(author, "GET", base);
  assert.deepEqual([own.status, own.data.hidden, own.data.commentCount], [200, true, 1]);
  assert.equal((await ask(author, "GET", `${base}/comments`)).data.length, 1);
  assert.equal((await ask(author, "GET", "/me/posts")).data.find((item) => item.id === postId)?.hidden, true);
  await comment(author, postId, "reply", commentId);
  assert.equal((await rows("SELECT 1 FROM ai_jobs WHERE type = 'notify' AND user_id = $1::uuid UNION ALL SELECT 1 FROM notifications WHERE user_id = $1::uuid", [reader.id])).length, 0);
  assert.equal((await ask(author, "PATCH", base, { title: `${tag} edited` })).data.hidden, true);
  assert.equal(await unread(), 1, "the author still reads the notice about their own post");

  await hide("posts", postId, at(-1));
  assert.deepEqual([(await ask(reader, "GET", base)).status, (await ask(reader, "GET", base)).data.hidden], [200, false]);
  await hide("posts", postId);
  assert.equal((await ask(reader, "GET", base)).status, 404);
  assert.equal((await ask(author, "DELETE", base)).status, 204);
});

test("a hidden comment is left out, or an empty place above a reply, and paging still ends", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const [author, writer, reader] = [await person(), await person(), await person()];
  const postId = await post(author, word());
  const made: Array<string> = [];
  for (let n = 0; n < 5; n += 1) {made.push(await comment(writer, postId, `c${n}`));}
  const [under, alone] = [made[0] ?? "", made[3] ?? ""];
  await comment(reader, postId, "below", under);
  await hide("post_comments", under);
  await hide("post_comments", alone, at(60));
  const path = `/posts/${postId}/comments`;
  const seen: Array<Item> = [];
  let cursor: string | null = null;
  do {
    const page: Body = await ask(reader, "GET", `${path}?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    seen.push(...page.data);
    cursor = page.page.nextCursor;
  } while (cursor);
  assert.equal(new Set(ids(seen)).size, 5);
  assert.ok(!ids(seen).includes(alone));
  assert.deepEqual(seen.flatMap((item) => (item.id === under ? [[item.deleted, item.hidden]] : [])), [[true, false]]);
  assert.equal((await ask(reader, "GET", `/posts/${postId}`)).data.commentCount, 4);
  const mine = await ask(writer, "GET", path);
  assert.deepEqual(mine.data.flatMap((item) => (item.hidden ? [item.id] : [])).sort((a, b) => a.localeCompare(b)), [under, alone].sort((a, b) => a.localeCompare(b)));
  assert.equal((await ask(writer, "GET", `/posts/${postId}`)).data.commentCount, 6);
  assert.equal((await ask(reader, "POST", path, { body: "x", parentId: alone })).status, 404);
  assert.equal((await ask(reader, "PATCH", `${path}/${alone}`, { body: "x" })).status, 404);
  assert.equal((await ask(reader, "DELETE", `${path}/${alone}`)).status, 404);
  assert.equal((await ask(reader, "POST", "/me/content-reports", { targetType: "comment", targetId: alone, reason: "spam" })).status, 404);
  assert.equal((await ask(writer, "PATCH", `${path}/${alone}`, { body: "edited" })).data.hidden, true);
});

test("a picture only hidden posts use is served to nobody and kept", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const author = await person();
  const bucket = new MemoryBucket();
  const key = crypto.randomUUID().replaceAll("-", "") + ".png";
  await db.pg.query("INSERT INTO upload_images (key, user_id, mime_type, created_at, object_key, size) VALUES ($1, $2::uuid, 'image/png', now(), $1, 1)", [key, author.id]);
  await bucket.put(key, new Uint8Array([1]));
  const status = async (): Promise<number> => (await db!.call(author, "GET", `/uploads/images/${key}`, undefined, {}, { env: { IMAGES: bucket } })
    // The harness reads every answer as JSON: the picture bytes are not.
    .catch((error: unknown) => { if (error instanceof SyntaxError) {return { status: 200 };} throw error; })).status;
  const first = await post(author, word(), [key]);
  await hide("posts", first);
  assert.equal(await status(), 404);
  const second = await post(author, word(), [key]);
  assert.equal(await status(), 200, "a visible post uses it too");
  assert.equal((await ask(author, "DELETE", `/posts/${second}`)).status, 204);
  assert.equal(await status(), 404);
  await hide("posts", first, at(-1));
  assert.equal(await status(), 200);
});

test("the daily job ends a passed hiding once and tells the author in their language", async (t) => {
  if (!db || !URL_) {return t.skip(SKIP);}
  const [korean, english] = [await person(), await person()];
  await db.pg.query("UPDATE users SET locale = 'en' WHERE id = $1::uuid", [english.id]);
  const postId = await post(korean, word());
  const commentId = await comment(english, postId, "said");
  await hide("posts", postId, at(-1));
  await hide("post_comments", commentId, at(-1));
  const still = await post(korean, word());
  await hide("posts", still, at(60));
  await db.pg.query("INSERT INTO user_devices (token, user_id, platform, app) VALUES ($1, $2::uuid, 'ios', 'push')", [`ExponentPushToken[${korean.id}]`, korean.id]);
  const job = `
import asyncio, asyncpg, json, sys
from app.account_purge import unhide
async def main():
    conn = await asyncpg.connect(sys.argv[1])
    await conn.set_type_codec("jsonb", encoder=json.dumps, decoder=json.loads, schema="pg_catalog")
    pushed = []
    async def push(messages, refused):
        pushed.extend(m for m in messages if m["to"] == sys.argv[2])
        return len(messages)
    await unhide(conn, push)
    await unhide(conn, push)
    await conn.close()
    print(json.dumps(pushed))
asyncio.run(main())
`;
  const ai = new URL("../../ai", import.meta.url).pathname;
  const { stdout } = await exec("uv", ["run", "--no-sync", "python", "-c", job, URL_, `ExponentPushToken[${korean.id}]`], { cwd: ai, env: { ...process.env, PYTHONPATH: "src" } });
  assert.deepEqual(parseJson<Array<{ title: string; data: unknown }>>(stdout).map((m) => [m.title, m.data]), [["글을 다시 보여 드려요", { kind: "post", id: postId }]]);
  const told = async (user: Person) => rows("SELECT type, title, body, target, pushed_at IS NOT NULL AS pushed FROM notifications WHERE user_id = $1::uuid AND type = 'NOTICE'", [user.id]);
  assert.deepEqual(await told(korean), [{ type: "NOTICE", title: "글을 다시 보여 드려요", body: "가린 기간이 끝나서 다른 사람도 다시 볼 수 있어요.", target: { kind: "post", id: postId }, pushed: true }]);
  assert.deepEqual(await told(english), [{ type: "NOTICE", title: "Your comment is visible again", body: "The hiding period is over, so other people can see it again.", target: { kind: "post", id: postId, commentId }, pushed: false }]);
  assert.deepEqual((await rows("SELECT hidden_at IS NULL AS shown FROM posts WHERE id = ANY($1::uuid[]) ORDER BY hidden_at IS NULL", [[postId, still]])).map((row) => row.shown), [false, true]);
  const list = await db.call(korean, "GET", "/me/notifications");
  assert.match(JSON.stringify(list.body), /글을 다시 보여 드려요/);
});

test("the feed still reads posts by its index", async (t) => {
  if (!db) {return t.skip(SKIP);}
  await db.pg.query("SET enable_seqscan = off");
  const plan = await rows("EXPLAIN SELECT p.id FROM posts p WHERE (p.hidden_at IS NULL OR p.hidden_until <= now() OR p.user_id = $1) ORDER BY p.created_at DESC, p.id DESC LIMIT 21", [crypto.randomUUID()]);
  await db.pg.query("RESET enable_seqscan");
  assert.match(JSON.stringify(plan), /idx_posts_list/);
});
