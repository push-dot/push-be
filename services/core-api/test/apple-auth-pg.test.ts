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
const fetchImpl: typeof fetch = async (input) => (String(input).endsWith("/auth/keys")
  ? Response.json({ keys: [{ kty: "RSA", kid: "apple-1", alg: "RS256", use: "sig", n: jwk.n, e: jwk.e }] })
  : Response.json({ id_token: webToken }));

const call = async (path: string, init?: RequestInit): Promise<Response> => {
  resetLimits();
  resetAppleJwks();
  pg ??= await livePg(URL_ ?? "");
  return handle(new Request("https://core.example/api/v1/auth" + path, init), ENV, { query: pg.query, transaction: pg.transaction, fetch: fetchImpl });
};
const json = (body: Fields): RequestInit => ({ method: "POST", headers: { "content-type": "application/json", "idempotency-key": randomUUID() }, body: JSON.stringify(body) });

type Session = { data: { user: { id: string } } };
const userOf = async (res: Response): Promise<string> => {
  assert.equal(res.status, 200);
  const body: Session = await res.json();
  return body.data.user.id;
};

const inApp = async (sub: string, mail: Fields): Promise<string> => {
  const nonce = randomUUID();
  const token = identityToken(sub, BOT, { nonce: createHash("sha256").update(nonce).digest("hex"), ...mail });
  return userOf(await call("/apple/native", json({ identityToken: token, nonce })));
};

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
