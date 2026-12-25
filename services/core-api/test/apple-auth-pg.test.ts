// Sign in with Apple on a migrated Postgres (BILLING_PG_URL), through the whole request path: the app and the web
// meet in one account for the same Apple subject, whatever mail the second token carries.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { after, test } from "node:test";

import { pkceChallenge } from "../src/crypto.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { resetAppleJwks } from "../src/routes/apple-auth.ts";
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
let revokeStatus = 200;
const asked: Array<{ url: string; form: URLSearchParams }> = [];
const fetchImpl: typeof fetch = async (input, init) => {
  const url = String(input);
  if (url.endsWith("/auth/keys")) {return Response.json({ keys: [{ kty: "RSA", kid: "apple-1", alg: "RS256", use: "sig", n: jwk.n, e: jwk.e }] });}
  asked.push({ url, form: new URLSearchParams(String(init?.body ?? "")) });
  return url.endsWith("/auth/revoke")
    ? new Response(null, { status: revokeStatus })
    : Response.json({ id_token: webToken, refresh_token: "rt-1" });
};

const call = async (path: string, init?: RequestInit, root = "/api/v1/auth"): Promise<Response> => {
  resetLimits();
  resetAppleJwks();
  pg ??= await livePg(URL_ ?? "");
  return handle(new Request("https://core.example" + root + path, init), ENV, { query: pg.query, transaction: pg.transaction, fetch: fetchImpl });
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
