import assert from "node:assert/strict";
import { createHash, createHmac, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { test } from "node:test";

import type { DbValue } from "../src/db.ts";
import { pkceChallenge } from "../src/crypto.ts";
import { handle } from '../src/handler.ts';
import type { CoreEnv, Deps } from '../src/handler.ts';
import { resetLimits } from "../src/ratelimit.ts";
import { readJson } from "../test-support/recorder.ts";
import { resetAppleJwks, revokeAppleGrant } from "../src/routes/apple-auth.ts";
import { ctxFor } from "../test-support/recorder.ts";

const NOW = new Date("2026-10-21T00:00:00.000Z");
const CLIENT_ID = "com.push.web";
const BUNDLE_ID = "com.push.app";
const TEAM_ID = "TEAMID123";
const KEY_ID = "test-key";
const SUB = "apple-sub-1";
const RELAY = "relay@privaterelay.appleid.com";
const GOOGLE_ID = "11111111-1111-4111-8111-111111111111";
const VERIFIER = "apple-verifier-0123456789abcdef";
const NONCE = "raw-nonce-value";

// Ours, which signs the client secret, is ES256. Apple's, which signs identity tokens, is RSA.
const { privateKey: ownKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const PEM = ownKey.export({ type: "pkcs8", format: "pem" }).toString().replaceAll('\n', String.raw`\n`);
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PUBLIC_JWK = publicKey.export({ format: "jwk" });
const APPLE_JWK = { kty: "RSA", kid: KEY_ID, alg: "RS256", use: "sig", n: PUBLIC_JWK.n, e: PUBLIC_JWK.e };

type Row = Awaited<ReturnType<Deps["query"]>>["rows"][number];
type Claims = Record<string, string | number | boolean | undefined>;
type Err = { error: { code: string; message: string; details: { field?: string } | null } };
type Pending = { data: { pendingToken?: string; expiresIn?: number; user?: { id: string; accountType: string } } };
type Start = { data: { authorizationUrl: string; state: string } };

const keysDownFetch: typeof fetch = async (input) => {
  const url = String(input);
  if (url.includes("/auth/keys")) {return Response.json({ error: "down" }, { status: 500 });}
  if (url.includes("/auth/token")) {return Response.json({ id_token: signJwt(claims({ aud: CLIENT_ID })) });}
  return Response.json({ error: "miss" }, { status: 500 });
};

const errOf = async (res: Response): Promise<Err> => {
  const body: Err = await res.json();
  return body;
};

const nonceClaim = createHash("sha256").update(NONCE).digest("hex");

const b64url = (value: string): string => Buffer.from(value).toString("base64url");

const signedBy = (header: { alg: string; kid: string }, claims: Claims, signature: (input: string) => Buffer): string => {
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  return `${input}.${signature(input).toString("base64url")}`;
};

const signJwt = (claims: Claims, key: KeyObject = privateKey, kid: string = KEY_ID): string =>
  signedBy({ alg: "RS256", kid }, claims, (input) => sign("sha256", Buffer.from(input), key));

const claims = (extra: Claims = {}) => ({
  iss: "https://appleid.apple.com",
  aud: BUNDLE_ID,
  exp: Math.floor(NOW.getTime() / 1000) + 3600,
  sub: SUB,
  nonce: nonceClaim,
  email: RELAY,
  email_verified: true,
  // Apple makes a new token each time; an RSA signature over the same claims would repeat it.
  jti: randomUUID(),
  ...extra,
});

const env = (extra: Partial<CoreEnv> = {}): CoreEnv => ({
  APP_ENV: "production",
  APPLE_TEAM_ID: TEAM_ID,
  APPLE_KEY_ID: KEY_ID,
  APPLE_CLIENT_ID: CLIENT_ID,
  APPLE_BUNDLE_ID: BUNDLE_ID,
  APPLE_PRIVATE_KEY: PEM,
  ...extra,
});

const duplicate = (): Error => Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" });

// Fake rows hold Json cells; a bound param that is not one becomes null.
const cell = (value: unknown): DbValue => (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null ? value : null);

const createDb = () => {
  const users: Array<Row> = [];
  const states: Array<Row> = [];
  const codes: Array<Row> = [];
  const claimed = new Set<unknown>();
  const tokenBodies: Array<string> = [];
  const keyLoads: Array<string> = [];
  const keyList: Array<object> = [APPLE_JWK];
  let idToken = "";
  let tokenError = "";

  const query: Deps["query"] = async (sql, params = []) => {
    const cells = params.map(cell);
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("deletion_requested_at")) {return { rows: [], rowCount: 1 };}
    if (sql.startsWith("INSERT INTO notification_dedupes")) {
      if (claimed.has(cells[0])) {return { rows: [], rowCount: 0 };}
      claimed.add(params[0]);
      return { rows: [{ dedupe_key: cells[0] }], rowCount: 1 };
    }
    if (sql.startsWith("INSERT INTO oauth_states")) {
      states.push({
        state: cells[0],
        provider: cells[1],
        code_challenge: cells[2],
        redirect_uri: cells[3],
        final_uri: cells[4],
        expires_at: cells[5],
        account_type: cells[7],
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("DELETE FROM oauth_states")) {
      const index = states.findIndex((row) => row.state === params[0]);
      if (index < 0) {return { rows: [], rowCount: 0 };}
      const [row] = states.splice(index, 1);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.startsWith("INSERT INTO exchange_codes")) {
      codes.push({
        code: cells[0],
        user_id: cells[1],
        code_challenge: cells[2],
        expires_at: cells[3],
        used_at: null,
        provider: cells[5],
        provider_subject: cells[6],
        email: cells[7],
        email_verified: cells[8],
        display_name: cells[9],
        account_type: cells[10],
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("FROM exchange_codes")) {
      const row = codes.find((item) => item.code === params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("UPDATE exchange_codes")) {
      const row = codes.find((item) => item.code === params[0] && (item.used_at === null || item.used_at === undefined));
      if (!row) {return { rows: [], rowCount: 0 };}
      row.used_at = cells[1];
      return { rows: [{ code: row.code }], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE users SET display_name")) {
      const row = users.find((item) => item.id === params[0] && item.display_name === params[2]);
      if (row) {row.display_name = cells[1];}
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("SELECT user_id FROM user_identities")) {return { rows: [], rowCount: 0 };}
    if (sql.startsWith("INSERT INTO user_identities")) {return { rows: [{ user_id: String(params[0]) }], rowCount: 1 };}
    if (sql.startsWith("INSERT INTO users") && sql.includes("password_hash, phone)")) {
      // The personal social insert: (id, provider, subject, created_at, email, email_verified_at, phone, display_name).
      const email = params[4];
      if (email && users.some((row) => String(row.email).toLowerCase() === String(email).toLowerCase())) {throw duplicate();}
      if (users.some((row) => row.provider === params[1] && row.provider_subject === params[2])) {throw duplicate();}
      users.push({
        id: cells[0], provider: cells[1], provider_subject: cells[2], display_name: cells[7] ?? "user", locale: "ko", created_at: cells[3],
        email: cells[4], email_verified_at: cells[5], is_employer: false, phone: cells[6], plan: "FREE", subscription_status: "NONE",
        stripe_customer_id: null, period_ends_at: null, company_id: null, company_role: null,
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("INSERT INTO users")) {
      const email = params[6];
      if (email && users.some((row) => String(row.email).toLowerCase() === String(email).toLowerCase())) {throw duplicate();}
      if (users.some((row) => row.provider === params[1] && row.provider_subject === params[2])) {throw duplicate();}
      users.push({
        id: cells[0],
        provider: cells[1],
        provider_subject: cells[2],
        display_name: cells[3],
        locale: cells[4],
        created_at: cells[5],
        email: cells[6],
        email_verified_at: cells[7],
        is_employer: cells[8],
        password_hash: cells[9],
        plan: "FREE",
        subscription_status: "NONE",
        stripe_customer_id: null,
        period_ends_at: null,
        company_id: null,
        company_role: null,
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("provider_subject")) {
      const row = users.find((item) => item.provider === params[0] && item.provider_subject === params[1]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes("INSERT INTO refresh_tokens")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("FROM users WHERE id")) {
      const row = users.find((item) => item.id === params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    return { rows: [], rowCount: 0 };
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/auth/keys")) {
      keyLoads.push(url);
      return Response.json({ keys: keyList });
    }
    if (url.includes("/auth/token")) {
      const body = init?.body instanceof URLSearchParams ? init.body.toString() : String(init?.body ?? "");
      tokenBodies.push(body);
      if (tokenError) {return Response.json({ error: tokenError, error_description: "private words" }, { status: 400 });}
      if (!idToken) {return Response.json({ error: "no" }, { status: 500 });}
      return Response.json({ id_token: idToken });
    }
    return Response.json({ error: "miss" }, { status: 500 });
  };

  return {
    users, states, codes, tokenBodies, keyLoads, keyList, query, fetchImpl,
    setToken: (token: string) => { idToken = token; }, refuse: (word: string) => { tokenError = word; },
  };
};

const deps = (db: ReturnType<typeof createDb>): Deps => ({
  query: db.query,
  now: () => NOW,
  fetch: db.fetchImpl,
});

const startUrl = (challenge: string, accountType = "PERSONAL"): string =>
  "https://core.example/api/v1/auth/apple/start?codeChallengeMethod=S256&codeChallenge="
  + encodeURIComponent(challenge)
  + "&redirectUri=" + encodeURIComponent("push://auth/callback")
  + "&accountType=" + accountType;

const later = (seconds: number): Date => new Date(NOW.getTime() + seconds * 1000);

const prepare = (): void => {
  resetLimits();
  resetAppleJwks();
};

const native = (db: ReturnType<typeof createDb>, identityToken: string, now = NOW): Promise<Response> =>
  handle(new Request("https://core.example/api/v1/auth/apple/native", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identityToken, nonce: NONCE }),
  }), env(), { ...deps(db), now: () => now });

/** Starts a web sign-in and posts what Apple would post back. */
const webCallback = async (db: ReturnType<typeof createDb>, fields: Record<string, string>): Promise<{ res: Response; state: string }> => {
  resetLimits();
  const started = await handle(new Request(startUrl(await pkceChallenge(VERIFIER))), env(), deps(db));
  const start: Start = await started.json();
  const res = await handle(new Request("https://core.example/api/v1/auth/apple/callback", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ state: start.data.state, ...fields }),
  }), env(), deps(db));
  return { res, state: start.data.state };
};

const refusing = (at: string, word: string): typeof fetch => async (input) => (String(input).endsWith(at)
  ? Response.json({ error: word, error_description: "private words" }, { status: 400 })
  : Response.json({ refresh_token: "rt" }));

const revokeThrough = (fetchImpl: typeof fetch) => revokeAppleGrant(
  ctxFor({ query: async () => ({ rows: [], rowCount: 0 }), fetch: fetchImpl }, env({ APPLE_BOT_BUNDLE_ID: "app.push.bot" }), NOW), "c");

test("apple start returns a form_post url and rejects employers", async () => {
  prepare();
  const db = createDb();
  const challenge = await pkceChallenge(VERIFIER);
  const res = await handle(new Request(startUrl(challenge)), env(), deps(db));
  assert.equal(res.status, 200);
  const body: Start = await res.json();
  const url = new URL(body.data.authorizationUrl);
  assert.equal(url.origin + url.pathname, "https://appleid.apple.com/auth/authorize");
  assert.equal(url.searchParams.get("response_mode"), "form_post");
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("client_id"), CLIENT_ID);
  assert.equal(url.searchParams.get("scope"), "name email");
  assert.equal(url.searchParams.has("code_challenge"), false);
  assert.equal(url.searchParams.has("code_challenge_method"), false);
  assert.equal(url.searchParams.get("state"), body.data.state);
  assert.equal(db.states[0]?.provider, "apple");

  prepare();
  const denied = await handle(new Request(startUrl(challenge, "EMPLOYER")), env(), deps(db));
  const deniedBody: Err = await denied.json();
  assert.equal(denied.status, 400);
  assert.equal(deniedBody.error.details?.field, "accountType");
  assert.equal(db.states.length, 1);

  prepare();
  const missing = await handle(new Request(startUrl(challenge)), env({ APPLE_CLIENT_ID: "" }), deps(createDb()));
  assert.equal(missing.status, 503);
  assert.equal((await errOf(missing)).error.code, "NOT_CONFIGURED");
});

test("apple form_post does not join an account that already has the email", async () => {
  prepare();
  const db = createDb();
  db.users.push({
    id: GOOGLE_ID,
    provider: "google",
    provider_subject: "gsub",
    display_name: "Ada",
    locale: "ko",
    created_at: NOW.toISOString(),
    email: RELAY,
    email_verified_at: NOW.toISOString(),
    is_employer: false,
    plan: "FREE",
    subscription_status: "NONE",
    company_id: null,
    company_role: null,
  });
  const challenge = await pkceChallenge(VERIFIER);
  const started = await handle(new Request(startUrl(challenge)), env(), deps(db));
  const start: Start = await started.json();
  db.setToken(signJwt(claims({ aud: CLIENT_ID, nonce: undefined })));
  const form = new URLSearchParams({
    code: "auth-code",
    state: start.data.state,
    user: JSON.stringify({ name: { firstName: "Ada", lastName: "Lovelace" } }),
  });
  const callback = await handle(new Request("https://core.example/api/v1/auth/apple/callback", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", authorization: "Bearer leftover" },
    body: form,
  }), env(), deps(db));
  assert.equal(callback.status, 302);
  const location = callback.headers.get("location") || "";
  assert.match(location, /^push:\/\/auth\/callback\?code=/);
  const posted = db.tokenBodies[0] || "";
  assert.match(posted, /grant_type=authorization_code/);
  assert.match(posted, /redirect_uri=/);
  const secret = new URLSearchParams(posted).get("client_secret") || "";
  assert.equal(secret.split(".").length, 3);
  assert.equal(db.codes[0]?.display_name, "Ada Lovelace");
  assert.equal(db.codes[0]?.email, RELAY);
  assert.equal(db.codes[0]?.account_type, "PERSONAL");
  const exchangeCode = new URL(location).searchParams.get("code");
  const exchanged = await handle(new Request("https://core.example/api/v1/auth/exchange", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: exchangeCode, codeVerifier: VERIFIER }),
  }), env(), deps(db));
  assert.equal(exchanged.status, 200);
  const pending: Pending = await exchanged.json();
  assert.equal(pending.data.pendingToken, undefined);
  assert.notEqual(pending.data.user?.id, GOOGLE_ID);
  assert.equal(db.users.length, 2);
  assert.equal(db.users[0].id, GOOGLE_ID);
  // The relay email stays with the google account; the new apple account has none.
  assert.equal(db.users.find((row) => row.provider === "apple")?.email, null);

  prepare();
  db.setToken(signJwt(claims({ email: undefined, email_verified: undefined })));
  const again = await handle(new Request("https://core.example/api/v1/auth/apple/native", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identityToken: signJwt(claims({ email: undefined, email_verified: undefined })), nonce: NONCE }),
  }), env(), deps(db));
  assert.equal(again.status, 200);
  const second: Pending = await again.json();
  assert.equal(second.data.user?.id, pending.data.user?.id);
  assert.equal(db.users.length, 2);
});

test("apple native verifies nonce audience and expiry", async () => {
  prepare();
  const db = createDb();
  const ok = await handle(new Request("https://core.example/api/v1/auth/apple/native", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identityToken: signJwt(claims()), nonce: NONCE }),
  }), env(), deps(db));
  assert.equal(ok.status, 200);
  const session: Pending = await ok.json();
  assert.equal(session.data.pendingToken, undefined);
  assert.equal(db.users.length, 1);

  prepare();
  const back = await handle(new Request("https://core.example/api/v1/auth/apple/native", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identityToken: signJwt(claims()), nonce: NONCE }),
  }), env(), deps(db));
  assert.equal(back.status, 200);
  const signedIn: Pending = await back.json();
  assert.equal(signedIn.data.pendingToken, undefined);
  assert.equal(signedIn.data.user?.id, session.data.user?.id);
  assert.equal(db.users.length, 1);

  prepare();
  const badNonce = await handle(new Request("https://core.example/api/v1/auth/apple/native", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identityToken: signJwt(claims()), nonce: "other-nonce" }),
  }), env(), deps(db));
  assert.equal(badNonce.status, 401);
  assert.equal((await errOf(badNonce)).error.message, "nonce mismatch");

  prepare();
  const expired = await handle(new Request("https://core.example/api/v1/auth/apple/native", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identityToken: signJwt(claims({ exp: 1 })), nonce: NONCE }),
  }), env(), deps(db));
  assert.equal(expired.status, 401);
  assert.equal((await errOf(expired)).error.code, "TOKEN_EXPIRED");

  prepare();
  const wrongAud = await handle(new Request("https://core.example/api/v1/auth/apple/native", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identityToken: signJwt(claims({ aud: "com.other.app" })), nonce: NONCE }),
  }), env(), deps(db));
  assert.equal(wrongAud.status, 401);
  assert.equal((await errOf(wrongAud)).error.message, "invalid identity token");

  prepare();
  const bot = await handle(new Request("https://core.example/api/v1/auth/apple/native", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identityToken: signJwt(claims({ aud: "app.push.bot" })), nonce: NONCE }),
  }), env({ APPLE_BOT_BUNDLE_ID: "app.push.bot" }), deps(createDb()));
  assert.equal(bot.status, 200);

  prepare();
  const missing = await handle(new Request("https://core.example/api/v1/auth/apple/native", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identityToken: signJwt(claims()), nonce: NONCE }),
  }), env({ APPLE_BUNDLE_ID: "" }), deps(createDb()));
  assert.equal(missing.status, 503);
  assert.equal((await errOf(missing)).error.code, "NOT_CONFIGURED");
});

test("apple callback failures stay closed", async () => {
  prepare();
  const getCallback = await handle(new Request("https://core.example/api/v1/auth/apple/callback?code=x&state=y"), env(), deps(createDb()));
  assert.equal(getCallback.status, 400);
  assert.equal((await errOf(getCallback)).error.message, "apple callback is POST form_post");

  prepare();
  const db = createDb();
  const challenge = await pkceChallenge(VERIFIER);
  const started = await handle(new Request(startUrl(challenge)), env(), deps(db));
  const start: Start = await started.json();
  const failedKeys = await handle(new Request("https://core.example/api/v1/auth/apple/callback", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: "auth-code", state: start.data.state }),
  }), env(), { query: db.query, now: () => NOW, fetch: keysDownFetch });
  assert.equal(failedKeys.status, 302);
  assert.equal(failedKeys.headers.get("location"), `push://auth/callback?error=PROVIDER_ERROR&state=${start.data.state}`);
  assert.equal(db.codes.length, 0);
});

test("an identity token logs in once", async () => {
  prepare();
  const db = createDb();
  const token = signJwt(claims());
  const login = () => handle(new Request("https://core.example/api/v1/auth/apple/native", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identityToken: token, nonce: NONCE }),
  }), env(), deps(db));
  assert.equal((await login()).status, 200);
  const replay = await login();
  assert.equal(replay.status, 401);
  assert.equal((await errOf(replay)).error.code, "UNAUTHENTICATED");
});

test("a resident number in the name Apple hands over is masked before the account is made", async () => {
  prepare();
  const db = createDb();
  const res = await handle(new Request("https://core.example/api/v1/auth/apple/native", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identityToken: signJwt(claims()), nonce: NONCE, fullName: { givenName: "900101-1234567", familyName: "Kim" } }),
  }), env(), deps(db));
  assert.equal(res.status, 200);
  assert.match(String(db.users[0]?.display_name), /900101-1\*{6}/);
});

test("account deletion revokes the apple grant with the Push Bot id", async () => {
  const calls: Array<{ url: string; form: URLSearchParams }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const form = new URLSearchParams(String(init?.body ?? ""));
    calls.push({ url: String(input), form });
    if (String(input).endsWith("/auth/token")) {return Response.json({ refresh_token: "rt-1", access_token: "at-1" });}
    return new Response(null, { status: 200 });
  };
  const ctx = ctxFor({ query: async () => ({ rows: [], rowCount: 0 }), fetch: fetchImpl }, env({ APPLE_BOT_BUNDLE_ID: "app.push.bot" }), NOW);
  await revokeAppleGrant(ctx, "auth-code");
  assert.deepEqual(calls.map((call) => call.url), ["https://appleid.apple.com/auth/token", "https://appleid.apple.com/auth/revoke"]);
  assert.deepEqual(calls.map((call) => call.form.get("client_id")), ["app.push.bot", "app.push.bot"]);
  assert.equal(calls[0]?.form.get("code"), "auth-code");
  assert.equal(calls[1]?.form.get("token"), "rt-1");
  assert.equal(calls[1]?.form.get("token_type_hint"), "refresh_token");
  assert.equal(calls[1]?.form.get("client_secret")?.split(".").length, 3);

  await assert.rejects(revokeAppleGrant({ ...ctx, env: env({ APPLE_PRIVATE_KEY:"" }) }, "auth-code"), /not configured/);
  // The Push app has no key: with only its id set, nothing goes to Apple.
  calls.length = 0;
  await assert.rejects(revokeAppleGrant({ ...ctx, env: env() }, "auth-code"), /not configured/);
  assert.equal(calls.length, 0);
});

test("an identity token is accepted only when signed RS256 with Apple's key", async () => {
  const unsigned = signedBy({ alg: "none", kid: KEY_ID }, claims(), () => Buffer.from("x"));
  const es256 = signedBy({ alg: "ES256", kid: KEY_ID }, claims(), (input) => sign("sha256", Buffer.from(input), { key: ownKey, dsaEncoding: "ieee-p1363" }));
  const publicPem = publicKey.export({ type: "spki", format: "pem" });
  const hs256 = signedBy({ alg: "HS256", kid: KEY_ID }, claims(), (input) => createHmac("sha256", publicPem).update(input).digest());
  const stranger = signJwt(claims(), generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey);
  for (const token of [es256, unsigned, hs256, stranger]) {
    prepare();
    const db = createDb();
    assert.equal((await native(db, token)).status, 401);
    assert.equal(db.users.length, 0);
  }
  for (const wrong of [{ ...APPLE_JWK, alg: "RS512" }, { ...APPLE_JWK, kty: "EC" }]) {
    prepare();
    const db = createDb();
    db.keyList.splice(0, 1, wrong);
    assert.equal((await native(db, signJwt(claims()))).status, 401);
  }
});

test("an unknown key id loads the key list again, at most once a minute", async () => {
  prepare();
  const db = createDb();
  assert.equal((await native(db, signJwt(claims()))).status, 200);
  db.keyList.push({ ...APPLE_JWK, kid: "next-key" });
  resetLimits();
  assert.equal((await native(db, signJwt(claims(), privateKey, "next-key"))).status, 200);
  assert.equal(db.keyLoads.length, 2);
  resetLimits();
  assert.equal((await native(db, signJwt(claims(), privateKey, "no-such-key"), later(30))).status, 401);
  assert.equal(db.keyLoads.length, 2);
  resetLimits();
  assert.equal((await native(db, signJwt(claims(), privateKey, "no-such-key"), later(61))).status, 401);
  assert.equal(db.keyLoads.length, 3);
});

test("once the state is known, the web callback always returns to the client", async (t) => {
  const logged: Array<string> = [];
  t.mock.method(console, "error", (line: string) => { logged.push(line); });
  const ends = async (fields: Record<string, string>, expected: string, arrange: (db: ReturnType<typeof createDb>) => void = () => {}) => {
    prepare();
    const db = createDb();
    arrange(db);
    const { res, state } = await webCallback(db, fields);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), `push://auth/callback?error=${expected}&state=${state}`);
    assert.equal(db.states.length, 0);
    assert.equal(db.codes.length, 0);
  };
  await ends({ error: "user_cancelled_authorize" }, "SIGN_IN_CANCELLED");
  await ends({ error: "something_else" }, "PROVIDER_ERROR");
  await ends({}, "PROVIDER_ERROR");
  await ends({ code: "c" }, "PROVIDER_ERROR", (db) => { db.refuse("invalid_client"); });
  await ends({ code: "c" }, "PROVIDER_ERROR", (db) => { db.refuse("a secret thing"); });
  await ends({ code: "c" }, "PROVIDER_ERROR", (db) => { db.setToken(signJwt(claims({ aud: "com.other.app" }))); });
  assert.ok(logged.includes("oauth apple token exchange failed: 400 invalid_client"));
  assert.ok(logged.includes("oauth apple token exchange failed: 400"));
  assert.equal(logged.some((line) => line.includes("secret thing") || line.includes("private words")), false);

  prepare();
  const unknown = await handle(new Request("https://core.example/api/v1/auth/apple/callback", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ state: "nobody", error: "user_cancelled_authorize" }),
  }), env(), deps(createDb()));
  assert.equal(unknown.status, 401);
});

test("a web sign-in without a name keeps the placeholder name, and a success carries the state", async () => {
  prepare();
  const db = createDb();
  db.setToken(signJwt(claims({ aud: CLIENT_ID, nonce: undefined })));
  const { res, state } = await webCallback(db, { code: "c" });
  const location = new URL(res.headers.get("location") ?? "");
  assert.equal(location.searchParams.get("state"), state);
  assert.ok(location.searchParams.get("code"));
  assert.equal(db.codes[0]?.display_name, "user");
});

test("a refused revoke logs the step, the status and Apple's word, never the body", async (t) => {
  const logged: Array<string> = [];
  t.mock.method(console, "error", (line: string) => { logged.push(line); });
  await assert.rejects(revokeThrough(refusing("/auth/token", "invalid_grant")), /code exchange failed/);
  await assert.rejects(revokeThrough(refusing("/auth/revoke", "private words")), /revoke failed/);
  assert.deepEqual(logged, ["oauth apple token exchange failed: 400 invalid_grant", "oauth apple revoke failed: 400"]);
});

type Named = { data: { user: { displayName: string } } };

const firstWeb = async (db: ReturnType<typeof createDb>, fields: Record<string, string>): Promise<string> => {
  const { res } = await webCallback(db, { code: "c", ...fields });
  const code = new URL(res.headers.get("location") ?? "").searchParams.get("code");
  const answer = await handle(new Request("https://core.example/api/v1/auth/exchange", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, codeVerifier: VERIFIER }),
  }), env(), deps(db));
  return (await readJson<Named>(answer)).data.user.displayName;
};

const firstNative = async (db: ReturnType<typeof createDb>, fullName: Record<string, string>): Promise<string> => {
  const answer = await handle(new Request("https://core.example/api/v1/auth/apple/native", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ identityToken: signJwt(claims()), nonce: NONCE, fullName }),
  }), env(), deps(db));
  return (await readJson<Named>(answer)).data.user.displayName;
};

const postedName = (first: string) => ({ user: JSON.stringify({ name: { firstName: first, lastName: "" } }) });

test("a first Apple sign-in answers with the name the account gets, on the web and in the app", async () => {
  const long = "Augusta Ada King Lovelace";
  for (const [first, shown] of [["Ada", "Ada"], [long, long.slice(0, 20)], ["", "user"]] as const) {
    prepare();
    const web = createDb();
    web.setToken(signJwt(claims({ aud: CLIENT_ID, nonce: undefined })));
    assert.equal(await firstWeb(web, postedName(first)), shown);
    prepare();
    const app = createDb();
    assert.equal(await firstNative(app, { givenName: first }), shown);
  }
});

test("One Apple identity token signs in once, keyed on its signed part", async () => {
  prepare();
  const db = createDb();
  const token = signJwt(claims());
  const key = randomUUID();
  const send = (identityToken: string): Promise<Response> => handle(new Request("https://core.example/api/v1/auth/apple/native", {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify({ identityToken, nonce: NONCE }),
  }), env(), deps(db));
  assert.equal((await send(token)).status, 200);
  // A 2048-bit signature ends in a character with four unused bits, so its neighbour decodes to the same bytes.
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const twin = token.slice(0, -1) + alphabet[alphabet.indexOf(token.slice(-1)) ^ 1];
  for (const again of [token, `${token}==`, twin, `${token}.x`]) {
    const res = await send(again);
    assert.equal(res.status, 401, again.slice(-8));
  }
  assert.equal((await native(db, signJwt(claims()))).status, 200);
});

const appleSigned = (input: string): string => `${input}.${sign("sha256", Buffer.from(input), privateKey).toString("base64url")}`;

test("a token whose parts cannot be read is refused as unauthenticated, not as a server error", async () => {
  const [header, payload, signature] = signJwt(claims()).split(".");
  for (const token of [
    `${b64url("not json")}.${payload}.${signature}`,
    `%%%.${payload}.${signature}`,
    `${header}.${payload}.%%%`,
    appleSigned(`${header}.${b64url("not json")}`),
  ]) {
    prepare();
    const db = createDb();
    const res = await native(db, token);
    assert.deepEqual([res.status, (await errOf(res)).error.code], [401, "UNAUTHENTICATED"], token.slice(0, 12));
    assert.equal(db.users.length, 0);
  }
});

test("a web sign-in whose posted name cannot be read finishes with the placeholder name", async () => {
  prepare();
  const db = createDb();
  db.setToken(signJwt(claims({ aud: CLIENT_ID, nonce: undefined })));
  const { res } = await webCallback(db, { code: "c", user: "{not json" });
  assert.match(res.headers.get("location") ?? "", /^push:\/\/auth\/callback\?code=/);
  assert.equal(db.codes[0]?.display_name, "user");
});

test("an Apple callback on a server without all of its keys is not configured", async () => {
  prepare();
  const res = await handle(new Request("https://core.example/api/v1/auth/apple/callback", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ state: "s", code: "c" }),
  }), env({ APPLE_PRIVATE_KEY: "" }), deps(createDb()));
  assert.deepEqual([res.status, (await errOf(res)).error.code], [503, "NOT_CONFIGURED"]);
});
