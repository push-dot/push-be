// Sign-ins through Apple, Google and GitHub with several started at once, and consent changes beside another
// person's rows. Real routes on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { after, before, test } from "node:test";

import { masterKey, pkceChallenge } from "../src/crypto.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import { isJsonObject } from "../src/json.ts";
import type { JsonObject } from "../src/json.ts";
import { resetAppleJwks } from "../src/routes/apple-auth.ts";
import { NEWEST_TERMS_VERSION } from "../src/terms-versions.ts";
import { open } from "../src/token-seal.ts";
import { liveApi } from "../test-support/live-api.ts";
import type { LiveApi } from "../test-support/live-api.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };
const own = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const apple = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = apple.publicKey.export({ format: "jwk" });
const MASTER = Buffer.alloc(32, 7).toString("base64");
const WEB = "app.push.web";
const APP = "app.push.mobile";
const ENV: CoreEnv = {
  APP_ENV: "production", APPLE_TEAM_ID: "T", APPLE_KEY_ID: "k", APPLE_CLIENT_ID: WEB, APPLE_BUNDLE_ID: APP,
  APPLE_PRIVATE_KEY: own.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  APPLE_TOKEN_KEEP: "true", TOKEN_ENCRYPTION_KEY: MASTER, AI_SHARED_SECRET: "test-secret",
  GOOGLE_CLIENT_ID: "g", GOOGLE_CLIENT_SECRET: "s", GITHUB_CLIENT_ID: "h", GITHUB_CLIENT_SECRET: "s",
  OAUTH_REDIRECT_ORIGINS: "https://web.example",
};
const VERIFIER = "verifier-0123456789abcdefghijklmnop";
const RUN = randomUUID();

let api: LiveApi;
before(async () => { if (URL_) {api = await liveApi(URL_, ENV);} });
after(async () => {
  await api?.run("DELETE FROM users WHERE provider_subject LIKE $1", [`%${RUN}`]);
  await api?.pg.close();
});

type Claims = Record<string, string | number | boolean | undefined>;
type Fields = Record<string, string | number | boolean>;
const b64 = (value: Fields): string => Buffer.from(JSON.stringify(value)).toString("base64url");
const identityToken = (aud: string, claims: Claims): string => {
  const input = `${b64({ alg: "RS256", kid: "apple-1" })}.${b64({ iss: "https://appleid.apple.com", aud, exp: Math.floor(Date.now() / 1000) + 600, ...claims })}`;
  return `${input}.${sign("sha256", Buffer.from(input), apple.privateKey).toString("base64url")}`;
};

type Who = { sub: string; email?: string; verified?: boolean; primaryVerified?: boolean; claims?: Claims };
/** What the three providers answer for one person. */
const provider = (who: Who): typeof fetch => async (input) => {
  const url = String(input);
  if (url.endsWith("/auth/keys")) {return Response.json({ keys: [{ kty: "RSA", kid: "apple-1", alg: "RS256", use: "sig", n: jwk.n, e: jwk.e }] });}
  if (url.includes("/auth/token")) {return Response.json({ id_token: identityToken(WEB, { sub: who.sub, ...who.claims }), refresh_token: `refresh-of-${who.sub}` });}
  if (url.includes("token")) {return Response.json({ access_token: "at" });}
  if (url.endsWith("/user/emails")) {return Response.json([{ email: who.email, primary: true, verified: who.primaryVerified ?? true }]);}
  return Response.json({ sub: who.sub, id: who.sub, name: "Ada", email: who.email, email_verified: who.verified ?? true });
};

type Answer = { status: number; location: URL; code: string; data: JsonObject };
const send = async (path: string, init: RequestInit = {}, deps: Partial<Deps> = {}): Promise<Answer> => {
  resetAppleJwks();
  const res = await handle(new Request("https://core.example/api/v1" + path, init), ENV, {
    query: async (sql, params) => (sql.includes("rate_limits") ? { rows: [{ hits: 1 }], rowCount: 1 } : api.pg.query(sql, params)),
    transaction: api.pg.transaction, ...deps,
  });
  const parsed: unknown = JSON.parse(await res.text() || "{}");
  const body = isJsonObject(parsed) ? parsed : {};
  return { status: res.status, location: new URL(res.headers.get("location") ?? "push://none"),
    code: isJsonObject(body.error) ? String(body.error.code) : "", data: isJsonObject(body.data) ? body.data : {} };
};
const post = (path: string, body: Record<string, string | null>, deps: Partial<Deps> = {}): Promise<Answer> =>
  send(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, deps);

const start = async (name: string, redirectUri = "push://auth/callback"): Promise<Answer> =>
  send(`/auth/${name}/start?${new URLSearchParams({ codeChallengeMethod: "S256", codeChallenge: await pkceChallenge(VERIFIER), redirectUri })}`);
const stateOf = async (name: string): Promise<string> => String((await start(name)).data.state);
const callback = (name: string, state: string, who: Who): Promise<Answer> => (name === "apple"
  ? send("/auth/apple/callback", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ code: "c", state }) }, { fetch: provider(who) })
  : send(`/auth/${name}/callback?code=c&state=${state}`, {}, { fetch: provider(who) }));
const exchange = (code: string | null): Promise<Answer> => post("/auth/exchange", { code, codeVerifier: VERIFIER });
/** The whole sign-in; the answer is the exchange's. */
const signIn = async (name: string, who: Who): Promise<Answer> => exchange((await callback(name, await stateOf(name), who)).location.searchParams.get("code"));
const userOf = (answer: Answer) => {
  assert.equal(answer.status, 200, answer.code);
  const user = answer.data.user;
  assert.ok(isJsonObject(user));
  return { id: String(user.id) };
};

const mail = (): string => `${randomUUID()}@mail.example`;

test("each callback ends only its own sign-in, while others are waiting", skip, async () => {
  for (const name of ["google", "apple"]) {
    const waiting = await stateOf(name);
    const mine = await stateOf(name);
    assert.ok((await callback(name, mine, { sub: `${name}-a-${RUN}`, email: mail() })).location.searchParams.get("code"), name);
    assert.ok((await callback(name, waiting, { sub: `${name}-b-${RUN}`, email: mail() })).location.searchParams.get("code"), name);
  }
});

test("an Apple state ends after its time", skip, async () => {
  const state = await stateOf("apple");
  await api.run("UPDATE oauth_states SET expires_at = now() - interval '1 second' WHERE state = $1", [state]);
  assert.equal((await callback("apple", state, { sub: `late-${RUN}` })).status, 401);
});

test("an identity token of another issuer, or of nobody, signs nobody in", skip, async () => {
  for (const claims of [{ sub: `iss-${RUN}`, iss: "https://appleid.example.com" }, { sub: "" }]) {
    const nonce = randomUUID();
    const token = identityToken(APP, { ...claims, nonce: createHash("sha256").update(nonce).digest("hex"), email: mail(), email_verified: true });
    const res = await post("/auth/apple/native", { identityToken: token, nonce }, { fetch: provider({ sub: "" }) });
    assert.equal(res.status, 401, JSON.stringify(claims));
  }
});

test("the token of a web sign-in with Apple is kept for its own account", skip, async () => {
  const [first, second] = [`keep-a-${RUN}`, `keep-b-${RUN}`];
  const codes: Array<string | null> = [];
  for (const sub of [first, second]) {
    codes.push((await callback("apple", await stateOf("apple"), { sub, claims: { email: mail(), email_verified: true } })).location.searchParams.get("code"));
  }
  for (const [at, sub] of [first, second].entries()) {
    const { id } = userOf(await exchange(codes[at]));
    const [row] = await api.run("SELECT encode(token_ciphertext,'base64') AS ct, encode(token_nonce,'base64') AS nonce FROM apple_sign_in_tokens WHERE user_id = $1", [id]);
    assert.match(await open(await masterKey(MASTER), row.ct, row.nonce, id, "apple"), new RegExp(`refresh-of-${sub}`));
  }
});

test("an account is found by the provider and the subject together", skip, async () => {
  const sub = `same-${RUN}`;
  const google = userOf(await signIn("google", { sub, email: mail() })).id;
  await api.run("INSERT INTO user_identities (user_id, provider, provider_subject) VALUES ($1,'google',$2) ON CONFLICT DO NOTHING", [google, sub]);
  assert.notEqual(userOf(await signIn("github", { sub, email: mail() })).id, google, "linked identity");

  const bare = `bare-${RUN}`;
  const first = userOf(await signIn("google", { sub: bare, email: mail() })).id;
  await api.run("DELETE FROM user_identities WHERE user_id = $1", [first]);
  assert.notEqual(userOf(await signIn("github", { sub: bare, email: mail() })).id, first, "account of the provider");
});

test("a mail Apple did not verify is not put on the account", skip, async () => {
  const nonce = randomUUID();
  const email = mail();
  const token = identityToken(APP, { sub: `unverified-${RUN}`, nonce: createHash("sha256").update(nonce).digest("hex"), email, email_verified: false });
  const res = await post("/auth/apple/native", { identityToken: token, nonce }, { fetch: provider({ sub: "" }) });
  assert.equal(res.status, 200, res.code);
  assert.deepEqual(await api.run("SELECT id FROM users WHERE lower(email) = $1", [email]), []);
});

test("a GitHub mail that GitHub did not verify is not taken", skip, async () => {
  assert.equal((await signIn("github", { sub: `raw-${RUN}`, email: mail(), primaryVerified: false })).code, "EMAIL_NOT_VERIFIED");
});

test("a sign-in goes back only to the callback path of an allowed origin", skip, async () => {
  assert.equal((await start("google", "https://web.example/auth/callback")).status, 200);
  for (const uri of ["https://web.example/elsewhere", "https://web.example/auth/callback?next=x", "https://web.example/auth/callback#x", "https://user@web.example/auth/callback"]) {
    assert.equal((await start("google", uri)).status, 400, uri);
  }
});

const person = async (): Promise<{ id: string; token: string }> => {
  const id = randomUUID();
  await api.run("INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1,'test',$2,'사람')", [id, `${id}-${RUN}`]);
  return { id, token: (await api.session(id)).access };
};
const agreed = async (id: string, version: string): Promise<void> => {
  await api.run("INSERT INTO user_consents (user_id, terms_version, age14_at, service_terms_at, privacy_at) VALUES ($1,$2,'2026-02-01','2026-02-01','2026-02-01')", [id, version]);
};

test("turning memory off deletes this person's memories only", skip, async () => {
  const [mine, theirs] = [await person(), await person()];
  for (const who of [mine, theirs]) {
    await agreed(who.id, NEWEST_TERMS_VERSION);
    const [conversation, message] = [randomUUID(), randomUUID()];
    await api.run("INSERT INTO conversations (id, user_id, title) VALUES ($1,$2,'t')", [conversation, who.id]);
    await api.run("INSERT INTO messages (id, user_id, conversation_id, role, text) VALUES ($1,$2,$3,'ASSISTANT','a')", [message, who.id, conversation]);
    await api.run("INSERT INTO conversation_memories (id, user_id, conversation_id, message_id, mode, text, embedding, embedding_model) VALUES ($1,$2,$3,$4,'chat','a', array_fill(0, ARRAY[1024])::vector, 'm')",
      [randomUUID(), who.id, conversation, message]);
  }
  assert.equal((await api.call("PUT", "/me/consents", { body: { conversationMemory: false }, token: mine.token })).status, 200);
  const left = await api.run("SELECT user_id FROM conversation_memories WHERE user_id = ANY($1::uuid[])", [[mine.id, theirs.id]]);
  assert.deepEqual(left.map((row) => row.user_id), [theirs.id]);
});

test("the AI agreement reads this person's unread scans only", skip, async () => {
  const [mine, theirs] = [await person(), await person()];
  const scans: Array<string> = [];
  for (const who of [mine, theirs]) {
    const id = randomUUID();
    scans.push(id);
    await api.run("INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, status, origin, created_at, text_quality) VALUES ($1,$2,'f','application/pdf',1,$3,$3,'STORED','UPLOAD', now(), 'UNREADABLE')",
      [id, who.id, id]);
  }
  assert.equal((await api.call("PUT", "/me/consents", { body: { aiTransfer: true, aiTransferVersion: "2.0" }, token: mine.token })).status, 200);
  const queued = JSON.stringify(await api.run("SELECT payload FROM ai_jobs WHERE user_id = ANY($1::uuid[])", [[mine.id, theirs.id]]));
  assert.ok(queued.includes(scans[0]), "the own scan is queued");
  assert.ok(!queued.includes(scans[1]), "another person's scan is not");
});

test("a newer agreement to the terms keeps the old one of its own person only", skip, async () => {
  const [mine, theirs] = [await person(), await person()];
  await agreed(mine.id, "1.1");
  await agreed(theirs.id, "1.1");
  const res = await api.call("PUT", "/me/consents/terms", { body: { age14: true, serviceTerms: true, privacy: true }, token: mine.token });
  assert.equal(res.status, 200);
  const rows = await api.run("SELECT c.user_id, c.terms_version, (SELECT count(*)::int FROM user_consent_history h WHERE h.user_id = c.user_id) AS kept FROM user_consents c WHERE c.user_id = ANY($1::uuid[])", [[mine.id, theirs.id]]);
  const byUser = new Map(rows.map((row) => [row.user_id, [row.terms_version, row.kept]]));
  assert.deepEqual(byUser.get(mine.id), ["1.3", 1]);
  assert.deepEqual(byUser.get(theirs.id), ["1.1", 0]);
});
