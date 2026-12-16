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
  await purgeFiles(pg.query, bucket, LATER);
  assert.equal(bucket.objects.has(key), true, "the copy still points at the object");
  assert.equal(await queued(pg, key), false, "a referenced key leaves the queue");

  await pg.query(
    "INSERT INTO material_bin (user_id, kind, id, deleted_at, snapshot) VALUES ($1, 'file', $2, now(), jsonb_build_object('object_key', $3::text))",
    [user.id, copy, key]);
  await pg.query("DELETE FROM sources WHERE id = $1", [copy]);
  await purgeFiles(pg.query, bucket, LATER);
  assert.equal(bucket.objects.has(key), true, "the bin snapshot still points at the object");

  await pg.query("DELETE FROM material_bin WHERE user_id = $1 AND kind = 'file' AND id = $2", [user.id, copy]);
  assert.equal(await queued(pg, key), true);
  await purgeFiles(pg.query, new MemoryBucket(), new Date());
  assert.equal(await queued(pg, key), true, "a fresh key waits out the grace");
  await purgeFiles(pg.query, bucket, LATER);
  assert.equal(bucket.objects.has(key), false);
  assert.equal(await queued(pg, key), false);
});

test("a row without a key queues nothing", { skip: URL_ ? false : SKIP }, async () => {
  if (!db) {throw new Error(SKIP);}
  const { pg } = db;
  const user = await db.person("PRO");
  const before = (await pg.query("SELECT count(*)::int AS n FROM file_purges")).rows[0]?.n;
  const id = crypto.randomUUID();
  await pg.query(
    "INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, status, created_at, content) VALUES ($1, $2, 'old.txt', 'text/plain', 1, 'x', $3, 'STORED', now(), decode('41', 'hex'))",
    [id, user.id, `db://sources/${id}`]);
  await pg.query("DELETE FROM sources WHERE id = $1", [id]);
  assert.equal((await pg.query("SELECT count(*)::int AS n FROM file_purges")).rows[0]?.n, before);
});
