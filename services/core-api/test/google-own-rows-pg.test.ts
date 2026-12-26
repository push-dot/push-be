// Connecting and disconnecting Google, and the hourly end of grants, with two people who hold rows of the same
// kind. Real routes on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { masterKey, pkceChallenge } from "../src/crypto.ts";
import { GITHUB_USER_PURPOSE, userAccessToken } from "../src/github-user.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import { retryRevocations } from "../src/oauth-revocations.ts";
import { NEWEST_TERMS_VERSION } from "../src/terms-versions.ts";
import { seal } from "../src/token-seal.ts";
import { liveApi } from "../test-support/live-api.ts";
import type { LiveApi, Reply } from "../test-support/live-api.ts";
import { ctxFor } from "../test-support/recorder.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };
const MASTER = "own-rows-master";
const ENV: CoreEnv = {
  APP_ENV: "production", TERMS_1_4_PUBLISHED_ON: "2026-01-01", TOKEN_ENCRYPTION_KEY: MASTER, OAUTH_CALLBACK_ORIGIN: "https://core.example",
  GOOGLE_CLIENT_ID: "c", GOOGLE_CLIENT_SECRET: "s", GOOGLE_CALENDAR_ENABLED: "true", GOOGLE_CALENDAR_WATCH_ENABLED: "true",
  GITHUB_APP_CLIENT_ID: "g", GITHUB_APP_CLIENT_SECRET: "s",
};
const AGREE = { version: "1.0", language: "ko" };

let api: LiveApi;
before(async () => { if (URL_) {api = await liveApi(URL_, ENV);} });
after(async () => { await api?.pg.close(); });

const ok: typeof fetch = async () => new Response("{}", { status: 200 });
const tokens: typeof fetch = async () => Response.json({ access_token: "a", refresh_token: "r", scope: "s", expires_in: 3600 });

type Person = { id: string; token: string };
const person = async (): Promise<Person> => {
  const id = randomUUID();
  await api.run("INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1::uuid, 'test', $1::uuid::text, '사람')", [id]);
  await api.run("INSERT INTO user_consents (user_id, terms_version, age14_at, service_terms_at, privacy_at) VALUES ($1,$2,now(),now(),now())", [id, NEWEST_TERMS_VERSION]);
  return { id, token: (await api.session(id)).access };
};
const call = (who: Person, method: string, path: string, body?: unknown, deps?: Partial<Deps>): Promise<Reply> =>
  api.call(method, path, { body, token: who.token, deps });
const rows = async (sql: string, who: Person): Promise<number> => Number((await api.run(sql, [who.id]))[0].n);
const rowsOf = (table: string, who: Person): Promise<number> => rows(`SELECT count(*)::int AS n FROM ${table} WHERE user_id = $1`, who);

const sealed = async (who: Person, purpose: string, text = `${purpose}-token`) => {
  const out = await seal(await masterKey(MASTER), text, who.id, purpose);
  return [who.id, out.ct, out.nonce];
};

const integration = async (table: string, who: Person): Promise<void> => {
  await api.run(`INSERT INTO ${table} (user_id, access_ciphertext, access_nonce, refresh_ciphertext, refresh_nonce)
    VALUES ($1::uuid, decode($2, 'base64'), decode($3, 'base64'), decode($2, 'base64'), decode($3, 'base64'))`, await sealed(who, "google"));
};

const waiting = async (who: Person, provider: string, more: { attempts?: number; dueInHours?: number } = {}): Promise<string> => {
  const id = randomUUID();
  const [user, ct, nonce] = await sealed(who, provider === "github" ? GITHUB_USER_PURPOSE : provider);
  await api.run(`INSERT INTO oauth_revocations (id, user_id, provider, token_ciphertext, token_nonce, attempts, next_attempt_at)
    VALUES ($1,$2,$3,decode($4,'base64'),decode($5,'base64'),$6, now() + make_interval(hours => $7))`,
    [id, user, provider, ct, nonce, more.attempts ?? 0, more.dueInHours ?? -1]);
  return id;
};
const revocation = async (id: string) =>
  (await api.run("SELECT attempts, next_attempt_at > now() AS later FROM oauth_revocations WHERE id = $1", [id]))[0];

/** Calendar connected, with one row of everything that a disconnect removes, and a code still being redeemed. */
const calendarOf = async (who: Person): Promise<void> => {
  await integration("google_integrations", who);
  const channel = randomUUID();
  await api.run("INSERT INTO google_messages (id, user_id, external_id) VALUES ($1, $2, 'm')", [randomUUID(), who.id]);
  for (const source of ["GOOGLE", "PUSH"]) {
    await api.run("INSERT INTO calendar_events (id, user_id, type, title, starts_at, ends_at, source, external_id) VALUES ($1,$2,'CUSTOM','e', now(), now() + interval '1 hour', $3, $3)",
      [randomUUID(), who.id, source]);
  }
  await api.run("INSERT INTO google_calendar_channels (channel_id, user_id, token_hash, expires_at) VALUES ($1,$2,'h', now() + interval '1 day')", [channel, who.id]);
  await api.run("INSERT INTO calendar_changes (id, user_id, channel_id, received_at) VALUES ($1,$2,$3, now())", [randomUUID(), who.id, channel]);
  await api.run("INSERT INTO integration_codes (code, user_id, code_challenge, payload, expires_at) VALUES ($1,$2,'x','{}', now() + interval '1 minute')", [randomUUID(), who.id]);
};

const OWNED = ["google_integrations", "google_messages", "google_calendar_channels", "calendar_changes", "integration_codes"];
const ownedBy = async (who: Person): Promise<Record<string, number>> => Object.fromEntries(await Promise.all(
  [...OWNED, "calendar_events"].map(async (table): Promise<[string, number]> => [table, await rowsOf(table, who)])));
const ALL = { google_integrations: 1, google_messages: 1, google_calendar_channels: 1, calendar_changes: 1, integration_codes: 1, calendar_events: 2 };

test("a disconnect removes only this person's Google rows, and leaves their own events", skip, async () => {
  const [mine, theirs] = [await person(), await person()];
  await calendarOf(mine);
  await calendarOf(theirs);
  await integration("google_drive_connections", theirs);
  const older = await waiting(theirs, "google", { dueInHours: 5 });
  assert.equal((await call(mine, "DELETE", "/integrations/google", undefined, { fetch: ok })).status, 204);
  assert.deepEqual(await ownedBy(mine), { google_integrations: 0, google_messages: 0, google_calendar_channels: 0, calendar_changes: 0, integration_codes: 0, calendar_events: 1 });
  assert.deepEqual(await ownedBy(theirs), ALL);
  assert.equal((await revocation(older)).later, true);
});

test("with nothing connected a disconnect removes only this person's codes", skip, async () => {
  const [mine, theirs] = [await person(), await person()];
  await calendarOf(theirs);
  assert.equal((await call(mine, "DELETE", "/integrations/google", undefined, { fetch: ok })).status, 204);
  assert.equal(await rowsOf("integration_codes", theirs), 1);
});

test("the change notice speaks of this person's channel only", skip, async () => {
  const [mine, theirs] = [await person(), await person()];
  await calendarOf(theirs);
  assert.equal((await call(mine, "GET", "/integrations/google")).data.changeNotice, "OFF");
  assert.equal((await call(theirs, "GET", "/integrations/google")).data.changeNotice, "ON");
});

const VERIFIER = "v".repeat(43);
const connect = async (who: Person): Promise<Reply> => call(who, "POST", "/integrations/google/connect",
  { codeChallenge: await pkceChallenge(VERIFIER), codeChallengeMethod: "S256", redirectUri: "push://integrations/google/callback" });
/** The state of a connection this person started. */
const stateOf = async (who: Person): Promise<string> => {
  assert.equal((await call(who, "PUT", "/me/consents/connections/calendar", AGREE)).status, 200);
  const res = await connect(who);
  assert.equal(res.status, 200);
  return String(res.data.state);
};
const callback = async (state: string): Promise<{ status: number; code: string }> => {
  const res = await handle(new Request(`https://core.example/api/v1/integrations/google/callback?${new URLSearchParams({ state, code: "from-google" })}`), ENV,
    { query: api.pg.query, transaction: api.pg.transaction, fetch: tokens });
  return { status: res.status, code: new URL(res.headers.get("location") ?? "push://none").searchParams.get("code") ?? "" };
};

test("a connection starts only after the agreement to it", skip, async () => {
  const who = await person();
  assert.equal((await connect(who)).code, "CONNECTION_CONSENT_REQUIRED");
  assert.equal(await rows("SELECT count(*)::int AS n FROM oauth_states WHERE user_id = $1", who), 0);
});

test("a callback takes only its own unused, unexpired connection state", skip, async () => {
  const [mine, theirs] = [await person(), await person()];
  const other = await stateOf(theirs);
  const state = await stateOf(mine);
  assert.equal((await callback("no-such-state")).status, 401);
  assert.equal((await callback(state)).status, 302);
  assert.equal((await callback(state)).status, 401);
  assert.equal(await rows("SELECT count(*)::int AS n FROM oauth_states WHERE user_id = $1", theirs), 1, "another person's state stays");

  await api.run("UPDATE oauth_states SET expires_at = now() - interval '1 second' WHERE state = $1", [other]);
  assert.equal((await callback(other)).status, 401);
  const login = await stateOf(mine);
  await api.run("UPDATE oauth_states SET purpose = 'LOGIN' WHERE state = $1", [login]);
  assert.equal((await callback(login)).status, 401);
});

const complete = (who: Person, integrationCode: string, codeVerifier = VERIFIER): Promise<Reply> =>
  call(who, "POST", "/integrations/google/complete", { integrationCode, codeVerifier });

test("a code is redeemed by its own account with its verifier, and marks only itself", skip, async () => {
  const [mine, theirs] = [await person(), await person()];
  await calendarOf(theirs);
  await api.run("UPDATE google_integrations SET calendar_name = 'theirs' WHERE user_id = $1", [theirs.id]);
  const first = (await callback(await stateOf(theirs))).code;
  const code = (await callback(await stateOf(mine))).code;
  assert.equal((await complete(theirs, code)).status, 401);
  assert.equal((await complete(mine, code, "w".repeat(43))).status, 401);
  assert.equal((await complete(mine, code)).status, 200);
  const used = await api.run("SELECT code, used_at IS NOT NULL AS used FROM integration_codes WHERE code = ANY($1::text[])", [[first, code]]);
  assert.deepEqual(Object.fromEntries(used.map((row) => [row.code, row.used])), { [first]: false, [code]: true });
  assert.equal((await api.run("SELECT calendar_name FROM google_integrations WHERE user_id = $1", [theirs.id]))[0].calendar_name, "theirs");
  assert.equal((await complete(theirs, first)).status, 200);
});

test("another person's connections neither keep a grant nor end it", skip, async () => {
  const [mine, theirs] = [await person(), await person()];
  await integration("google_integrations", theirs);
  await integration("google_drive_connections", theirs);
  await api.run("INSERT INTO notion_connections (user_id, workspace_id, notion_bot_id, access_ciphertext, access_nonce, created_at) VALUES ($1,'w','b','','', now())", [theirs.id]);
  await api.run("INSERT INTO github_user_tokens (user_id, access_ciphertext, access_nonce) VALUES ($1,'','')", [theirs.id]);
  const ended = [await waiting(mine, "google"), await waiting(mine, "notion"), await waiting(mine, "github")];
  const keptForThem = [await waiting(theirs, "google"), await waiting(theirs, "google", { attempts: 3 })];
  const later = await waiting(mine, "google", { dueInHours: 5 });
  const asked: Array<string> = [];
  const down: typeof fetch = async (input) => { asked.push(String(input)); return new Response("{}", { status: 500 }); };
  const only = (text: string) => text.replace("WHERE next_attempt_at <= $1", `WHERE user_id IN ('${mine.id}', '${theirs.id}') AND next_attempt_at <= $1`);
  await retryRevocations({ query: (text, params) => api.pg.query(only(text), params), fetch: down }, ENV, new Date());

  // Mine are tried and counted; theirs wait, because their own connections are still there; a later one is not due.
  for (const id of ended) {assert.deepEqual({ ...await revocation(id) }, { attempts: 1, later: true });}
  assert.deepEqual({ ...await revocation(keptForThem[0]) }, { attempts: 0, later: true });
  assert.deepEqual({ ...await revocation(keptForThem[1]) }, { attempts: 3, later: true });
  assert.deepEqual({ ...await revocation(later) }, { attempts: 0, later: true });
  assert.equal((await api.run("SELECT next_attempt_at > now() + interval '4 hours' AS far FROM oauth_revocations WHERE id = $1", [later]))[0].far, true, "putting one off moves no other");
});

const broken: typeof fetch = async () => new Response("{}", { status: 500 });
/** The hourly run, shown this one row. */
const endOne = async (fetchImpl: typeof fetch, id: string): Promise<void> => {
  const only = (text: string) => text.replace("WHERE next_attempt_at <= $1", `WHERE id = '${id}' AND next_attempt_at <= $1`);
  await retryRevocations({ query: (text, params) => api.pg.query(only(text), params), fetch: fetchImpl }, ENV, new Date());
};

test("the end of one grant removes, counts or drops that row only", skip, async () => {
  const [mine, theirs] = [await person(), await person()];
  const other = await waiting(theirs, "google", { dueInHours: 5 });
  await endOne(ok, await waiting(mine, "google"));
  await endOne(broken, await waiting(mine, "google", { attempts: 47 }));
  assert.equal(await rowsOf("oauth_revocations", mine), 0);
  assert.deepEqual({ ...await revocation(other) }, { attempts: 0, later: true });
});

test("a disconnect ends this person's older Google grants only", skip, async () => {
  const [mine, theirs] = [await person(), await person()];
  await calendarOf(mine);
  await waiting(mine, "google");
  const otherProvider = await waiting(mine, "apple");
  const other = await waiting(theirs, "google");
  assert.equal((await call(mine, "DELETE", "/integrations/google", undefined, { fetch: ok })).status, 204);
  assert.deepEqual(await api.run("SELECT id FROM oauth_revocations WHERE user_id = $1", [mine.id]), [{ id: otherProvider }]);
  assert.deepEqual({ ...await revocation(other) }, { attempts: 0, later: false });
});

/** GitHub tokens of this person: an access token about to expire and a refresh token. */
const githubOf = async (who: Person, live: boolean): Promise<void> => {
  const [, ct, nonce] = await sealed(who, GITHUB_USER_PURPOSE, `access-of-${who.id}`);
  const [, refreshCt, refreshNonce] = await sealed(who, GITHUB_USER_PURPOSE, `refresh-of-${who.id}`);
  await api.run(`INSERT INTO github_user_tokens (user_id, access_ciphertext, access_nonce, access_expires_at, refresh_ciphertext, refresh_nonce)
    VALUES ($1, decode($2,'base64'), decode($3,'base64'), now() + make_interval(hours => $4), decode($5,'base64'), decode($6,'base64'))`,
    [who.id, ct, nonce, live ? 1 : -1, refreshCt, refreshNonce]);
};
const tokenOf = (who: Person, fetchImpl: typeof fetch) => userAccessToken(ctxFor({ query: api.pg.query, fetch: fetchImpl }, ENV, new Date()), who.id);
const stored = async (who: Person) =>
  (await api.run("SELECT encode(refresh_ciphertext,'base64') AS refresh FROM github_user_tokens WHERE user_id = $1", [who.id]))[0]?.refresh;

test("a GitHub token is read, refreshed and dropped for its own person only", skip, async () => {
  const [theirs, mine] = [await person(), await person()];
  await githubOf(theirs, true);
  await githubOf(mine, true);
  assert.equal(await tokenOf(mine, ok), `access-of-${mine.id}`);

  const before_ = await stored(theirs);
  await api.run("UPDATE github_user_tokens SET access_expires_at = now() - interval '1 hour' WHERE user_id = $1", [mine.id]);
  assert.equal(await tokenOf(mine, async () => Response.json({ access_token: "new", refresh_token: "next", expires_in: 3600 })), "new");
  assert.equal(await stored(theirs), before_);

  await api.run("UPDATE github_user_tokens SET access_expires_at = now() - interval '1 hour' WHERE user_id = $1", [mine.id]);
  assert.equal(await tokenOf(mine, async () => Response.json({ error: "bad_refresh_token" })), null);
  assert.equal(await stored(mine), undefined);
  assert.equal(await stored(theirs), before_);
});

test("a pair stored while GitHub was asked is neither replaced nor dropped", skip, async () => {
  for (const answer of [{ access_token: "stale", refresh_token: "stale" }, { error: "bad_refresh_token" }]) {
    const who = await person();
    await githubOf(who, false);
    const [, ct] = await sealed(who, GITHUB_USER_PURPOSE, "newer");
    await tokenOf(who, async () => {
      // Another request refreshed first.
      await api.run("UPDATE github_user_tokens SET refresh_ciphertext = decode($2,'base64') WHERE user_id = $1", [who.id, ct]);
      return Response.json(answer);
    });
    assert.equal(String(await stored(who)).replaceAll(/\s+/g, ""), String(ct));
  }
});
