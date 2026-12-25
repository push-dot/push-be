// Reports of posts, comments and people on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import type { Row } from "../src/db.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import { MemoryBucket } from "../test-support/memory-bucket.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";
import { parseJson } from "../test-support/recorder.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => {
  await db?.pg.query("DELETE FROM content_reports WHERE reporter_id IS NULL");
  await db?.close();
});

type Body = { data: { id: string; key: string }; error: { code: string; message: string; details?: { field?: string; reason?: string } } };
const ask = async (user: Person, method: string, path: string, body?: unknown) => {
  const res = await db!.call(user, method, path, body);
  return { status: res.status, ...parseJson<Body>(JSON.stringify(res.body ?? {})) };
};

const rows = async (sql: string, params: Array<unknown>): Promise<Array<Row>> => (await db!.pg.query(sql, params)).rows;
const reportOf = async (id: string): Promise<Row> => (await rows("SELECT * FROM content_reports WHERE id = $1::uuid", [id]))[0] ?? {};

const person = async (name = `n${crypto.randomUUID().slice(0, 12)}`): Promise<Person> => {
  const user = await db!.person("FREE");
  assert.equal((await ask(user, "PATCH", "/me/profile", { displayName: name, headline: "h", intro: `intro of ${name}` })).status, 200);
  return user;
};
const post = async (user: Person, title = "title", imageKeys: Array<string> = []): Promise<string> => {
  const res = await ask(user, "POST", "/posts", { category: "dev", title, body: `body of ${title}`, imageKeys });
  assert.equal(res.status, 201);
  return res.data.id;
};
const comment = async (user: Person, postId: string, body = "said"): Promise<string> => {
  const res = await ask(user, "POST", `/posts/${postId}/comments`, { body });
  assert.equal(res.status, 201);
  return res.data.id;
};
const report = async (by: Person, targetType: string, targetId: string, extra: { targetType?: string; targetId?: string; reason?: string; note?: string } = {}) =>
  ask(by, "POST", "/me/content-reports", { targetType, targetId, reason: "spam", ...extra });
const block = async (by: Person, other: Person) => assert.equal((await ask(by, "POST", "/me/blocks", { userId: other.id })).status, 204);

const bucket = new MemoryBucket();
const image = async (owner: Person): Promise<string> => {
  const key = crypto.randomUUID().replaceAll("-", "") + ".png";
  await db!.pg.query("INSERT INTO upload_images (key, user_id, mime_type, created_at, object_key, size) VALUES ($1, $2::uuid, 'image/png', now(), $1, 1)", [key, owner.id]);
  await bucket.put(key, new Uint8Array([1]));
  return key;
};
const served = async (reader: Person, key: string): Promise<boolean> => {
  const res = await db!.call(reader, "GET", `/uploads/images/${key}`, undefined, {}, { env: { IMAGES: bucket } })
    // The harness reads every answer as JSON: the picture bytes are not.
    .catch((error: unknown) => { if (error instanceof SyntaxError) {return { status: 200 };} throw error; });
  return res.status === 200;
};
const kept = async (key: string): Promise<boolean> => (await rows("SELECT 1 AS one FROM upload_images WHERE key = $1", [key])).length === 1;

test("a report keeps the text of the moment, is made once, and nothing later changes it", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const [reader, author] = [await person(), await person()];
  const postId = await post(author, "first words");
  const commentId = await comment(author, postId);
  const first = await report(reader, "post", postId, { note: "   " });
  const onComment = await report(reader, "comment", commentId, { note: "why" });
  const onPerson = await report(reader, "user", author.id);
  assert.deepEqual([first.status, onComment.status, onPerson.status], [201, 201, 201]);
  await db.pg.query("UPDATE posts SET title = 'edited' WHERE id = $1::uuid", [postId]);
  await block(reader, author);
  assert.equal((await ask(author, "DELETE", `/posts/${postId}`)).status, 204);
  const again = await report(reader, "post", postId);
  assert.deepEqual([again.status, again.data.id], [200, first.data.id]);
  const kept1 = await reportOf(first.data.id);
  assert.deepEqual([kept1.copy_title, kept1.copy_body, kept1.note, kept1.reported_user_id, kept1.target_id], ["first words", "body of first words", null, author.id, postId]);
  const kept2 = await reportOf(onComment.data.id);
  assert.deepEqual([kept2.copy_title, kept2.copy_body, kept2.note], [null, "said", "why"]);
  assert.match(String((await reportOf(onPerson.data.id)).copy_body), /^intro of /);
  assert.equal((await report(await person(), "comment", commentId)).status, 404, "the comment went with its post");
});

test("what the reader cannot see, or their own, is not reported", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const [reader, author, third] = [await person(), await person(), await person()];
  const postId = await post(author);
  const under = await comment(third, postId);
  const mine = await comment(reader, postId);
  for (const [kind, id] of [["post", crypto.randomUUID()], ["comment", crypto.randomUUID()], ["user", crypto.randomUUID()]] as const) {
    assert.equal((await report(reader, kind, id)).status, 404, kind);
  }
  for (const [kind, id] of [["comment", mine], ["user", reader.id]] as const) {
    const res = await report(reader, kind, id);
    assert.deepEqual([res.status, res.error.details?.field], [400, "targetId"], kind);
  }
  assert.equal((await report(author, "post", postId)).status, 400);
  for (const bad of [{ targetType: "bot" }, { reason: "rude" }, { note: "x".repeat(501) }, { targetId: "1" }]) {
    assert.equal((await report(reader, "post", postId, bad)).status, 400, JSON.stringify(bad));
  }
  await block(author, reader);
  for (const [kind, id] of [["post", postId], ["comment", under], ["user", author.id]] as const) {
    assert.equal((await report(reader, kind, id)).status, 404, kind);
  }
  assert.equal((await report(author, "user", reader.id)).status, 201, "the one who blocked may still report");
  const gone = await person();
  await db.pg.query("UPDATE users SET deletion_requested_at = now() WHERE id = $1::uuid", [gone.id]);
  assert.equal((await report(third, "user", gone.id)).status, 404);
});

test("twenty new reports a Korean day, a repeat costs nothing, and two at once make one", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const [reader, author] = [await person(), await person()];
  const postId = await post(author);
  const both = await Promise.all([report(reader, "post", postId), report(reader, "post", postId)]);
  assert.deepEqual(both.map((r) => r.status).sort((a, b) => a - b), [200, 201]);
  assert.equal(both[0].data.id, both[1].data.id);
  const comments: Array<string> = [];
  for (let n = 0; n < 20; n += 1) {comments.push(await comment(author, postId, `c${n}`));}
  for (const id of comments.slice(0, 19)) {assert.equal((await report(reader, "comment", id)).status, 201);}
  const over = await report(reader, "comment", comments[19] ?? "");
  assert.deepEqual([over.status, over.error.details?.reason], [429, "TOO_MANY_REPORTS"]);
  assert.equal((await report(reader, "post", postId)).status, 200);
  await db.pg.query("UPDATE content_reports SET created_at = created_at - interval '1 day' WHERE reporter_id = $1::uuid", [reader.id]);
  assert.equal((await report(reader, "comment", comments[19] ?? "")).status, 201);
});

test("deleting the reporter, the reported person or both leaves only the kind and the handling", async (t) => {
  if (!db) {return t.skip(SKIP);}
  for (const which of ["reporter", "reported", "both"] as const) {
    const [reader, author] = [await person(), await person()];
    const key = await image(author);
    const made = await report(reader, "post", await post(author, "t", [key]), { note: "n" });
    const gone = { reporter: [reader.id], reported: [author.id], both: [reader.id, author.id] }[which];
    await db.pg.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [gone]);
    const row = await reportOf(made.data.id);
    assert.deepEqual([row.reporter_id, row.reported_user_id, row.target_id, row.note, row.copy_title, row.copy_body, row.image_keys], [null, null, null, null, null, null, []], which);
    assert.deepEqual([row.target_type, row.reason], ["post", "spam"]);
    // The author's pictures go with the author; with only the reporter gone the post still shows it.
    assert.equal(await kept(key), which === "reporter", which);
  }
});

test("a picture stays while a report names it and is not served once only the report does", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const [reader, author] = [await person(), await person()];
  const key = await image(author);
  const postId = await post(author, "with picture", [key]);
  assert.equal(await served(reader, key), true);
  const made = await report(reader, "post", postId);
  assert.equal(await served(reader, key), true, "reported and still posted");
  assert.equal((await ask(author, "DELETE", `/posts/${postId}`)).status, 204);
  assert.deepEqual([await kept(key), await served(reader, key)], [true, false]);
  assert.equal(await served(reader, await image(author)), true, "uploaded, not yet in a post");
  await db.pg.query("DELETE FROM content_reports WHERE id = $1::uuid", [made.data.id]);
  assert.equal(await kept(key), false);
  await db.pg.query("SET enable_seqscan = off");
  const explained = await rows("EXPLAIN SELECT 1 FROM content_reports WHERE image_keys ? $1", [key]);
  await db.pg.query("RESET enable_seqscan");
  assert.match(JSON.stringify(explained), /content_reports_images_idx/);
});
