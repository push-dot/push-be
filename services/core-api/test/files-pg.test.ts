// File objects on a migrated Postgres (BILLING_PG_URL): deleting a row that holds a key queues it, and
// the purge deletes an object only when no source, application file or bin snapshot still points at it.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { purgeFiles } from "../src/files.ts";
import { MemoryBucket } from "../test-support/memory-bucket.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";
// Past the purge's ten-minute grace for every key queued during the test.
const LATER = new Date(Date.now() + 60 * 60 * 1000);

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const insertSource = async (pg: BotsPg["pg"], userId: string, key: string): Promise<string> => {
  const id = crypto.randomUUID();
  await pg.query(
    "INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, status, created_at, object_key) VALUES ($1, $2, 'cv.txt', 'text/plain', 1, 'x', $3, 'STORED', now(), $4)",
    [id, userId, `db://sources/${id}`, key]);
  return id;
};

const queued = async (pg: BotsPg["pg"], key: string): Promise<boolean> =>
  (await pg.query("SELECT 1 FROM file_purges WHERE object_key = $1", [key])).rows.length === 1;

test("an object stays while any row points at it and goes with the last one", { skip: URL_ ? false : SKIP }, async () => {
  if (!db) {throw new Error(SKIP);}
  const { pg } = db;
  const user = await db.person("PRO");
  const key = `sources/${user.id}/${crypto.randomUUID()}`;
  const bucket = new MemoryBucket();
  await bucket.put(key, new Uint8Array([1]));

  const original = await insertSource(pg, user.id, key);
  const copy = await insertSource(pg, user.id, key);
  await pg.query("DELETE FROM sources WHERE id = $1", [original]);
  assert.equal(await queued(pg, key), true);
  await purgeFiles(pg.query, { files: bucket }, LATER);
  assert.equal(bucket.objects.has(key), true, "the copy still points at the object");
  assert.equal(await queued(pg, key), false, "a referenced key leaves the queue");

  await pg.query(
    "INSERT INTO material_bin (user_id, kind, id, deleted_at, snapshot) VALUES ($1, 'file', $2, now(), jsonb_build_object('object_key', $3::text))",
    [user.id, copy, key]);
  await pg.query("DELETE FROM sources WHERE id = $1", [copy]);
  await purgeFiles(pg.query, { files: bucket }, LATER);
  assert.equal(bucket.objects.has(key), true, "the bin snapshot still points at the object");

  await pg.query("DELETE FROM material_bin WHERE user_id = $1 AND kind = 'file' AND id = $2", [user.id, copy]);
  assert.equal(await queued(pg, key), true);
  await purgeFiles(pg.query, { files: new MemoryBucket() }, new Date());
  assert.equal(await queued(pg, key), true, "a fresh key waits out the grace");
  await purgeFiles(pg.query, { files: bucket }, LATER);
  assert.equal(bucket.objects.has(key), false);
  assert.equal(await queued(pg, key), false);
});

test("two rows sharing one content-hash object keep it until the last row is deleted", { skip: URL_ ? false : SKIP }, async () => {
  if (!db) {throw new Error(SKIP);}
  const { pg } = db;
  const user = await db.person("PRO");
  const key = `sources/${user.id}/sha256/${crypto.randomUUID().replaceAll("-", "")}`;
  const bucket = new MemoryBucket();
  await bucket.put(key, new Uint8Array([1]));
  const first = await insertSource(pg, user.id, key);
  const second = await insertSource(pg, user.id, key);

  await pg.query("DELETE FROM sources WHERE id = $1", [first]);
  await purgeFiles(pg.query, { files: bucket }, LATER);
  assert.equal(bucket.objects.has(key), true, "the second row still points at the object");
  assert.equal(await queued(pg, key), false, "a referenced key leaves the queue");

  await pg.query("DELETE FROM sources WHERE id = $1", [second]);
  assert.equal(await queued(pg, key), true);
  await purgeFiles(pg.query, { files: bucket }, LATER);
  assert.equal(bucket.objects.has(key), false);
  assert.equal(await queued(pg, key), false);
});

test("a row without a key queues nothing", { skip: URL_ ? false : SKIP }, async () => {
  if (!db) {throw new Error(SKIP);}
  const { pg } = db;
  const user = await db.person("PRO");
  const id = crypto.randomUUID();
  await pg.query(
    "INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, status, created_at) VALUES ($1, $2, 'old.txt', 'text/plain', 1, 'x', $3, 'STORED', now())",
    [id, user.id, `db://sources/${id}`]);
  await pg.query("DELETE FROM sources WHERE id = $1", [id]);
  // Only this row's own keys: other test files queue purges in the same database at the same time.
  assert.deepEqual((await pg.query("SELECT object_key FROM file_purges WHERE object_key LIKE '%' || $1 || '%'", [id])).rows, []);
});

const insertImage = async (pg: BotsPg["pg"], userId: string): Promise<string> => {
  const key = crypto.randomUUID().replaceAll("-", "") + ".png";
  await pg.query(
    "INSERT INTO upload_images (key, user_id, mime_type, created_at, object_key, size) VALUES ($1, $2, 'image/png', now(), $3, 1)",
    [key, userId, `images/${key}`]);
  return key;
};

const imageRow = async (pg: BotsPg["pg"], key: string): Promise<boolean> =>
  (await pg.query("SELECT 1 FROM upload_images WHERE key = $1", [key])).rows.length === 1;

test("a replaced avatar releases its image, and the purge removes it from the images bucket", { skip: URL_ ? false : SKIP }, async () => {
  if (!db) {throw new Error(SKIP);}
  const { pg } = db;
  const user = await db.person("PRO");
  const images = new MemoryBucket();
  const first = await insertImage(pg, user.id);
  const second = await insertImage(pg, user.id);
  await images.put(`images/${first}`, new Uint8Array([1]));
  await pg.query("INSERT INTO profiles (user_id, created_at, updated_at) VALUES ($1, now(), now()) ON CONFLICT (user_id) DO NOTHING", [user.id]);
  await pg.query("UPDATE profiles SET avatar_key = $2 WHERE user_id = $1", [user.id, first]);
  await pg.query("UPDATE profiles SET avatar_key = $2 WHERE user_id = $1", [user.id, first]);
  assert.equal(await imageRow(pg, first), true, "saving the same avatar keeps it");

  await pg.query("UPDATE profiles SET avatar_key = $2 WHERE user_id = $1", [user.id, second]);
  assert.equal(await imageRow(pg, first), false, "the replaced avatar is released");
  assert.equal(await queued(pg, `images/${first}`), true);
  await purgeFiles(pg.query, { images }, LATER);
  assert.equal(images.objects.has(`images/${first}`), false);

  await pg.query("UPDATE profiles SET avatar_key = NULL WHERE user_id = $1", [user.id]);
  assert.equal(await imageRow(pg, second), false, "a removed avatar is released too");
});

test("an image another column still uses is kept", { skip: URL_ ? false : SKIP }, async () => {
  if (!db) {throw new Error(SKIP);}
  const { pg } = db;
  const user = await db.person("PRO");
  const key = await insertImage(pg, user.id);
  await pg.query("INSERT INTO profiles (user_id, created_at, updated_at) VALUES ($1, now(), now()) ON CONFLICT (user_id) DO NOTHING", [user.id]);
  await pg.query("UPDATE profiles SET avatar_key = $2 WHERE user_id = $1", [user.id, key]);
  const post = (await pg.query(
    "INSERT INTO posts (id, user_id, category, title, body, image_keys, created_at) VALUES (gen_random_uuid(), $1, 'talk', 't', 'b', jsonb_build_array($2::text), now()) RETURNING id",
    [user.id, key])).rows[0]?.id;
  await pg.query("UPDATE profiles SET avatar_key = NULL WHERE user_id = $1", [user.id]);
  assert.equal(await imageRow(pg, key), true, "the post still shows it");
  await pg.query("DELETE FROM posts WHERE id = $1", [post]);
  assert.equal(await imageRow(pg, key), false);
});

test("employer attachments and artifact PDFs queue their keys when the conversation goes, and the purge removes them", { skip: URL_ ? false : SKIP }, async () => {
  if (!db) {throw new Error(SKIP);}
  const { pg } = db;
  const boss = await db.employer(`Purge ${crypto.randomUUID()}`, `purge-${crypto.randomUUID()}@example.com`);
  const conv = crypto.randomUUID();
  await pg.query("INSERT INTO conversations (id, user_id, title, company_id) VALUES ($1::uuid, $2::uuid, 't', $3::uuid)", [conv, boss.id, boss.companyId]);
  const attachment = `attachments/${conv}/${crypto.randomUUID()}`;
  const artifact = `workspace/${conv}/05_final_resume.pdf`;
  await pg.query(
    "INSERT INTO conversation_attachments (id, conversation_id, company_id, file_name, mime_type, object_key, size) VALUES ($1, $2, $3, 'cv.pdf', 'application/pdf', $4, 3)",
    [crypto.randomUUID(), conv, boss.companyId, attachment]);
  await pg.query("INSERT INTO workspace_files (conversation_id, name, object_key) VALUES ($1, '05_final_resume.pdf', $2)", [conv, artifact]);
  const bucket = new MemoryBucket();
  await bucket.put(attachment, new Uint8Array([1]));
  await bucket.put(artifact, new Uint8Array([2]));
  await purgeFiles(pg.query, { files: bucket }, LATER);
  assert.equal(bucket.objects.size, 2, "rows still point at both");
  await pg.query("DELETE FROM conversations WHERE id = $1", [conv]);
  assert.equal(await queued(pg, attachment), true);
  assert.equal(await queued(pg, artifact), true);
  await purgeFiles(pg.query, { files: bucket }, LATER);
  assert.equal(bucket.objects.size, 0);
});
