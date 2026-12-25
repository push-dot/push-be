import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { masterKey } from "../src/crypto.ts";
import { GITHUB_USER_PURPOSE } from "../src/github-user.ts";
import { retryRevocations } from "../src/oauth-revocations.ts";
import { seal } from "../src/token-seal.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";
const MASTER = "consent-pg-master";
const ENV = {
  TOKEN_ENCRYPTION_KEY: MASTER, OAUTH_CALLBACK_ORIGIN: "https://core.example",
  GOOGLE_CLIENT_ID: "c", GOOGLE_CLIENT_SECRET: "s", GOOGLE_CALENDAR_ENABLED: "true", GOOGLE_DRIVE_ENABLED: "true",
  NOTION_ENABLED: "true", NOTION_CLIENT_ID: "n", NOTION_CLIENT_SECRET: "s", GITHUB_APP_CLIENT_ID: "g", GITHUB_APP_CLIENT_SECRET: "s",
};
const AGREE = { version: "1.0", language: "ko" };

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const ok: typeof fetch = async () => new Response("{}", { status: 200 });
const later = (hours: number): Date => new Date(Date.now() + hours * 3_600_000);

const count = async (pg: BotsPg["pg"], sql: string, params: Array<unknown>): Promise<number> =>
  Number((await pg.query(sql, params)).rows[0]?.n);

/** A user with every service connected, one imported row of each, and one own calendar event and file. */
const connected = async (at: BotsPg): Promise<Person> => {
  const user = await at.person("PRO");
  const key = await masterKey(MASTER);
  const token = async (purpose: string) => { const sealed = await seal(key, `${purpose}-token`, user.id, purpose); return [user.id, sealed.ct, sealed.nonce]; };
  for (const table of ["google_integrations", "google_drive_connections"]) {
    await at.pg.query(
      `INSERT INTO ${table} (user_id, access_ciphertext, access_nonce, refresh_ciphertext, refresh_nonce)
       VALUES ($1::uuid, decode($2, 'base64'), decode($3, 'base64'), decode($2, 'base64'), decode($3, 'base64'))`, await token("google"));
  }
  await at.pg.query(
    `INSERT INTO notion_connections (user_id, workspace_id, notion_bot_id, access_ciphertext, access_nonce, created_at)
     VALUES ($1::uuid, 'workspace', 'bot', decode($2, 'base64'), decode($3, 'base64'), now())`, await token("notion"));
  await at.pg.query(
    `INSERT INTO github_user_tokens (user_id, access_ciphertext, access_nonce, refresh_ciphertext, refresh_nonce)
     VALUES ($1::uuid, decode($2, 'base64'), decode($3, 'base64'), decode($2, 'base64'), decode($3, 'base64'))`, await token(GITHUB_USER_PURPOSE));
  for (const origin of ["GOOGLE_DRIVE", "NOTION", "UPLOAD"]) {
    await at.pg.query(
      `INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, status, origin, created_at, ocr_text, text_quality)
       VALUES (gen_random_uuid(), $1::uuid, 'f', 'text/plain', 1, $2, $2, 'STORED', $2, now(), 'text', 'READABLE')`, [user.id, origin]);
  }
  for (const source of ["GOOGLE", "PUSH"]) {
    await at.pg.query(
      `INSERT INTO calendar_events (id, user_id, type, title, starts_at, ends_at, source, external_id)
       VALUES (gen_random_uuid(), $1::uuid, 'CUSTOM', 'e', now() + interval '1 day', now() + interval '2 days', $2, $2)`, [user.id, source]);
  }
  return user;
};

test("no connection starts without the agreement, and the agreement keeps its first time and language", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const connect = () => db!.call(user, "GET", `/integrations/notion/connect?${new URLSearchParams({ redirectUri: "push://integrations/notion/callback", codeChallenge: "x".repeat(43) })}`, undefined, {}, { env: ENV });
  const refused = await connect();
  assert.equal(refused.status, 403);
  assert.equal(refused.error?.code, "CONNECTION_CONSENT_REQUIRED");
  assert.deepEqual(refused.error?.details, { service: "notion", version: "1.0" });
  assert.equal((await db.call(user, "PUT", "/me/consents/connections/notion", { version: "0.9", language: "ko" })).status, 400);
  assert.equal((await db.call(user, "PUT", "/me/consents/connections/notion", { version: "1.0", language: "ja" })).status, 400);
  const first = await db.call(user, "PUT", "/me/consents/connections/notion", AGREE);
  assert.equal(first.status, 200);
  const again = await db.call(user, "PUT", "/me/consents/connections/notion", { version: "1.0", language: "en" });
  assert.deepEqual(again.data, first.data);
  assert.equal((await connect()).status, 200);
  const status = await db.call(user, "GET", "/integrations/drive", undefined, {}, { env: ENV });
  assert.equal(status.data.consentRequired, true, "another service needs its own agreement");
});

test("the Bot reads imported material only under its own agreement, and what the user made always", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await connected(db);
  const readable = async (): Promise<Array<string>> => (await db!.pg.query(
    `SELECT origin FROM sources WHERE user_id = $1::uuid AND connection_consented(user_id, origin)
     UNION ALL SELECT source FROM calendar_events WHERE user_id = $1::uuid AND connection_consented(user_id, source) ORDER BY 1`,
    [user.id])).rows.map((row) => String(row.origin));
  assert.deepEqual(await readable(), ["PUSH", "UPLOAD"]);
  await db.call(user, "PUT", "/me/consents/connections/calendar", AGREE);
  assert.deepEqual(await readable(), ["GOOGLE", "PUSH", "UPLOAD"]);
  await db.call(user, "PUT", "/me/consents/connections/drive", AGREE);
  await db.call(user, "PUT", "/me/consents/connections/notion", AGREE);
  assert.deepEqual(await readable(), ["GOOGLE", "GOOGLE_DRIVE", "NOTION", "PUSH", "UPLOAD"]);
});

test("disconnecting withdraws the agreement and keeps its record", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await connected(db);
  await db.call(user, "PUT", "/me/consents/connections/notion", AGREE);
  assert.equal((await db.call(user, "DELETE", "/integrations/notion", undefined, { fetch: ok }, { env: ENV })).status, 204);
  const status = await db.call(user, "GET", "/integrations/notion", undefined, {}, { env: ENV });
  assert.equal(status.data.consentRequired, true);
  assert.equal(await count(db.pg, "SELECT count(*)::int AS n FROM connection_consents WHERE user_id = $1::uuid AND withdrawn_at IS NOT NULL", [user.id]), 1);
});

test("disconnect without a connection ends the agreement", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const services = ["calendar", "drive", "notion"];
  for (const service of services) {
    const user = await db.person("PRO");
    for (const each of services) {await db.call(user, "PUT", `/me/consents/connections/${each}`, AGREE);}
    assert.equal((await db.call(user, "DELETE", `/integrations/${service === "calendar" ? "google" : service}`, undefined, { fetch: ok }, { env: ENV })).status, 204);
    const rows = await db.pg.query(
      "SELECT service, withdrawn_at IS NOT NULL AS withdrawn FROM connection_consents WHERE user_id = $1::uuid ORDER BY service", [user.id]);
    assert.deepEqual(rows.rows, services.map((each) => ({ service: each, withdrawn: each === service })), service);
  }
});

test("deleting the account removes every connection at once although no service answers, and ends the grants later", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await connected(db);
  for (const service of ["calendar", "drive", "notion"]) {await db.call(user, "PUT", `/me/consents/connections/${service}`, AGREE);}
  const calls: Array<string> = [];
  const down: typeof fetch = async (input) => { calls.push(String(input)); throw new Error("no answer"); };
  assert.equal((await db.call(user, "DELETE", "/me", undefined, { fetch: down }, { env: ENV })).status, 204);
  assert.deepEqual(calls, [], "the deletion waits for no service");
  for (const table of ["google_integrations", "google_drive_connections", "notion_connections", "github_user_tokens"]) {
    assert.equal(await count(db.pg, `SELECT count(*)::int AS n FROM ${table} WHERE user_id = $1::uuid`, [user.id]), 0, table);
  }
  assert.equal(await count(db.pg, "SELECT count(*)::int AS n FROM sources WHERE user_id = $1::uuid AND origin <> 'UPLOAD'", [user.id]), 0);
  assert.equal(await count(db.pg, "SELECT count(*)::int AS n FROM sources WHERE user_id = $1::uuid", [user.id]), 1, "an uploaded file waits for the 30 days");
  assert.equal(await count(db.pg, "SELECT count(*)::int AS n FROM calendar_events WHERE user_id = $1::uuid AND source = 'GOOGLE'", [user.id]), 0);
  const queued = () => count(db!.pg, "SELECT count(*)::int AS n FROM oauth_revocations WHERE user_id = $1::uuid", [user.id]);
  assert.equal(await queued(), 4);

  // Only this user's rows are due, whatever else the shared database holds.
  const mine: typeof db.pg.query = (sql, params = []) => db!.pg.query(sql.replace("WHERE next_attempt_at <= $1", `WHERE user_id = '${user.id}' AND next_attempt_at <= $1`), params);
  await retryRevocations({ query: mine, fetch: down }, ENV, later(1));
  assert.equal(await queued(), 4, "no answer keeps the tokens for the next try");
  const hosts = new Set<string>();
  const up: typeof fetch = async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    hosts.add(url.hostname);
    return new Response(url.hostname === "api.github.com" ? null : "{}", { status: url.hostname === "api.github.com" ? 204 : 200 });
  };
  await retryRevocations({ query: mine, fetch: up }, ENV, later(3));
  assert.equal(await queued(), 0, "a token is deleted once its grant is ended");
  assert.deepEqual([...hosts].sort(), ["api.github.com", "api.notion.com", "oauth2.googleapis.com"]);
});

test("after the 30 days no row of a connected service is left, a token that was never revoked included", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await connected(db);
  await db.call(user, "PUT", "/me/consents/connections/drive", AGREE);
  assert.equal((await db.call(user, "DELETE", "/me", undefined, {}, { env: ENV })).status, 204);
  await db.pg.query("DELETE FROM users WHERE id = $1::uuid", [user.id]);
  for (const table of ["oauth_revocations", "connection_consents", "github_installations", "google_drive_files", "notion_page_selections", "sources", "calendar_events"]) {
    assert.equal(await count(db.pg, `SELECT count(*)::int AS n FROM ${table} WHERE user_id = $1::uuid`, [user.id]), 0, table);
  }
});

const rowsLeft = async (user: Person, table: string): Promise<number> =>
  count(db!.pg, `SELECT count(*)::int AS n FROM ${table} WHERE user_id = $1::uuid`, [user.id]);
const disconnect = (user: Person, service: "google" | "drive", fetchImpl: typeof fetch) =>
  db!.call(user, "DELETE", `/integrations/${service}`, undefined, { fetch: fetchImpl }, { env: ENV });

/** A code as the callback leaves it: the sealed tokens, redeemable with the verifier. */
const codeFor = async (user: Person, purpose: "google" | "google_drive", verifier: string): Promise<string> => {
  const sealed = await seal(await masterKey(MASTER), JSON.stringify({ accessToken: "a", refreshToken: "r" }), user.id, purpose);
  const code = crypto.randomUUID();
  const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
  await db!.pg.query(
    "INSERT INTO integration_codes (code, user_id, code_challenge, payload, expires_at, created_at) VALUES ($1, $2, $3, $4::jsonb, now() + interval '5 minutes', now())",
    [code, user.id, challenge, JSON.stringify({ ciphertext: sealed.ct, nonce: sealed.nonce })]);
  return code;
};

test("a redeemed code keeps no token, and cannot be redeemed again", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const verifier = "v".repeat(43);
  const cases = [
    { service: "calendar", purpose: "google", path: "/integrations/google/complete", field: "integrationCode" },
    { service: "drive", purpose: "google_drive", path: "/integrations/drive/exchange", field: "code" },
  ] as const;
  for (const { service, purpose, path, field } of cases) {
    await db.call(user, "PUT", `/me/consents/connections/${service}`, AGREE);
    const code = await codeFor(user, purpose, verifier);
    const redeem = () => db!.call(user, "POST", path, { [field]: code, codeVerifier: verifier }, { fetch: ok }, { env: ENV });
    assert.equal((await redeem()).status, 200, service);
    const stored: object | undefined = (await db.pg.query("SELECT payload, used_at IS NOT NULL AS used FROM integration_codes WHERE code = $1", [code])).rows[0];
    assert.deepEqual({ ...stored }, { payload: {}, used: true }, service);
    const again = await redeem();
    assert.deepEqual([again.status, again.error?.code], [401, "UNAUTHENTICATED"], service);
  }
});

/** A user with Calendar and Drive, and a code of each still stored. */
const bothGoogle = async (): Promise<Person> => {
  const user = await connected(db!);
  await codeFor(user, "google", "x");
  await codeFor(user, "google_drive", "x");
  return user;
};

test("Calendar, then Drive: no code, connection or waiting revocation is left", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await bothGoogle();
  const asked: Array<string> = [];
  const google: typeof fetch = async (_input, init) => {
    asked.push(new URLSearchParams(String(init?.body)).get("token") ?? "");
    return new Response("{}", { status: 200 });
  };
  assert.equal((await disconnect(user, "google", google)).status, 204);
  assert.equal(await rowsLeft(user, "integration_codes"), 0);
  assert.equal((await disconnect(user, "drive", google)).status, 204);
  for (const table of ["integration_codes", "oauth_revocations", "google_integrations", "google_drive_connections"]) {
    assert.equal(await rowsLeft(user, table), 0, table);
  }
  assert.deepEqual(asked, ["google-token", "google-token"]);
});

test("Drive, then Calendar, ends the older grant too, and with waitUntil the answer does not wait for it", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await bothGoogle();
  assert.equal((await disconnect(user, "drive", ok)).status, 204);
  assert.equal(await rowsLeft(user, "integration_codes"), 0);
  const later_: Array<Promise<unknown>> = [];
  let calls = 0;
  let release: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const google: typeof fetch = async () => {
    calls += 1;
    // The first call is the own token; the older one is answered only after the response.
    if (calls > 1) {await held;}
    return new Response("{}", { status: 200 });
  };
  const res = await db.call(user, "DELETE", "/integrations/google", undefined, { fetch: google, waitUntil: (work) => { later_.push(work); } }, { env: ENV });
  assert.equal(res.status, 204);
  assert.equal(await rowsLeft(user, "oauth_revocations"), 1);
  release!();
  await Promise.all(later_);
  assert.equal(await rowsLeft(user, "oauth_revocations"), 0);
});

const broken: typeof fetch = async () => new Response("{}", { status: 500 });

test("a Google that answers 500 does not fail the disconnect, and both grants wait", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await bothGoogle();
  assert.equal((await disconnect(user, "google", broken)).status, 204);
  assert.equal((await disconnect(user, "drive", broken)).status, 204);
  const waiting = await db.pg.query("SELECT attempts, next_attempt_at > now() AS later FROM oauth_revocations WHERE user_id = $1::uuid ORDER BY created_at", [user.id]);
  assert.deepEqual(waiting.rows.map((row) => ({ ...row })), [{ attempts: 1, later: true }, { attempts: 0, later: true }]);
});

test("Calendar disconnected while Drive stays: the grant waits and Drive keeps working", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await bothGoogle();
  const calls: Array<string> = [];
  const google: typeof fetch = async (input) => { calls.push(String(input)); return new Response("{}", { status: 200 }); };
  assert.equal((await disconnect(user, "google", google)).status, 204);
  assert.deepEqual(calls, []);
  assert.equal(await rowsLeft(user, "oauth_revocations"), 1);
  assert.equal(await rowsLeft(user, "google_drive_connections"), 1);
  await db.call(user, "PUT", "/me/consents/connections/drive", AGREE);
  const status = await db.call(user, "GET", "/integrations/drive", undefined, {}, { env: ENV });
  assert.deepEqual([status.data.connected, status.data.needsReauth], [true, false]);
});

test("disconnecting with nothing connected removes the codes of a connection still being made", async (t) => {
  if (!db) {return t.skip(SKIP);}
  for (const service of ["google", "drive"] as const) {
    const user = await db.person("PRO");
    await codeFor(user, "google", "x");
    assert.equal((await disconnect(user, service, ok)).status, 204);
    assert.equal(await rowsLeft(user, "integration_codes"), 0, service);
  }
});
