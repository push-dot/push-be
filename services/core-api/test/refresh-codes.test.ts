import assert from "node:assert/strict";
import { test } from "node:test";

import { handle } from "../src/handler.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { readJson } from "../test-support/recorder.ts";
import type { Row } from "../test-support/recorder.ts";

const NOW = new Date("2026-10-21T00:00:00Z");
const ENV = { APP_ENV: "production", MANAGED_AI: "1" } as CoreEnv;

type Call = { sql: string; params: Array<unknown> };

const validRow = (): Row => ({
  id: "r1", user_id: "u1", expires_at: "2099-01-01T00:00:00Z", revoked_at: null, revoked_reason: null, login_at: null,
});

const revokedRow = (reason: string | null): Row => ({
  ...validRow(), revoked_at: "2026-10-20T00:00:00Z", revoked_reason: reason,
});

const refreshDeps = (row: Row | null, rotated: Array<Row> = [{ id: "r1" }]) => {
  const calls: Array<Call> = [];
  const query: Deps["query"] = async (sql, params = []) => {
    calls.push({ sql, params });
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("FROM refresh_tokens WHERE token_hash")) {return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };}
    if (sql.includes("revoked AS (UPDATE refresh_tokens")) {return { rows: [], rowCount: rotated.length };}
    if (sql.startsWith("SELECT revoked_reason")) {return { rows: [{ revoked_reason: "rotated" }], rowCount: 1 };}
    return { rows: [], rowCount: 0 };
  };
  return { calls, query };
};

const callRefresh = (query: Deps["query"]): Promise<Response> => {
  resetLimits();
  return handle(
    new Request("https://core.example/api/v1/auth/refresh", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refreshToken: "t" }),
    }),
    ENV,
    { query, now: () => NOW },
  );
};

const errorOf = async (res: Response) => (await readJson<{ error: { code: string; details: unknown } }>(res)).error;
const revokeAllCall = (calls: Array<Call>) => calls.find((call) => call.sql.includes("WITH refreshed AS (UPDATE refresh_tokens"));

test("an expired refresh token is 401 REFRESH_EXPIRED", async () => {
  const d = refreshDeps({ ...validRow(), expires_at: "2026-10-20T00:00:00Z" });
  const res = await callRefresh(d.query);
  assert.equal(res.status, 401);
  assert.equal((await errorOf(res)).code, "REFRESH_EXPIRED");
  assert.equal(revokeAllCall(d.calls), undefined);
});

test("a rotated refresh token is 401 SESSION_REPLACED and revokes every session for reuse", async () => {
  const d = refreshDeps(revokedRow("rotated"));
  const res = await callRefresh(d.query);
  assert.equal(res.status, 401);
  assert.equal((await errorOf(res)).code, "SESSION_REPLACED");
  const revoke = revokeAllCall(d.calls);
  assert.ok(revoke);
  assert.match(revoke.sql, /SET revoked_at = \$2, revoked_reason = \$3/);
  assert.equal(revoke.params[2], "reuse");
});

test("a token revoked by logout is 401 REFRESH_REVOKED without revoking every session", async () => {
  const d = refreshDeps(revokedRow("logout"));
  const res = await callRefresh(d.query);
  assert.equal(res.status, 401);
  assert.equal((await errorOf(res)).code, "REFRESH_REVOKED");
  assert.equal(revokeAllCall(d.calls), undefined);
});

test("a token revoked by password reset is 401 REFRESH_REVOKED", async () => {
  const d = refreshDeps(revokedRow("password_reset"));
  const res = await callRefresh(d.query);
  assert.equal(res.status, 401);
  assert.equal((await errorOf(res)).code, "REFRESH_REVOKED");
  assert.equal(revokeAllCall(d.calls), undefined);
});

test("a token revoked before the reason column existed is 401 REFRESH_REVOKED", async () => {
  const d = refreshDeps(revokedRow(null));
  const res = await callRefresh(d.query);
  assert.equal(res.status, 401);
  assert.equal((await errorOf(res)).code, "REFRESH_REVOKED");
  assert.equal(revokeAllCall(d.calls), undefined);
});

test("an unknown refresh token is 401 REFRESH_REVOKED", async () => {
  const d = refreshDeps(null);
  const res = await callRefresh(d.query);
  assert.equal(res.status, 401);
  assert.equal((await errorOf(res)).code, "REFRESH_REVOKED");
  assert.equal(revokeAllCall(d.calls), undefined);
});

test("losing the rotation race is 401 SESSION_REPLACED and revokes every session for reuse", async () => {
  const d = refreshDeps(validRow(), []);
  const res = await callRefresh(d.query);
  assert.equal(res.status, 401);
  assert.equal((await errorOf(res)).code, "SESSION_REPLACED");
  const revoke = revokeAllCall(d.calls);
  assert.ok(revoke);
  assert.equal(revoke.params[2], "reuse");
});

test("a refresh refusal carries no details", async () => {
  const res = await callRefresh(refreshDeps(null).query);
  assert.equal(res.status, 401);
  assert.equal((await errorOf(res)).details, null);
});