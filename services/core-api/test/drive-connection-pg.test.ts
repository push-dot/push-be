// Drive disconnect removes the connection, picks, imported sources and their rag_nodes.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { bytesToBase64, encryptAes, masterKey } from "../src/crypto.ts";
import { storeImportedSource } from "../src/imported-sources.ts";
import { fakeGoogle } from "../test-support/fake-google.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";
const MASTER = "drive-connection-pg-master";
const FILE = "file123";
const VECTOR = "[" + Array.from({ length: 1024 }, () => "0").join(",") + "]";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

test("disconnect deletes the connection, picked files, imported sources and rag_nodes", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const key = await masterKey(MASTER);
  const access = await encryptAes(key, "access-token", user.id, "google");
  const refresh = await encryptAes(key, "refresh-token", user.id, "google");
  await db.pg.query(
    `INSERT INTO google_drive_connections
       (user_id, access_ciphertext, access_nonce, refresh_ciphertext, refresh_nonce, token_expires_at, needs_reauth, created_at, updated_at)
     VALUES ($1::uuid, decode($2, 'base64'), decode($3, 'base64'), decode($4, 'base64'), decode($5, 'base64'), now() + interval '1 hour', false, now(), now())`,
    [user.id, bytesToBase64(access.ciphertext), bytesToBase64(access.nonce), bytesToBase64(refresh.ciphertext), bytesToBase64(refresh.nonce)]);
  await db.pg.query(
    `INSERT INTO google_drive_files (user_id, file_id, name, mime_type, status, picked_at, updated_at)
     VALUES ($1::uuid, $2, '이력서', 'text/plain', 'READY', now(), now())`,
    [user.id, FILE]);
  const sourceId = await storeImportedSource(db.pg.query, {
    userId: user.id,
    provider: "GOOGLE_DRIVE",
    externalId: FILE,
    title: "이력서",
    text: "원격 근무 경험",
    url: null,
    now: new Date("2026-12-19T00:00:00Z"),
  });
  await db.pg.query(
    `INSERT INTO rag_nodes (id, user_id, source_type, source_id, seq, text, embedding, embedding_model)
     VALUES ($1::uuid, $2::uuid, 'source', $3::uuid, 0, '원격 근무 경험', $4::vector, 'test-model')`,
    [crypto.randomUUID(), user.id, sourceId, VECTOR]);

  const google = fakeGoogle();
  const res = await db.call(user, "DELETE", "/integrations/drive", undefined, { fetch: google.fetch }, {
    env: {
      GOOGLE_DRIVE_ENABLED: "true",
      GOOGLE_CLIENT_ID: "client",
      GOOGLE_CLIENT_SECRET: "secret",
      TOKEN_ENCRYPTION_KEY: MASTER,
    },
  });
  assert.equal(res.status, 204);
  const revoke = google.requests.find((request) => request.url.includes("/revoke"));
  assert.ok(revoke);
  assert.equal(new URLSearchParams(revoke.body).get("token"), "refresh-token");

  const count = async (sql: string, params: Array<unknown> = [user.id]): Promise<number> =>
    Number((await db!.pg.query(sql, params)).rows[0]?.n);
  assert.equal(
    await count("SELECT count(*)::int AS n FROM google_drive_connections WHERE user_id = $1::uuid"),
    0);
  assert.equal(
    await count("SELECT count(*)::int AS n FROM google_drive_files WHERE user_id = $1::uuid"),
    0);
  assert.equal(
    await count("SELECT count(*)::int AS n FROM sources WHERE user_id = $1::uuid AND origin = 'GOOGLE_DRIVE'"),
    0);
  assert.equal(
    await count("SELECT count(*)::int AS n FROM rag_nodes WHERE user_id = $1::uuid AND source_id = $2::uuid", [user.id, sourceId]),
    0,
    "the source delete trigger removes its RAG nodes");

  await db.pg.query("DELETE FROM users WHERE id = $1::uuid", [user.id]);
});

test("the Bot lists and reads a picked Drive file as the user", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const key = await masterKey(MASTER);
  const access = await encryptAes(key, "access-token", user.id, "google");
  await db.pg.query(
    `INSERT INTO google_drive_connections (user_id, access_ciphertext, access_nonce, token_expires_at, needs_reauth, created_at, updated_at)
     VALUES ($1::uuid, decode($2, 'base64'), decode($3, 'base64'), now() + interval '1 hour', false, now(), now())`,
    [user.id, bytesToBase64(access.ciphertext), bytesToBase64(access.nonce)]);
  await db.pg.query(
    `INSERT INTO google_drive_files (user_id, file_id, name, mime_type, status, picked_at, updated_at)
     VALUES ($1::uuid, $2, '이력서', 'text/plain', 'READY', now(), now())`, [user.id, FILE]);
  const drive: typeof fetch = async (input) => new URL(input instanceof Request ? input.url : String(input)).searchParams.get("alt") === "media"
    ? new Response("원격 근무 경험", { headers: { "content-type": "text/plain" } })
    : Response.json({ id: FILE, name: "이력서", mimeType: "text/plain", size: "20" });
  // The headers of the AI service, so the calls go through the act-as allow-list.
  const asBot = {
    env: {
      GOOGLE_DRIVE_ENABLED: "true", GOOGLE_CLIENT_ID: "client", GOOGLE_CLIENT_SECRET: "secret",
      TOKEN_ENCRYPTION_KEY: MASTER, INTERNAL_API_SECRET: "internal-secret",
    },
    headers: { "x-push-internal-secret": "internal-secret", "x-push-act-as": user.id },
  };
  const listed = await db.call(user, "GET", "/integrations/drive", undefined, { fetch: drive }, asBot);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.match(JSON.stringify(listed.data.files), new RegExp(`"id":"${FILE}".*"status":"READY"`));

  const early = await db.call(user, "POST", "/integrations/drive/import", { fileId: FILE }, { fetch: drive }, asBot);
  assert.equal(early.error?.code, "CONNECTION_CONSENT_REQUIRED");
  await db.pg.query(
    `INSERT INTO connection_consents (id, user_id, service, version, language, agreed_at) VALUES (gen_random_uuid(), $1::uuid, 'drive', '1.0', 'ko', now())`, [user.id]);
  const read = await db.call(user, "POST", "/integrations/drive/import", { fileId: FILE }, { fetch: drive }, asBot);
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.equal(read.data.text, "원격 근무 경험");

  await db.pg.query("DELETE FROM users WHERE id = $1::uuid", [user.id]);
});

const DRIVE_ENV = { GOOGLE_DRIVE_ENABLED: "true", GOOGLE_CLIENT_ID: "client", GOOGLE_CLIENT_SECRET: "secret", TOKEN_ENCRYPTION_KEY: MASTER };

test("removing one picked file deletes its source and rag_nodes and leaves the other file", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const sourceOf = async (fileId: string): Promise<string> => {
    await db!.pg.query(
      `INSERT INTO google_drive_files (user_id, file_id, name, mime_type, status, picked_at, updated_at)
       VALUES ($1::uuid, $2, '이력서', 'text/plain', 'READY', now(), now())`, [user.id, fileId]);
    const id = await storeImportedSource(db!.pg.query, {
      userId: user.id, provider: "GOOGLE_DRIVE", externalId: fileId, title: "이력서", text: "원격 근무 경험", url: null,
      now: new Date("2026-12-19T00:00:00Z"),
    });
    await db!.pg.query(
      `INSERT INTO rag_nodes (id, user_id, source_type, source_id, seq, text, embedding, embedding_model)
       VALUES ($1::uuid, $2::uuid, 'source', $3::uuid, 0, '원격 근무 경험', $4::vector, 'test-model')`,
      [crypto.randomUUID(), user.id, id, VECTOR]);
    return id;
  };
  const removed = await sourceOf("removed1");
  const kept = await sourceOf("kept1");

  const res = await db.call(user, "DELETE", "/integrations/drive/files/removed1", undefined, {}, { env: DRIVE_ENV });
  assert.equal(res.status, 204);
  const left = async (sql: string): Promise<Array<unknown>> => (await db!.pg.query(sql, [user.id])).rows.map((row) => row.v);
  assert.deepEqual(await left("SELECT file_id AS v FROM google_drive_files WHERE user_id = $1::uuid"), ["kept1"]);
  assert.deepEqual(await left("SELECT id::text AS v FROM sources WHERE user_id = $1::uuid"), [kept]);
  assert.deepEqual(await left("SELECT source_id::text AS v FROM rag_nodes WHERE user_id = $1::uuid"), [kept]);
  assert.notEqual(removed, kept);

  await db.pg.query("DELETE FROM users WHERE id = $1::uuid", [user.id]);
});

test("disconnect with an unreadable token still deletes the connection and calls no provider", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  await db.pg.query(
    `INSERT INTO google_drive_connections (user_id, access_ciphertext, access_nonce, token_expires_at, needs_reauth, created_at, updated_at)
     VALUES ($1::uuid, decode('AA==', 'base64'), decode('AA==', 'base64'), now(), false, now(), now())`, [user.id]);
  const google = fakeGoogle();
  const res = await db.call(user, "DELETE", "/integrations/drive", undefined, { fetch: google.fetch }, { env: DRIVE_ENV });
  assert.equal(res.status, 204);
  assert.equal(google.requests.length, 0);
  assert.equal((await db.pg.query("SELECT 1 FROM google_drive_connections WHERE user_id = $1::uuid", [user.id])).rows.length, 0);
  await db.pg.query("DELETE FROM users WHERE id = $1::uuid", [user.id]);
});
