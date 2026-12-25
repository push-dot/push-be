// Sign in with Apple on a migrated Postgres (BILLING_PG_URL), through the whole request path: the app and the web
// meet in one account for the same Apple subject, whatever mail the second token carries.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { after, test } from "node:test";
import type { TestContext } from "node:test";

import { masterKey, pkceChallenge } from "../src/crypto.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { resetAppleJwks } from "../src/routes/apple-auth.ts";
import { retryRevocations } from "../src/oauth-revocations.ts";
import { open, seal } from "../src/token-seal.ts";
import { livePg } from "./parity/pg.ts";
import type { LivePg } from "./parity/pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";
const BOT = "app.push.bot";
const WEB = "app.push.web";
const VERIFIER = "apple-verifier-0123456789abcdef";

const own = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const apple = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = apple.publicKey.export({ format: "jwk" });
const ENV: CoreEnv = {
  APP_ENV: "production", APPLE_TEAM_ID: "T", APPLE_KEY_ID: "k", APPLE_CLIENT_ID: WEB, APPLE_BUNDLE_ID: "app.push.mobile",
  APPLE_BOT_BUNDLE_ID: BOT, APPLE_PRIVATE_KEY: own.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
};

let pg: LivePg | undefined;
const subjects: Array<string> = [];
after(async () => {
  if (!pg) {return;}
  await pg.query("DELETE FROM users WHERE provider = 'apple' AND provider_subject = ANY($1::text[])", [subjects]);
  await pg.close();
});

type Fields = Record<string, string | number | boolean | null | undefined>;
const b64 = (value: Fields): string => Buffer.from(JSON.stringify(value)).toString("base64url");
const identityToken = (sub: string, aud: string, extra: Fields): string => {
  const claims = { iss: "https://appleid.apple.com", aud, sub, exp: Math.floor(Date.now() / 1000) + 600, jti: randomUUID(), ...extra };
  const input = `${b64({ alg: "RS256", kid: "apple-1" })}.${b64(claims)}`;
  return `${input}.${sign("sha256", Buffer.from(input), apple.privateKey).toString("base64url")}`;
};

let webToken = "";
// Apple's token answer and the server's settings, for the tests that change them.
let refreshToken: string | null = "rt-1";
let settings: CoreEnv = ENV;
let breaking = "";
let revokeStatus = 200;
const asked: Array<{ url: string; form: URLSearchParams }> = [];
const fetchImpl: typeof fetch = async (input, init) => {
  const url = String(input);
  if (url.endsWith("/auth/keys")) {return Response.json({ keys: [{ kty: "RSA", kid: "apple-1", alg: "RS256", use: "sig", n: jwk.n, e: jwk.e }] });}
  asked.push({ url, form: new URLSearchParams(String(init?.body ?? "")) });
  return url.endsWith("/auth/revoke")
    ? new Response(null, { status: revokeStatus })
    : Response.json({ id_token: webToken, refresh_token: refreshToken ?? undefined });
};

// The rate limit is faked: its rows are shared with every other test file of the database.
const broken = (query: LivePg["query"]): LivePg["query"] => (sql, params) => {
  if (sql.includes("rate_limits")) {return Promise.resolve({ rows: [{ hits: 1 }], rowCount: 1 });}
  if (breaking && sql.includes(breaking)) {throw new Error("database away");}
  return query(sql, params);
};

const call = async (path: string, init?: RequestInit, root = "/api/v1/auth"): Promise<Response> => {
  resetLimits();
  resetAppleJwks();
  pg ??= await livePg(URL_ ?? "");
  return handle(new Request("https://core.example" + root + path, init), settings, { query: broken(pg.query), transaction: pg.transaction, fetch: fetchImpl });
};
const json = (body: Fields): RequestInit => ({ method: "POST", headers: { "content-type": "application/json", "idempotency-key": randomUUID() }, body: JSON.stringify(body) });

type Session = { data: { accessToken: string; user: { id: string } } };
const sessionOf = async (res: Response): Promise<Session["data"]> => {
  assert.equal(res.status, 200);
  const body: Session = await res.json();
  return body.data;
};
const userOf = async (res: Response): Promise<string> => (await sessionOf(res)).user.id;

const signInInApp = async (sub: string, mail: Fields): Promise<Session["data"]> => {
  const nonce = randomUUID();
  const token = identityToken(sub, BOT, { nonce: createHash("sha256").update(nonce).digest("hex"), ...mail });
  return sessionOf(await call("/apple/native", json({ identityToken: token, nonce })));
};
const inApp = async (sub: string, mail: Fields): Promise<string> => (await signInInApp(sub, mail)).user.id;

const onWeb = async (sub: string, mail: Fields): Promise<string> => {
  const challenge = await pkceChallenge(VERIFIER);
  const started = await call(`/apple/start?codeChallengeMethod=S256&codeChallenge=${challenge}&redirectUri=${encodeURIComponent("push://auth/callback")}`);
  const start: { data: { state: string } } = await started.json();
  webToken = identityToken(sub, WEB, mail);
  const back = await call("/apple/callback", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: "c", state: start.data.state }),
  });
  assert.equal(back.status, 302);
  const code = new URL(back.headers.get("location") ?? "").searchParams.get("code");
  return userOf(await call("/exchange", json({ code, codeVerifier: VERIFIER })));
};

const subject = (): string => {
  const made = "pg-" + randomUUID();
  subjects.push(made);
  return made;
};
const mail = () => ({ email: `${randomUUID()}@privaterelay.appleid.com`, email_verified: true });
const accounts = async (sub: string): Promise<number> =>
  Number((await pg!.query("SELECT count(*) AS n FROM users WHERE provider = 'apple' AND provider_subject = $1", [sub])).rows[0]?.n);

test("an account made in the app is the one the web signs in to", { skip: URL_ ? false : SKIP }, async () => {
  for (const second of [mail(), {}, null]) {
    const sub = subject();
    const first = mail();
    const made = await inApp(sub, first);
    assert.equal(await onWeb(sub, second ?? first), made);
    assert.equal(await accounts(sub), 1);
  }
});

test("an account made on the web is the one the app signs in to, and another subject gets its own", { skip: URL_ ? false : SKIP }, async () => {
  const sub = subject();
  const made = await onWeb(sub, mail());
  assert.equal(await inApp(sub, {}), made);
  assert.equal(await accounts(sub), 1);
  const other = subject();
  assert.notEqual(await onWeb(other, mail()), made);
  assert.equal(await accounts(other), 1);
});

// Deletes a new account as an app would, with the authorization code Apple gave that app.
const deleteWithCode = async (client: Record<string, string>): Promise<Response> => {
  const { accessToken } = await signInInApp(subject(), mail());
  asked.length = 0;
  return call("/me", {
    method: "DELETE",
    headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json", ...client },
    body: JSON.stringify({ appleAuthorizationCode: "from-the-app" }),
  }, "/api/v1");
};

test("deleting the account revokes the grant of Push Bot, and a refusal does not stop the deletion", { skip: URL_ ? false : SKIP }, async () => {
  for (const status of [200, 400]) {
    revokeStatus = status;
    const res = await deleteWithCode({ "x-client-app": " Push-Bot " });
    assert.equal(res.status, 204);
    assert.deepEqual(asked.map((one) => [one.url, one.form.get("client_id")]), [
      ["https://appleid.apple.com/auth/token", BOT],
      ["https://appleid.apple.com/auth/revoke", BOT],
    ]);
    assert.equal(asked[0]?.form.get("code"), "from-the-app");
    assert.equal(asked[1]?.form.get("token"), "rt-1");
  }
});

test("a code from another app never reaches Apple, and the account is still deleted", { skip: URL_ ? false : SKIP }, async (t) => {
  const logged: Array<string> = [];
  t.mock.method(console, "warn", (line: string) => { logged.push(line); });
  const others: Array<Record<string, string>> = [{}, { "x-client-app": "push" }];
  for (const client of others) {
    const res = await deleteWithCode(client);
    assert.equal(res.status, 204);
    assert.deepEqual(asked, []);
  }
  assert.deepEqual(logged, others.map(() => "auth: apple revoke skipped, not a push-bot request"));
});

test("a first sign-in on the web answers with the name Apple sent, and stores it", { skip: URL_ ? false : SKIP }, async () => {
  const challenge = await pkceChallenge(VERIFIER);
  const started = await call(`/apple/start?codeChallengeMethod=S256&codeChallenge=${challenge}&redirectUri=${encodeURIComponent("push://auth/callback")}`);
  const start: { data: { state: string } } = await started.json();
  webToken = identityToken(subject(), WEB, mail());
  const back = await call("/apple/callback", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: "c", state: start.data.state, user: JSON.stringify({ name: { firstName: "Ada", lastName: "Lovelace" } }) }),
  });
  const code = new URL(back.headers.get("location") ?? "").searchParams.get("code");
  const answer = await call("/exchange", json({ code, codeVerifier: VERIFIER }));
  const body: { data: { user: { id: string; displayName: string } } } = await answer.json();
  const row = (await pg!.query("SELECT display_name FROM users WHERE id = $1", [body.data.user.id])).rows[0];
  assert.deepEqual([body.data.user.displayName, row?.display_name], ["Ada Lovelace", "Ada Lovelace"]);
});

const RETRY_ENV: CoreEnv = { ...ENV, TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"), APPLE_TOKEN_KEEP: "true" };
const waiting = async (userId: string): Promise<Array<{ provider?: unknown; attempts?: unknown; sealed?: unknown }>> =>
  (await pg!.query("SELECT provider, attempts, encode(token_ciphertext, 'escape') AS sealed FROM oauth_revocations WHERE user_id = $1", [userId])).rows;

// A new account is deleted while Apple refuses the revoke; the grant then waits for the hourly run.
const leftWaiting = async (): Promise<string> => {
  const { accessToken, user } = await signInInApp(subject(), mail());
  revokeStatus = 500;
  asked.length = 0;
  resetLimits();
  const res = await handle(new Request("https://core.example/api/v1/me", {
    method: "DELETE",
    headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json", "x-client-app": "push-bot" },
    body: JSON.stringify({ appleAuthorizationCode: "from-the-app" }),
  }), RETRY_ENV, { query: broken(pg!.query), transaction: pg!.transaction, fetch: fetchImpl });
  assert.equal(res.status, 204);
  return user.id;
};

// The shared database holds the waiting rows of other test files: the run is shown this person's only.
const hourly = async (userId: string): Promise<void> => {
  await pg!.query("UPDATE oauth_revocations SET next_attempt_at = now() - interval '1 minute' WHERE user_id = $1", [userId]);
  const own: LivePg["query"] = (sql, params = []) => (sql.includes("ORDER BY next_attempt_at")
    ? pg!.query(sql.replace("WHERE next_attempt_at <= $1", `WHERE user_id = '${userId}' AND next_attempt_at <= $1`), params)
    : pg!.query(sql, params));
  asked.length = 0;
  await retryRevocations({ query: own, fetch: fetchImpl }, RETRY_ENV, new Date());
};

test("a revoke Apple did not take is tried again every hour, with the same client id, until it does", { skip: URL_ ? false : SKIP }, async (t) => {
  t.mock.method(console, "error", () => {});
  const userId = await leftWaiting();
  const [row] = await waiting(userId);
  assert.equal(row?.provider, "apple");
  assert.doesNotMatch(String(row?.sealed), /rt-1|app\.push/);
  await hourly(userId);
  assert.deepEqual((await waiting(userId)).map((one) => one.attempts), [1]);
  revokeStatus = 200;
  await hourly(userId);
  assert.deepEqual(asked.map((one) => [one.url, one.form.get("client_id"), one.form.get("token"), one.form.get("token_type_hint")]),
    [["https://appleid.apple.com/auth/revoke", BOT, "rt-1", "refresh_token"]]);
  assert.deepEqual(await waiting(userId), []);
});

test("the waiting Apple token goes when the hourly run gives up, and when the account is restored", { skip: URL_ ? false : SKIP }, async (t) => {
  t.mock.method(console, "error", () => {});
  const given = await leftWaiting();
  await pg!.query("UPDATE oauth_revocations SET attempts = 47 WHERE user_id = $1", [given]);
  await hourly(given);
  assert.deepEqual(await waiting(given), []);
  const restored = await leftWaiting();
  await pg!.query("UPDATE users SET deletion_requested_at = NULL WHERE id = $1", [restored]);
  await hourly(restored);
  assert.deepEqual(asked, []);
  assert.deepEqual(await waiting(restored), []);
});

const SECRET = "rt-web-secret";
type Signed = { status: number; id: string; code: string };

// A whole web sign-in with `env`, whose exchange code is read back to see what stays on it.
const webSignIn = async (sub: string, address: Fields, env: CoreEnv = RETRY_ENV, atExchange: CoreEnv = env): Promise<Signed> => {
  settings = env;
  try {
    const challenge = await pkceChallenge(VERIFIER);
    const started = await call(`/apple/start?codeChallengeMethod=S256&codeChallenge=${challenge}&redirectUri=${encodeURIComponent("push://auth/callback")}`);
    const start: { data: { state: string } } = await started.json();
    webToken = identityToken(sub, WEB, address);
    const back = await call("/apple/callback", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: "c", state: start.data.state }),
    });
    const code = new URL(back.headers.get("location") ?? "").searchParams.get("code") ?? "";
    settings = atExchange;
    const answer = await call("/exchange", json({ code, codeVerifier: VERIFIER }));
    const text = await answer.text();
    assert.doesNotMatch(text, new RegExp(SECRET));
    const body: { data?: { user: { id: string } } } = JSON.parse(text);
    return { status: answer.status, id: body.data?.user.id ?? "", code };
  } finally {
    settings = ENV;
    breaking = "";
  }
};

const storedGrant = async (userId: string): Promise<{ clientId: string; token: string; hint: string } | null> => {
  const row = (await pg!.query("SELECT encode(token_ciphertext, 'base64') AS ct, encode(token_nonce, 'base64') AS nonce FROM apple_sign_in_tokens WHERE user_id = $1", [userId])).rows[0];
  if (!row) {return null;}
  const key = await masterKey(RETRY_ENV.TOKEN_ENCRYPTION_KEY ?? "");
  const grant: { clientId: string; token: string; hint: string } = JSON.parse(await open(key, row.ct, row.nonce, userId, "apple"));
  return grant;
};

type OnCode = { apple_token_ciphertext?: unknown; apple_token_nonce?: unknown } | undefined;
const onCode = async (code: string): Promise<OnCode> =>
  (await pg!.query("SELECT apple_token_ciphertext, apple_token_nonce FROM exchange_codes WHERE code = $1", [code])).rows[0];
const EMPTY = { apple_token_ciphertext: null, apple_token_nonce: null };

const consoleLines = (t: TestContext): Array<string> => {
  const lines: Array<string> = [];
  for (const level of ["log", "info", "warn", "error"] as const) {
    t.mock.method(console, level, (...args: Array<unknown>) => { lines.push(args.join(" ")); });
  }
  return lines;
};

test("a web sign-in keeps Apple's token sealed for the account, a later one replaces it, and the code keeps none", { skip: URL_ ? false : SKIP }, async (t) => {
  const lines = consoleLines(t);
  const [sub, address] = [subject(), mail()];
  refreshToken = SECRET;
  const first = await webSignIn(sub, address);
  assert.equal(first.status, 200);
  assert.deepEqual(await storedGrant(first.id), { clientId: WEB, token: SECRET, hint: "refresh_token" });
  assert.deepEqual(await onCode(first.code), EMPTY);
  refreshToken = `${SECRET}-2`;
  const second = await webSignIn(sub, address);
  assert.equal(second.id, first.id);
  assert.equal((await storedGrant(first.id))?.token, `${SECRET}-2`);
  refreshToken = "rt-1";
  assert.doesNotMatch(lines.join("\n"), new RegExp(SECRET));
});

test("with the setting off nothing is kept, not on the web and not for a retry of the app's deletion", { skip: URL_ ? false : SKIP }, async (t) => {
  t.mock.method(console, "error", () => {});
  refreshToken = SECRET;
  for (const APPLE_TOKEN_KEEP of ["false", undefined]) {
    const made = await webSignIn(subject(), mail(), { ...RETRY_ENV, APPLE_TOKEN_KEEP });
    assert.equal(made.status, 200);
    assert.equal(await storedGrant(made.id), null);
    assert.deepEqual(await onCode(made.code), EMPTY);
  }
  refreshToken = "rt-1";
  const { accessToken, user } = await signInInApp(subject(), mail());
  revokeStatus = 500;
  resetLimits();
  const res = await handle(new Request("https://core.example/api/v1/me", {
    method: "DELETE",
    headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json", "x-client-app": "push-bot" },
    body: JSON.stringify({ appleAuthorizationCode: "from-the-app" }),
  }), { ...RETRY_ENV, APPLE_TOKEN_KEEP: "false" }, { query: broken(pg!.query), transaction: pg!.transaction, fetch: fetchImpl });
  revokeStatus = 200;
  assert.equal(res.status, 204);
  assert.deepEqual(await waiting(user.id), []);
});

test("a token that cannot be kept never stops the sign-in, and is not logged", { skip: URL_ ? false : SKIP }, async (t) => {
  const lines = consoleLines(t);
  // The last value is the server's key at the exchange: one that cannot open what the callback sealed.
  const cases: Array<[string | null, CoreEnv, string, CoreEnv?]> = [
    [null, RETRY_ENV, ""],
    [SECRET, RETRY_ENV, "", { ...RETRY_ENV, TOKEN_ENCRYPTION_KEY: "another" }],
    [SECRET, { ...RETRY_ENV, TOKEN_ENCRYPTION_KEY: undefined }, ""],
    [SECRET, RETRY_ENV, "SET apple_token_ciphertext = decode"],
    [SECRET, RETRY_ENV, "INSERT INTO apple_sign_in_tokens"],
  ];
  for (const [token, env, statement, atExchange] of cases) {
    refreshToken = token;
    breaking = statement;
    const made = await webSignIn(subject(), mail(), env, atExchange);
    assert.equal(made.status, 200);
    assert.equal(await storedGrant(made.id), null);
    assert.deepEqual(await onCode(made.code), EMPTY);
  }
  refreshToken = "rt-1";
  assert.doesNotMatch(lines.join("\n"), new RegExp(SECRET));
});

// What the purge leaves: the sealed grant of an account that is gone.
const purged = async (): Promise<string> => {
  const userId = randomUUID();
  const sealed = await seal(await masterKey(RETRY_ENV.TOKEN_ENCRYPTION_KEY ?? ""), JSON.stringify({ clientId: WEB, token: SECRET, hint: "refresh_token" }), userId, "apple");
  await pg!.query("INSERT INTO oauth_revocations (id, user_id, provider, token_ciphertext, token_nonce, next_attempt_at) VALUES ($1, $2, 'apple', decode($3, 'base64'), decode($4, 'base64'), now())", [randomUUID(), userId, sealed.ct, sealed.nonce]);
  return userId;
};

test("the grant of an account that is gone is revoked, tried again, and dropped after the last try", { skip: URL_ ? false : SKIP }, async (t) => {
  const lines = consoleLines(t);
  const userId = await purged();
  revokeStatus = 500;
  await hourly(userId);
  assert.deepEqual((await waiting(userId)).map((one) => one.attempts), [1]);
  revokeStatus = 200;
  await hourly(userId);
  assert.deepEqual(asked.map((one) => [one.url, one.form.get("client_id"), one.form.get("token"), one.form.get("token_type_hint")]),
    [["https://appleid.apple.com/auth/revoke", WEB, SECRET, "refresh_token"]]);
  assert.deepEqual(await waiting(userId), []);
  const given = await purged();
  await pg!.query("UPDATE oauth_revocations SET attempts = 47 WHERE user_id = $1", [given]);
  revokeStatus = 500;
  await hourly(given);
  revokeStatus = 200;
  assert.deepEqual(await waiting(given), []);
  assert.doesNotMatch(lines.join("\n"), new RegExp(SECRET));
});
