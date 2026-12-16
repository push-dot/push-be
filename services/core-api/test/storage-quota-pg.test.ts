// Storage quota and the orphan sweep on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { sweepOrphans } from "../src/files.ts";
import { storageUsage } from "../src/upload-rules.ts";
import { MemoryBucket } from "../test-support/memory-bucket.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

test("a person's usage counts every kind once, however many rows share the bytes", { skip: URL_ ? false : SKIP }, async () => {
  if (!db) {throw new Error(SKIP);}
  const { pg } = db;
  const user = await db.person("PRO");
  const key = `sources/${user.id}/${crypto.randomUUID()}`;
  const source = crypto.randomUUID();
  await pg.query(
    "INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, object_key) VALUES ($1, $2, 'cv.pdf', 'application/pdf', 1000, 'x', 'p', $3)",
    [source, user.id, key]);
  // A pre-R2 source, its bytes in the row, and an application file copied from it.
  const legacy = crypto.randomUUID();
  await pg.query(
    "INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, content) VALUES ($1, $2, 'old.pdf', 'application/pdf', 30, 'x', 'p', decode('00', 'hex'))",
    [legacy, user.id]);
  const job = crypto.randomUUID();
  const application = crypto.randomUUID();
  await pg.query("INSERT INTO jobs (id, user_id, company, title, source_kind, source_text) VALUES ($1, $2, 'c', 't', 'TEXT', 's')", [job, user.id]);
  await pg.query("INSERT INTO applications (id, user_id, job_id, company, title, stage, applied_at) VALUES ($1, $2, $3, 'c', 't', 'APPLIED', now())", [application, user.id, job]);
  await pg.query(
    `INSERT INTO application_files (id, application_id, source_id, file_name, mime_type, size, storage_key, object_key, content)
     VALUES (gen_random_uuid(), $1, $2, 'cv.pdf', 'application/pdf', 1000, 'k', $3, NULL), (gen_random_uuid(), $1, $4, 'old.pdf', 'application/pdf', 30, 'k', NULL, decode('00', 'hex'))`,
    [application, source, key, legacy]);
  await pg.query(
    "INSERT INTO material_bin (user_id, kind, id, deleted_at, snapshot) VALUES ($1, 'file', $2, now(), jsonb_build_object('object_key', $3::text, 'size', 1000))",
    [user.id, crypto.randomUUID(), key]);
  await pg.query("INSERT INTO upload_images (key, user_id, mime_type, object_key, size) VALUES ($1, $2, 'image/png', $3, 200)",
    [`${crypto.randomUUID().replaceAll("-", "")}.png`, user.id, `images/${crypto.randomUUID()}`]);
  await pg.query("INSERT INTO upload_images (key, user_id, mime_type, content) VALUES ($1, $2, 'image/png', decode('010203', 'hex'))",
    [`${crypto.randomUUID().replaceAll("-", "")}.png`, user.id]);
  const boss = await db.employer(`Quota ${crypto.randomUUID()}`, `quota-${crypto.randomUUID()}@example.com`);
  const conv = crypto.randomUUID();
  await pg.query("INSERT INTO conversations (id, user_id, title, company_id) VALUES ($1, $2, 't', $3)", [conv, boss.id, boss.companyId]);
  await pg.query(
    "INSERT INTO conversation_attachments (id, conversation_id, company_id, file_name, mime_type, object_key, size, uploaded_by) VALUES (gen_random_uuid(), $1, $2, 'a.pdf', 'application/pdf', $3, 4000, $4)",
    [conv, boss.companyId, `attachments/${conv}/${crypto.randomUUID()}`, user.id]);
  await pg.query(
    "INSERT INTO code.code_attachments (id, owner_user_id, name, media_type, kind, size_bytes, object_key, created_at) VALUES (gen_random_uuid(), $1, 'a.txt', 'text/plain', 'text', 500, $2, now())",
    [user.id, `attachments/${user.id}/${crypto.randomUUID()}`]);

  // 1000 (shared key) + 30 (legacy source and its copy) + 200 + 3 + 4000 (the attachment this person uploaded) + 500.
  assert.deepEqual(await storageUsage(pg.query, user.id), { limitBytes: 1 << 30, usedBytes: 5733 });
  assert.deepEqual(await storageUsage(pg.query, boss.id), { limitBytes: 200 << 20, usedBytes: 0 }, "the attachment counts against its uploader");
});

test("the sweep queues an unreferenced object older than a day and leaves the rest", { skip: URL_ ? false : SKIP }, async () => {
  if (!db) {throw new Error(SKIP);}
  const { pg } = db;
  const user = await db.person("FREE");
  await pg.query("DELETE FROM storage_sweeps");
  const files = new MemoryBucket();
  const now = new Date();
  const old = new Date(now.getTime() - 25 * 60 * 60 * 1000);
  const orphan = `sources/${user.id}/${crypto.randomUUID()}`;
  const used = `sources/${user.id}/${crypto.randomUUID()}`;
  const fresh = `sources/${user.id}/${crypto.randomUUID()}`;
  const foreign = `elsewhere/${crypto.randomUUID()}`;
  for (const [key, uploaded] of [[orphan, old], [used, old], [fresh, now], [foreign, old]] as const) {
    files.objects.set(key, { bytes: new Uint8Array([1]), contentType: "", uploaded });
  }
  await pg.query(
    "INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, object_key) VALUES (gen_random_uuid(), $1, 'cv.pdf', 'application/pdf', 1, 'x', 'p', $2)",
    [user.id, used]);
  assert.equal(await sweepOrphans(pg.query, { files }, now), 1);
  // Only the orphan is checked by count: a purge running in a parallel test file may already have taken it off the queue.
  const queued = await pg.query("SELECT object_key FROM file_purges WHERE object_key = ANY($1::text[])", [[used, fresh, foreign]]);
  assert.equal(queued.rows.length, 0);
  assert.equal((await pg.query("SELECT after_key FROM storage_sweeps WHERE bucket = 'files'")).rows[0]?.after_key, "", "the whole bucket fit in one run");
});
