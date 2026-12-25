// Storage quota and the orphan sweep on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import type { Query } from "../src/db.ts";
import { sweepOrphans } from "../src/files.ts";
import { handle } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { companyStorageUsage, storageUsage } from "../src/upload-rules.ts";
import { MemoryBucket } from "../test-support/memory-bucket.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const uploadAs = async (userId: string, plan: string, bytes: Uint8Array<ArrayBuffer>, bucket: MemoryBucket): Promise<Response> => {
  resetLimits();
  const query: Query = async (sql, params = []) => {
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("access_tokens")) {
      return { rows: [{ id: userId, display_name: "quota", locale: "ko", plan, created_at: "2026-01-01T00:00:00Z", token_expires_at: "2099-01-01T00:00:00Z" }], rowCount: 1 };
    }
    if (sql.includes("idempotency_keys")) {
      return sql.includes("INSERT") ? { rows: [{ id: crypto.randomUUID() }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    return db!.pg.query(sql, params);
  };
  return handle(new Request("https://core.example/api/v1/sources?kind=RESUME", {
    method: "POST",
    headers: {
      authorization: "Bearer quota-test", "idempotency-key": crypto.randomUUID(),
      "content-type": "text/plain", "x-file-name": "cv.txt",
    },
    body: bytes,
  }), { APP_ENV: "production", FILES: bucket }, { query, now: () => new Date() });
};

test("a person's usage counts every kind once, however many rows share the bytes", { skip: URL_ ? false : SKIP }, async () => {
  if (!db) {throw new Error(SKIP);}
  const { pg } = db;
  const user = await db.person("PRO");
  const key = `sources/${user.id}/${crypto.randomUUID()}`;
  const source = crypto.randomUUID();
  await pg.query(
    "INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, object_key) VALUES ($1, $2, 'cv.pdf', 'application/pdf', 1000, 'x', 'p', $3)",
    [source, user.id, key]);
  // A source with no object key, and an application file copied from it.
  const legacy = crypto.randomUUID();
  await pg.query(
    "INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path) VALUES ($1, $2, 'old.pdf', 'application/pdf', 30, 'x', 'p')",
    [legacy, user.id]);
  const job = crypto.randomUUID();
  const application = crypto.randomUUID();
  await pg.query("INSERT INTO jobs (id, user_id, company, title, source_kind, source_text) VALUES ($1, $2, 'c', 't', 'TEXT', 's')", [job, user.id]);
  await pg.query("INSERT INTO applications (id, user_id, job_id, company, title, stage, applied_at) VALUES ($1, $2, $3, 'c', 't', 'APPLIED', now())", [application, user.id, job]);
  await pg.query(
    `INSERT INTO application_files (id, application_id, source_id, file_name, mime_type, size, storage_key, object_key)
     VALUES (gen_random_uuid(), $1, $2, 'cv.pdf', 'application/pdf', 1000, 'k', $3), (gen_random_uuid(), $1, $4, 'old.pdf', 'application/pdf', 30, 'k', NULL)`,
    [application, source, key, legacy]);
  await pg.query(
    "INSERT INTO material_bin (user_id, kind, id, deleted_at, snapshot) VALUES ($1, 'file', $2, now(), jsonb_build_object('object_key', $3::text, 'size', 1000))",
    [user.id, crypto.randomUUID(), key]);
  await pg.query("INSERT INTO upload_images (key, user_id, mime_type, object_key, size) VALUES ($1, $2, 'image/png', $3, 200)",
    [`${crypto.randomUUID().replaceAll("-", "")}.png`, user.id, `images/${crypto.randomUUID()}`]);
  await pg.query("INSERT INTO upload_images (key, user_id, mime_type, size) VALUES ($1, $2, 'image/png', 3)",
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

  // 1000 (shared key) + 30 (legacy source and its copy) + 200 + 3 + 500; the attachment belongs to the company.
  assert.deepEqual(await storageUsage(pg.query, user.id), { limitBytes: 1 << 30, usedBytes: 1733 });
  assert.deepEqual(await storageUsage(pg.query, boss.id), { limitBytes: 200 << 20, usedBytes: 0 });
});

test("a second identical upload stores one object and adds no used bytes", { skip: URL_ ? false : SKIP }, async () => {
  if (!db) {throw new Error(SKIP);}
  const { pg } = db;
  const user = await db.person("PRO");
  const bucket = new MemoryBucket();
  const bytes = new TextEncoder().encode("identical resume bytes");
  assert.equal((await uploadAs(user.id, "PRO", bytes, bucket)).status, 201);
  const afterFirst = await storageUsage(pg.query, user.id);
  assert.equal((await uploadAs(user.id, "PRO", bytes, bucket)).status, 201);
  const afterSecond = await storageUsage(pg.query, user.id);
  assert.equal(afterFirst.usedBytes, bytes.length);
  assert.equal(afterSecond.usedBytes, afterFirst.usedBytes);
  assert.equal(bucket.objects.size, 1);
  const keys = (await pg.query("SELECT object_key FROM sources WHERE user_id = $1", [user.id])).rows.map((row) => String(row.object_key));
  assert.equal(new Set(keys).size, 1);
});

test("a company's pool counts its attachments once per object, and the plan sets its size", { skip: URL_ ? false : SKIP }, async () => {
  if (!db) {throw new Error(SKIP);}
  const { pg } = db;
  const boss = await db.employer(`Pool ${crypto.randomUUID()}`, `pool-${crypto.randomUUID()}@example.com`);
  const companyId = boss.companyId ?? "";
  const conv = crypto.randomUUID();
  await pg.query("INSERT INTO conversations (id, user_id, title, company_id) VALUES ($1, $2, 't', $3)", [conv, boss.id, companyId]);
  const key = `attachments/${conv}/${crypto.randomUUID()}`;
  const attach = (objectKey: string | null, size: number) => pg.query(
    "INSERT INTO conversation_attachments (id, conversation_id, company_id, file_name, mime_type, object_key, size, uploaded_by) VALUES (gen_random_uuid(), $1, $2, 'a.pdf', 'application/pdf', $3, $4, $5)",
    [conv, companyId, objectKey, size, boss.id]);
  await attach(key, 4000);
  await attach(key, 4000);
  await attach(null, 2);
  assert.deepEqual(await companyStorageUsage(pg.query, companyId), { limitBytes: 200 << 20, usedBytes: 4002 });
  await pg.query("UPDATE companies SET plan = 'BASIC' WHERE id = $1", [companyId]);
  assert.equal((await companyStorageUsage(pg.query, companyId)).limitBytes, 5 * 2 ** 30);
  assert.equal((await storageUsage(pg.query, boss.id)).usedBytes, 0, "the uploader's own quota is untouched");
});

test("the sweep queues an unreferenced object older than 7 days and leaves the rest", { skip: URL_ ? false : SKIP }, async (t) => {
  if (!db) {throw new Error(SKIP);}
  const { pg } = db;
  const user = await db.person("FREE");
  await pg.query("DELETE FROM storage_sweeps");
  const files = new MemoryBucket();
  const now = new Date();
  const old = new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000);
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
  const log = t.mock.method(console, "info", () => undefined);
  assert.equal(await sweepOrphans(pg.query, { files }, now), 1, "log mode finds the orphan");
  log.mock.restore();
  assert.equal((await pg.query("SELECT 1 FROM file_purges WHERE object_key = $1", [orphan])).rows.length, 0, "log mode queues nothing");
  assert.equal(await sweepOrphans(pg.query, { files }, now, "queue"), 1);
  // Only the orphan is checked by count: a purge running in a parallel test file may already have taken it off the queue.
  const queued = await pg.query("SELECT object_key FROM file_purges WHERE object_key = ANY($1::text[])", [[used, fresh, foreign]]);
  assert.equal(queued.rows.length, 0);
  assert.equal((await pg.query("SELECT after_key FROM storage_sweeps WHERE bucket = 'files'")).rows[0]?.after_key, "", "the whole bucket fit in one run");
});

test("6 days without a row stays, 8 days goes, and 8 days with a row in any of the tables stays", { skip: URL_ ? false : SKIP }, async (t) => {
  if (!db) {throw new Error(SKIP);}
  const { pg } = db;
  const user = await db.person("FREE");
  await pg.query("DELETE FROM storage_sweeps");
  const files = new MemoryBucket();
  const images = new MemoryBucket();
  const now = new Date();
  const put = (bucket: MemoryBucket, key: string, days: number): string => {
    bucket.objects.set(key, { bytes: new Uint8Array([1]), contentType: "", uploaded: new Date(now.getTime() - days * 24 * 60 * 60 * 1000) });
    return key;
  };
  const young = put(files, `sources/${user.id}/young`, 6);
  const lost = put(files, `sources/${user.id}/lost`, 8);
  const held = (name: string): string => put(files, `sources/${user.id}/${name}`, 8);
  const source = held("source");
  const applied = held("applied");
  const attached = held("attached");
  const made = held("made");
  const binned = held("binned");
  const image = put(images, `images/${user.id}.png`, 8);
  const conversation = crypto.randomUUID();
  const job = crypto.randomUUID();
  await pg.query("INSERT INTO jobs (id, user_id, company, title, source_kind, source_text) VALUES ($1, $2, 'Sweep Co', 'Engineer', 'TEXT', 's')", [job, user.id]);
  const application = crypto.randomUUID();
  await pg.query("INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, object_key) VALUES (gen_random_uuid(), $1, 'a', 'application/pdf', 1, 'x', 'p', $2)", [user.id, source]);
  await pg.query("INSERT INTO applications (id, user_id, job_id, company, title, stage) VALUES ($1, $2, $3, 'Sweep Co', 'Engineer', 'PREPARING')", [application, user.id, job]);
  await pg.query("INSERT INTO application_files (id, application_id, file_name, mime_type, size, storage_key, object_key) VALUES (gen_random_uuid(), $1, 'a', 'application/pdf', 1, 'db://sources/x', $2)", [application, applied]);
  await pg.query("INSERT INTO conversations (id, user_id, title) VALUES ($1, $2, 't')", [conversation, user.id]);
  const company = crypto.randomUUID();
  await pg.query("INSERT INTO companies (id, name) VALUES ($1, 'Sweep Co')", [company]);
  await pg.query("INSERT INTO conversation_attachments (id, conversation_id, company_id, file_name, mime_type, size, object_key) VALUES (gen_random_uuid(), $1, $2, 'a', 'application/pdf', 1, $3)", [conversation, company, attached]);
  await pg.query("INSERT INTO workspace_files (conversation_id, name, object_key) VALUES ($1, 'a.pdf', $2)", [conversation, made]);
  await pg.query("INSERT INTO material_bin (id, user_id, kind, deleted_at, snapshot) VALUES (gen_random_uuid(), $1, 'file', now(), jsonb_build_object('object_key', $2::text))", [user.id, binned]);
  await pg.query("INSERT INTO upload_images (key, user_id, mime_type, created_at, object_key, size) VALUES ($1, $2, 'image/png', now(), $3, 1)", [crypto.randomUUID(), user.id, image]);
  const log = t.mock.method(console, "info", () => undefined);
  assert.equal(await sweepOrphans(pg.query, { files, images }, now), 1);
  const said = String(log.mock.calls[0]?.arguments[0]);
  log.mock.restore();
  assert.ok(said.includes(lost) && !said.includes(young), said);
});
