// Editing one's own post and comment on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import type { Row } from "../src/db.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";
import { parseJson } from "../test-support/recorder.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

type Item = { id: string; title: string; body: string; category: string; imageUrls: Array<string>; editedAt: string | null; createdAt: string; viewCount: number; deleted: boolean };
type Body = { data: Item & Array<Item>; error: { code: string; message: string } };
const ask = async (user: Person, method: string, path: string, body?: unknown, key: string = crypto.randomUUID()) => {
  const res = await db!.call(user, method, path, body, {}, { headers: { "idempotency-key": key }, realKeys: true });
  return { status: res.status, ...parseJson<Body>(JSON.stringify(res.body ?? {})) };
};
const rows = async (sql: string, params: Array<unknown>): Promise<Array<Row>> => (await db!.pg.query(sql, params)).rows;
const person = async (): Promise<Person> => {
  const user = await db!.person("FREE");
  assert.equal((await ask(user, "PATCH", "/me/profile", { displayName: `n${crypto.randomUUID().slice(0, 12)}`, headline: "h" })).status, 200);
  return user;
};
const word = () => `w${crypto.randomUUID().slice(0, 12)}`;
const NEW_POST = (title: string, imageKeys: Array<string> = []) => ({ category: "dev", title, body: "body", imageKeys });
const image = async (owner: Person): Promise<string> => {
  const key = crypto.randomUUID().replaceAll("-", "") + ".png";
  await db!.pg.query("INSERT INTO upload_images (key, user_id, mime_type, created_at, object_key, size) VALUES ($1, $2::uuid, 'image/png', now(), $1, 1)", [key, owner.id]);
  return key;
};
const kept = async (key: string): Promise<boolean> => (await rows("SELECT 1 AS one FROM upload_images WHERE key = $1", [key])).length === 1;

test("an edit changes only what is sent, marks the time once and is searched by the new word", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const [author, reader] = [await person(), await person()];
  const [before_, after_, key] = [word(), word(), crypto.randomUUID()];
  const made = await ask(author, "POST", "/posts", NEW_POST(before_), key);
  assert.equal(made.data.editedAt, null);
  const path = `/posts/${made.data.id}`;
  const same = await ask(author, "PATCH", path, { title: before_ });
  assert.deepEqual([same.status, same.data.editedAt, same.data.viewCount], [200, null, 0]);
  const edited = await ask(author, "PATCH", path, { title: after_ });
  assert.deepEqual([edited.status, edited.data.title, edited.data.body, edited.data.category, edited.data.viewCount], [200, after_, "body", "dev", 0]);
  assert.ok(edited.data.editedAt);
  assert.equal((await ask(reader, "GET", path)).data.editedAt, edited.data.editedAt);
  assert.equal((await ask(reader, "GET", `/posts?q=${after_}`)).data.length, 1);
  assert.equal((await ask(reader, "GET", `/search?type=posts&q=${before_}`)).data.length, 0);
  const replay = await ask(author, "POST", "/posts", NEW_POST(before_), key);
  assert.deepEqual([replay.status, replay.data.id, replay.data.title, replay.data.body], [201, made.data.id, "", ""]);
  const both = await Promise.all([ask(author, "PATCH", path, { body: "new body" }), ask(author, "PATCH", path, { category: "talk" })]);
  assert.deepEqual(both.map((r) => r.status), [200, 200]);
  const now = (await ask(reader, "GET", path)).data;
  assert.deepEqual([now.title, now.body, now.category], [after_, "new body", "talk"]);
});

test("only the author edits, and only with fields a new post could have", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const [author, other] = [await person(), await person()];
  const path = `/posts/${(await ask(author, "POST", "/posts", NEW_POST(word()))).data.id}`;
  assert.equal((await ask(other, "PATCH", path, { title: "x" })).status, 403);
  assert.equal((await ask(author, "PATCH", `/posts/${crypto.randomUUID()}`, { title: "x" })).status, 404);
  for (const bad of [{}, { title: "" }, { title: "x".repeat(101) }, { body: "x".repeat(5001) }, { userId: other.id, title: "x" }, { imageKeys: ["a", "b", "c", "d", "e"] }]) {
    assert.equal((await ask(author, "PATCH", path, bad)).status, 400, JSON.stringify(bad).slice(0, 40));
  }
  assert.equal((await ask(author, "PATCH", path, { category: "nope" })).status, 422);
  assert.equal((await ask(author, "POST", "/me/blocks", { userId: other.id })).status, 204);
  assert.equal((await ask(other, "PATCH", path, { title: "x" })).status, 404);
});

test("a picture taken out goes, unless a report names it; the report keeps the old text", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const [author, reader] = [await person(), await person()];
  const [plain, reported, added] = [await image(author), await image(author), await image(author)];
  const first = (await ask(author, "POST", "/posts", NEW_POST("t1", [plain]))).data.id;
  assert.equal((await ask(author, "PATCH", `/posts/${first}`, { imageKeys: [added] })).data.imageUrls.length, 1);
  assert.deepEqual([await kept(plain), await kept(added)], [false, true]);
  const second = (await ask(author, "POST", "/posts", NEW_POST("old words", [reported]))).data.id;
  const report = await ask(reader, "POST", "/me/content-reports", { targetType: "post", targetId: second, reason: "spam" });
  const [, edit] = await Promise.all([ask(reader, "GET", `/posts/${second}`), ask(author, "PATCH", `/posts/${second}`, { title: "new words", imageKeys: [] })]);
  assert.equal(edit.status, 200);
  assert.equal(await kept(reported), true);
  assert.deepEqual((await rows("SELECT copy_title, image_keys FROM content_reports WHERE id = $1::uuid", [report.data.id]))[0], { copy_title: "old words", image_keys: [reported] });
  await db.pg.query("DELETE FROM content_reports WHERE id = $1::uuid", [report.data.id]);
});

test("editing a comment changes the notice and the waiting job, tells nobody and leaves no old text", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const [author, writer] = [await person(), await person()];
  const postId = (await ask(author, "POST", "/posts", NEW_POST(word()))).data.id;
  const comments = `/posts/${postId}/comments`;
  const key = crypto.randomUUID();
  const made = await ask(writer, "POST", comments, { body: "old words" }, key);
  const path = `${comments}/${made.data.id}`;
  const notices = () => rows("SELECT body, created_at::text, read_at FROM notifications WHERE user_id = $1::uuid AND target->>'commentId' = $2", [author.id, made.data.id]);
  const jobs = () => rows("SELECT payload->>'body' AS body FROM ai_jobs WHERE type = 'notify' AND payload->'target'->>'commentId' = $1", [made.data.id]);
  const [noticed, queued] = [await notices(), await jobs()];
  assert.ok(noticed.length + queued.length >= 1, "the post's author was told");
  const same = await ask(writer, "PATCH", path, { body: "old words" });
  assert.deepEqual([same.status, same.data.editedAt], [200, null]);
  assert.equal((await ask(author, "PATCH", path, { body: "x" })).status, 403);
  const edited = await ask(writer, "PATCH", path, { body: "new words" });
  assert.deepEqual([edited.status, edited.data.body, edited.data.deleted, edited.data.createdAt], [200, "new words", false, made.data.createdAt]);
  assert.ok(edited.data.editedAt);
  assert.equal((await ask(author, "GET", comments)).data[0]?.editedAt, edited.data.editedAt);
  assert.deepEqual(await notices(), noticed.map((row) => ({ ...row, body: "new words" })));
  assert.deepEqual(await jobs(), queued.map(() => ({ body: "new words" })));
  assert.equal((await ask(writer, "POST", comments, { body: "old words" }, key)).data.body, "");
  for (const bad of [{ body: "" }, { body: "x".repeat(1001) }, {}]) {
    assert.equal((await ask(writer, "PATCH", path, bad)).status, 400);
  }
  assert.equal((await ask(author, "POST", "/me/blocks", { userId: writer.id })).status, 204);
  assert.equal((await ask(writer, "PATCH", path, { body: "again" })).status, 404);
});

test("an edit and a delete at once leave nothing", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const author = await person();
  const postId = (await ask(author, "POST", "/posts", NEW_POST(word()))).data.id;
  const commentId = (await ask(author, "POST", `/posts/${postId}/comments`, { body: "a" })).data.id;
  const comment = `/posts/${postId}/comments/${commentId}`;
  const [edit, gone] = await Promise.all([ask(author, "PATCH", comment, { body: "b" }), ask(author, "DELETE", comment)]);
  assert.ok([200, 404].includes(edit.status));
  assert.equal(gone.status, 204);
  assert.equal((await ask(author, "PATCH", comment, { body: "c" })).status, 404);
  const [post_, dropped] = await Promise.all([ask(author, "PATCH", `/posts/${postId}`, { title: "z" }), ask(author, "DELETE", `/posts/${postId}`)]);
  assert.ok([200, 404].includes(post_.status));
  assert.equal(dropped.status, 204);
  assert.equal((await rows("SELECT 1 FROM posts WHERE id = $1::uuid", [postId])).length, 0);
});
