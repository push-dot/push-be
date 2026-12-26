// When a sign-in or a refresh gives no session, on a migrated Postgres (BILLING_PG_URL), through the whole request path.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { pkceChallenge } from "../src/crypto.ts";
import type { Query } from "../src/db.ts";
import type { CoreEnv } from "../src/handler.ts";
import { sha256Hex } from "../src/http.ts";
import { liveApi } from "../test-support/live-api.ts";
import type { LiveApi } from "../test-support/live-api.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };
const ENV: CoreEnv = { APP_ENV: "production", AI_SHARED_SECRET: "test-secret" };
const VERIFIER = "session-verifier-0123456789abcdef";

let api: LiveApi | undefined;
before(async () => { if (URL_) {api = await liveApi(URL_, ENV);} });
after(async () => { await api?.pg.close(); });

const run = (sql: string, params: Array<unknown> = []) => api!.run(sql, params);
const person = async (provider = "test", subject: string = randomUUID(), employer = false): Promise<string> => {
  const id = randomUUID();
  await run("INSERT INTO users (id, provider, provider_subject, display_name, is_employer, email) VALUES ($1,$2,$3,'p',$4,$5)",
    [id, provider, subject, employer, `${id}@sessions.example`]);
  return id;
};

const exchangeCode = async (subject: string, accountType: "PERSONAL" | "EMPLOYER"): Promise<string> => {
  const code = randomUUID();
  await run("INSERT INTO exchange_codes (code, code_challenge, expires_at, provider, provider_subject, email, email_verified, display_name, account_type) VALUES ($1,$2, now() + interval '1 minute', 'google', $3, $4, true, 'p', $5)",
    [code, await pkceChallenge(VERIFIER), subject, `${randomUUID()}@sessions.example`, accountType]);
  return code;
};
const sessionsOf = async (user: string): Promise<number> => (await run("SELECT id FROM refresh_tokens WHERE user_id = $1", [user])).length;

test("two exchanges of one code at the same moment make one session", SKIP, async () => {
  const subject = randomUUID();
  const user = await person("google", subject);
  const code = await exchangeCode(subject, "PERSONAL");
  // Both have read the unused code before either marks it.
  let arrived = 0;
  const held = { open: (): void => {} };
  const both = new Promise<void>((resolve) => { held.open = resolve; });
  const query: Query = async (sql, params) => {
    if (sql.startsWith("UPDATE exchange_codes SET used_at")) {
      arrived += 1;
      if (arrived === 2) {held.open();}
      await both;
    }
    return sql.includes("rate_limits") ? { rows: [{ hits: 1 }], rowCount: 1 } : api!.pg.query(sql, params);
  };
  const exchange = () => api!.call("POST", "/auth/exchange", { body: { code, codeVerifier: VERIFIER }, deps: { query } });
  const answers = await Promise.all([exchange(), exchange()]);
  assert.deepEqual([Math.min(answers[0].status, answers[1].status), Math.max(answers[0].status, answers[1].status)], [200, 401]);
  assert.equal(await sessionsOf(user), 1);
});

const refresh = async (token: string) => {
  const reply = await api!.call("POST", "/auth/refresh", { body: { refreshToken: token } });
  return [reply.status, reply.code];
};
const tokenRows = (user: string) => run("SELECT id, revoked_at, revoked_reason, repeats FROM refresh_tokens WHERE user_id = $1 ORDER BY id", [user]);
const markDeleted = (user: string) => run("UPDATE users SET deletion_requested_at = now() WHERE id = $1", [user]);

test("an expired refresh token gives no session", SKIP, async () => {
  const user = await person();
  const { refresh: token, refreshId } = await api!.session(user);
  await run("UPDATE refresh_tokens SET expires_at = now() - interval '1 second' WHERE id = $1", [refreshId]);
  assert.deepEqual(await refresh(token), [401, "REFRESH_EXPIRED"]);
  assert.equal(await sessionsOf(user), 1);
});

test("an account that waits for deletion rotates no token", SKIP, async () => {
  const user = await person();
  const { refresh: token } = await api!.session(user);
  // A token that the deletion did not end, as one written beside it would be.
  await markDeleted(user);
  const before_ = await tokenRows(user);
  assert.deepEqual(await refresh(token), [401, "REFRESH_REVOKED"]);
  assert.deepEqual(await tokenRows(user), before_);
});

test("a repeated refresh after the deletion gives no new pair", SKIP, async () => {
  const user = await person();
  const { refresh: token } = await api!.session(user);
  assert.deepEqual(await refresh(token), [200, undefined]);
  await markDeleted(user);
  assert.deepEqual(await refresh(token), [401, "SESSION_REPLACED"]);
  const after_ = await tokenRows(user);
  assert.equal(after_.length, 2);
  assert.deepEqual(after_.map((row) => Number(row.repeats)), [0, 0]);
});

test("a signup link is no password reset link", SKIP, async () => {
  const token = randomUUID();
  const signup = randomUUID();
  await run("INSERT INTO email_signups (id, email, is_employer, display_name) VALUES ($1,$2,true,'p')", [signup, `${signup}@sessions.example`]);
  await run("INSERT INTO email_tokens (id, signup_id, kind, token_hash, expires_at) VALUES ($1,$2,'VERIFY',$3, now() + interval '1 hour')", [randomUUID(), signup, await sha256Hex(token)]);
  const looked = await api!.call("GET", `/auth/email/password-reset/${token}`);
  const set = await api!.call("POST", "/auth/email/password-reset/confirm", { body: { token, password: "a-long-password-1" } });
  assert.deepEqual([looked.status, looked.code, set.status, set.code], [401, "UNAUTHENTICATED", 401, "UNAUTHENTICATED"]);
  assert.equal((await run("SELECT used_at FROM email_tokens WHERE signup_id = $1", [signup]))[0]?.used_at, null);
});

for (const [has, wants] of [["PERSONAL", "EMPLOYER"], ["EMPLOYER", "PERSONAL"]] as const) {
  test(`the provider login of a ${has} account does not sign in as ${wants}`, SKIP, async () => {
    const subject = randomUUID();
    const user = await person("google", subject, has === "EMPLOYER");
    const reply = await api!.call("POST", "/auth/exchange", { body: { code: await exchangeCode(subject, wants), codeVerifier: VERIFIER } });
    assert.deepEqual([reply.status, reply.code], [409, "EMAIL_TAKEN"]);
    assert.equal(await sessionsOf(user), 0);
  });
}
