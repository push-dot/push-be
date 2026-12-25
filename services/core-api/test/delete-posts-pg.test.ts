// Deleting your own post or comment on a migrated Postgres (BILLING_PG_URL): what goes, what stays as a place, and
// that the text leaves the notices, the waiting notify jobs and the stored POST answers with it.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const viaJson = <T>(value: unknown): T => {
  const out: T = JSON.parse(JSON.stringify(value) ?? "null");
  return out;
};
type Comment = { id: string; parentId: string | null; body: string; deleted: boolean; author: { id: string; displayName: string } };

const rows = async (sql: string, params: Array<unknown> = []) => (await db!.pg.query(sql, params)).rows;
const count = async (sql: string, params: Array<unknown> = []) => Number((await rows(`SELECT count(*) AS n FROM ${sql}`, params))[0].n);

const newPost = async (user: Person, imageKeys: Array<string> = []): Promise<string> => {
  const res = await db!.call(user, "POST", "/posts", { category: "dev", title: "title text", body: "post text", imageKeys });
  assert.equal(res.status, 201);
  return String(res.data.id);
};
const say = async (user: Person, post: string, text: string, parentId: string | null = null, env = {}): Promise<string> => {
  const res = await db!.call(user, "POST", `/posts/${post}/comments`, { body: text, parentId }, {}, { env });
  assert.equal(res.status, 201);
  assert.equal(res.data.deleted, false);
  return String(res.data.id);
};
const comments = async (user: Person, post: string): Promise<Array<Comment>> =>
  viaJson<Array<Comment>>((await db!.call(user, "GET", `/posts/${post}/comments`)).body.data);
const remove = async (user: Person | null, path: string): Promise<number> => (await db!.call(user!, "DELETE", path)).status;
const commentCount = async (user: Person, post: string) => Number((await db!.call(user, "GET", `/posts/${post}`)).data.commentCount);

const image = async (owner: Person): Promise<string> => {
  const key = `img-${crypto.randomUUID()}.png`;
  await rows("INSERT INTO upload_images (key, user_id, mime_type, object_key, size) VALUES ($1, $2::uuid, 'image/png', $3, 1)",
    [key, owner.id, `images/${key}`]);
  return key;
};
const kept = (key: string) => count("upload_images WHERE key = $1", [key]);
const queuedForPurge = (key: string) => count("file_purges WHERE object_key = $1", [`images/${key}`]);
const noticesOf = (post: string) => rows("SELECT user_id, body, target->>'commentId' AS comment_id FROM notifications WHERE type = 'COMMENT' AND target->>'id' = $1 ORDER BY created_at", [post]);

test("only the author deletes a post; its comments, saves and pictures go with it", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const [me, other] = [await db.person("PRO"), await db.person("PRO")];
  const [mine, avatar] = [await image(me), await image(me)];
  await rows("INSERT INTO profiles (user_id, avatar_key) VALUES ($1::uuid, $2)", [me.id, avatar]);
  const post = await newPost(me, [mine, avatar]);
  await say(other, post, "a comment");
  assert.equal(await remove(other, `/posts/${post}/save`), 204);
  assert.equal((await db.call(other, "POST", `/posts/${post}/save`)).status, 204);

  assert.equal(await remove(other, `/posts/${post}`), 403);
  assert.equal(await remove(me, `/posts/${crypto.randomUUID()}`), 404);
  assert.equal(await remove(me, `/posts/${post}`), 204);
  const purges = await count("file_purges");
  assert.equal(await remove(me, `/posts/${post}`), 404);
  assert.equal(await count("file_purges"), purges);
  assert.equal(await count("post_comments WHERE post_id = $1", [post]), 0);
  assert.equal(await count("post_saves WHERE post_id = $1", [post]), 0);
  assert.equal((await noticesOf(post)).length, 0);
  assert.deepEqual([await kept(mine), await queuedForPurge(mine)], [0, 1]);
  assert.deepEqual([await kept(avatar), await queuedForPurge(avatar)], [1, 0]);
});

test("deleting a post leaves another person's upload that it named", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const [me, other] = [await db.person("PRO"), await db.person("PRO")];
  const theirs = await image(other);
  const post = await newPost(me, [theirs]);
  assert.equal(await remove(me, `/posts/${post}`), 204);
  assert.deepEqual([await kept(theirs), await queuedForPurge(theirs)], [1, 0]);
});

test("a comment with replies stays as a place, and empty places go with the last reply", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const [me, other] = [await db.person("PRO"), await db.person("PRO")];
  const post = await newPost(me);
  const elsewhere = await newPost(me);
  const top = await say(me, post, "top");
  const middle = await say(other, post, "middle", top);
  const last = await say(me, post, "last", middle);
  const at = (id: string) => `/posts/${post}/comments/${id}`;

  assert.equal(await remove(other, at(top)), 403);
  assert.equal(await remove(me, `/posts/${elsewhere}/comments/${top}`), 404);
  assert.equal(await remove(me, at(crypto.randomUUID())), 404);
  assert.equal(await remove(me, at(top)), 204);
  const before = await rows("SELECT id, body, parent_id, deleted_at FROM post_comments WHERE post_id = $1 ORDER BY id", [post]);
  assert.equal(await remove(me, at(top)), 404);
  assert.deepEqual(await rows("SELECT id, body, parent_id, deleted_at FROM post_comments WHERE post_id = $1 ORDER BY id", [post]), before);
  assert.equal(await remove(other, at(middle)), 204);

  const shown = await comments(other, post);
  const place = shown.find((c) => c.id === top)!;
  assert.deepEqual([place.deleted, place.body, place.author.id, place.author.displayName], [true, "삭제된 댓글이에요", "", ""]);
  assert.equal(shown.length, 3);
  assert.equal(await commentCount(me, post), 1);
  const commented = viaJson<Array<{ id: string }>>((await db.call(other, "GET", "/me/commented-posts")).body.data);
  assert.equal(commented.length, 0);
  assert.equal((await db.call(other, "POST", `/posts/${post}/comments`, { body: "late", parentId: top })).status, 404);

  assert.equal(await remove(me, at(last)), 204);
  assert.deepEqual(await comments(me, post), []);
});

test("a reply and a delete at the same moment leave no reply without its place", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const [me, other] = [await db.person("PRO"), await db.person("PRO")];
  const post = await newPost(me);
  for (let i = 0; i < 8; i += 1) {
    const parent = await say(me, post, `parent ${i}`);
    const [reply]: Array<Awaited<ReturnType<BotsPg["call"]>>> = await Promise.all([
      db.call(other, "POST", `/posts/${post}/comments`, { body: `reply ${i}`, parentId: parent }),
      db.call(me, "DELETE", `/posts/${post}/comments/${parent}`),
    ]);
    if (reply.status === 201) {
      assert.equal(await count("post_comments WHERE id = $1 AND parent_id = $2", [String(reply.data.id), parent]), 1);
    } else {
      assert.equal(reply.status, 404);
    }
  }
});

test("the notices of a deleted comment go for both people, also the ones written without commentId", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const [owner, first, second] = [await db.person("PRO"), await db.person("PRO"), await db.person("PRO")];
  const post = await newPost(owner);
  const parent = await say(first, post, "parent");
  const reply = await say(second, post, "same words", parent);
  const old = (user: Person, shift: string) => rows(
    `INSERT INTO notifications (id, user_id, type, title, body, target, created_at)
     SELECT $1::uuid, $2::uuid, 'COMMENT', 't', 'same words', $3::jsonb, created_at + $5::interval FROM post_comments WHERE id = $4`,
    [crypto.randomUUID(), user.id, JSON.stringify({ kind: "post", id: post }), reply, shift]);
  await old(owner, "30 seconds");
  await old(first, "-30 seconds");
  await old(owner, "2 minutes");

  assert.equal(await remove(second, `/posts/${post}/comments/${reply}`), 204);
  assert.deepEqual((await noticesOf(post)).map((row) => [row.body, row.comment_id]), [["parent", parent], ["same words", null]]);
});

test("the waiting notify jobs lose the text", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const [owner, writer] = [await db.person("PRO"), await db.person("PRO")];
  const queue = { QUEUE_BACKEND: "redis" };
  const post = await newPost(owner);
  const gone = await say(writer, post, "secret words", null, queue);
  await say(writer, post, "other words", null, queue);
  const bodies = async () => (await rows(
    "SELECT payload->>'body' AS body FROM ai_jobs WHERE type = 'notify' AND payload->'target'->>'id' = $1 ORDER BY payload->>'createdAt'", [post]))
    .map((row) => row.body);
  assert.deepEqual(await bodies(), ["secret words", "other words"]);
  assert.equal(await remove(writer, `/posts/${post}/comments/${gone}`), 204);
  assert.deepEqual(await bodies(), ["", "other words"]);
  assert.equal(await remove(owner, `/posts/${post}`), 204);
  assert.deepEqual(await bodies(), ["", ""]);
});

test("a repeated POST after the delete creates nothing and answers without the text", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const me = await db.person("PRO");
  const send = (path: string, body: unknown, key: string) =>
    db!.call(me, "POST", path, body, {}, { headers: { "idempotency-key": key }, realKeys: true });
  const [postKey, commentKey] = [crypto.randomUUID(), crypto.randomUUID()];
  const postBody = { category: "dev", title: "title text", body: "post text" };
  const post = String((await send("/posts", postBody, postKey)).data.id);
  const path = `/posts/${post}/comments`;
  const comment = String((await send(path, { body: "secret words" }, commentKey)).data.id);

  assert.equal(await remove(me, `${path}/${comment}`), 204);
  const again = await send(path, { body: "secret words" }, commentKey);
  assert.deepEqual([again.status, again.data.id, again.data.body], [201, comment, ""]);
  assert.equal(await count("post_comments WHERE post_id = $1", [post]), 0);

  assert.equal(await remove(me, `/posts/${post}`), 204);
  const repeat = await send("/posts", postBody, postKey);
  assert.deepEqual([repeat.status, repeat.data.id, repeat.data.title, repeat.data.body], [201, post, "", ""]);
  assert.equal(await count("posts WHERE user_id = $1", [me.id]), 0);
  await rows("DELETE FROM idempotency_keys WHERE user_id = $1", [me.id]);
});

test("a picture another post uses stays", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const me = await db.person("PRO");
  const shared = await image(me);
  const [first, second] = [await newPost(me, [shared]), await newPost(me, [shared])];
  assert.equal(await remove(me, `/posts/${first}`), 204);
  assert.deepEqual([await kept(shared), await queuedForPurge(shared)], [1, 0]);
  assert.equal(await remove(me, `/posts/${second}`), 204);
  assert.deepEqual([await kept(shared), await queuedForPurge(shared)], [0, 1]);
});

// The release before 0187 runs on the new schema during a deploy and after a rollback: its statements name no new
// column, and a post it removes or edits still releases pictures.
test("the statements of the release before this one run with migration 0187", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const me = await db.person("PRO");
  const [dropped, last] = [await image(me), await image(me)];
  const post = await newPost(me, [dropped, last]);
  const comment = crypto.randomUUID();
  await rows("INSERT INTO post_comments (id, post_id, user_id, body, created_at, parent_id) VALUES ($1,$2,$3,$4,$5,$6)",
    [comment, post, me.id, "old release", new Date().toISOString(), null]);
  assert.equal((await rows("SELECT (SELECT count(*)::int FROM post_comments c WHERE c.post_id = $1) AS n", [post]))[0].n, 1);
  assert.equal(await count("post_comments WHERE id = $1 AND deleted_at IS NULL", [comment]), 1);
  await rows("UPDATE posts SET image_keys = $2::jsonb WHERE id = $1", [post, JSON.stringify([last])]);
  assert.deepEqual([await kept(dropped), await queuedForPurge(dropped)], [0, 1]);
  await rows("DELETE FROM posts WHERE id = $1", [post]);
  assert.deepEqual([await kept(last), await queuedForPurge(last)], [0, 1]);
});

test("a caller who is not signed in deletes nothing", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const me = await db.person("PRO");
  const post = await newPost(me);
  const comment = await say(me, post, "stays");
  const { handle } = await import("../src/handler.ts");
  for (const path of [`/posts/${post}`, `/posts/${post}/comments/${comment}`]) {
    const res = await handle(new Request(`https://core.example/api/v1${path}`, { method: "DELETE" }),
      { APP_ENV: "production" }, { query: db.pg.query, transaction: db.pg.transaction });
    assert.equal(res.status, 401);
  }
  assert.equal(await count("post_comments WHERE id = $1 AND deleted_at IS NULL", [comment]), 1);
});
