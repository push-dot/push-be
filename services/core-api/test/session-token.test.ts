import assert from "node:assert/strict";
import { test } from "node:test";

import { isJsonObject } from "../src/json.ts";
import type { JsonObject } from "../src/json.ts";
import {
  SESSION_TOKEN_TTL_MS,
  SESSION_TOKEN_TTL_S,
  SessionTokenError,
  issueSessionToken,
  renewOnHeartbeat,
  renewSessionToken,
  verifySessionToken,
} from "../src/vault/session-token.ts";

const SECRET = "session-secret-0123456789";
const OTHER = "other-secret-9876543210";
const USER = "11111111-1111-4111-8111-111111111111";
const SESSION = "22222222-2222-4222-8222-222222222222";
const NOW = new Date("2026-12-19T00:00:00Z");

const payloadOf = (token: string): JsonObject => {
  const parsed: unknown = JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString("utf8"));
  assert.ok(isJsonObject(parsed));
  return parsed;
};

const b64url = (text: string): string => Buffer.from(text).toString("base64url");

const sign = async (body: string, secret: string): Promise<string> => {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return `${body}.${Buffer.from(sig).toString("base64url")}`;
};

const rejects = async (promise: Promise<unknown>, code: string): Promise<void> => {
  await assert.rejects(promise, (error: unknown) => error instanceof SessionTokenError && error.code === code);
};

test("a session token binds user, session, kid and a 15 minute expiry", async () => {
  const token = await issueSessionToken({ userId: USER, sessionId: SESSION, kid: "v1", secret: SECRET, now: NOW });
  const payload = payloadOf(token);
  assert.equal(payload.user_id, USER);
  assert.equal(payload.session_id, SESSION);
  assert.equal(payload.kid, "v1");
  assert.equal(payload.exp, Math.floor(NOW.getTime() / 1000) + SESSION_TOKEN_TTL_S);
  assert.equal(SESSION_TOKEN_TTL_MS, 900_000);

  const claims = await verifySessionToken(token, SECRET, NOW);
  assert.equal(claims.userId, USER);
  assert.equal(claims.sessionId, SESSION);
  assert.equal(claims.kid, "v1");
  assert.equal(claims.expiresAt, NOW.getTime() + SESSION_TOKEN_TTL_MS);
});

test("a token is refused when it is tampered, signed by another key, or has no expiry", async () => {
  const token = await issueSessionToken({ userId: USER, sessionId: SESSION, kid: "v1", secret: SECRET, now: NOW });
  const [body, signature] = token.split(".");
  await rejects(verifySessionToken(`${body}.${signature.slice(0, -2)}xx`, SECRET, NOW), "BAD_SIGNATURE");
  await rejects(verifySessionToken(token, OTHER, NOW), "BAD_SIGNATURE");
  const forged = await sign(b64url(JSON.stringify({ v: 1, user_id: USER, session_id: SESSION, kid: "v1" })), SECRET);
  await rejects(verifySessionToken(forged, SECRET, NOW), "MALFORMED");
  await rejects(verifySessionToken("not-a-token", SECRET, NOW), "MALFORMED");
});

test("an expired token cannot be verified or renewed", async () => {
  const token = await issueSessionToken({ userId: USER, sessionId: SESSION, kid: "v1", secret: SECRET, now: NOW });
  const later = new Date(NOW.getTime() + SESSION_TOKEN_TTL_MS + 1);
  await rejects(verifySessionToken(token, SECRET, later), "EXPIRED");
  await rejects(renewSessionToken(token, SECRET, later), "EXPIRED");
});

test("a heartbeat renews the same user and session for another 15 minutes", async () => {
  const keys = { v1: SECRET, v2: OTHER };
  const token = await issueSessionToken({ userId: USER, sessionId: SESSION, kid: "v2", keys, now: NOW });
  const beat = new Date(NOW.getTime() + 10 * 60 * 1000);
  const renewed = await renewOnHeartbeat(token, keys, beat);
  const claims = await verifySessionToken(renewed, keys, beat);
  assert.equal(claims.userId, USER);
  assert.equal(claims.sessionId, SESSION);
  assert.equal(claims.kid, "v2");
  assert.equal(claims.expiresAt, beat.getTime() + SESSION_TOKEN_TTL_MS);
  await rejects(verifySessionToken(token, keys, new Date(NOW.getTime() + SESSION_TOKEN_TTL_MS + 1)), "EXPIRED");
});

test("an unknown kid is refused", async () => {
  const token = await issueSessionToken({ userId: USER, sessionId: SESSION, kid: "v2", secret: OTHER, now: NOW });
  await rejects(verifySessionToken(token, { v1: SECRET }, NOW), "UNKNOWN_KID");
});
test("a key list or map picks the key by the token's kid", async () => {
  const keys = [{ kid: "old", secret: "old-secret" }, { kid: "v2", secret: SECRET }];
  const token = await issueSessionToken({ userId: USER, sessionId: SESSION, kid: "v2", keys, now: NOW });
  assert.equal((await verifySessionToken(token, keys, NOW)).kid, "v2");
  assert.equal((await verifySessionToken(token, { v2: SECRET }, NOW)).userId, USER);
  await rejects(verifySessionToken(token, [keys[0]], NOW), "UNKNOWN_KID");
  await rejects(verifySessionToken(token, { old: "old-secret" }, NOW), "UNKNOWN_KID");
});

test("a token whose parts cannot be decoded is refused with a token code", async () => {
  const token = await issueSessionToken({ userId: USER, sessionId: SESSION, kid: "v1", secret: SECRET, now: NOW });
  const [body] = token.split(".");
  await rejects(verifySessionToken("bm90IGpzb24.sig", SECRET, NOW), "MALFORMED");
  await rejects(verifySessionToken(`${body}.!!!`, SECRET, NOW), "BAD_SIGNATURE");
});
