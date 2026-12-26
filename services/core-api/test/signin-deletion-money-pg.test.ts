// Sign-in, account clean-up and sign-up races that need a second writer or an older database to reach.
// Real routes on a migrated Postgres (BILLING_PG_URL); outside services are fakes.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomInt, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import type { Query, Row, Transaction } from "../src/db.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import { sha256Hex } from "../src/http.ts";
import type { Mail } from "../src/mail/mailer.ts";
import { retryRevocations } from "../src/oauth-revocations.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { TERMS_VERSION } from "../src/terms-versions.ts";
import { open as unseal, seal } from "../src/token-seal.ts";
import { masterKey } from "../src/crypto.ts";
import { GITHUB_USER_PURPOSE } from "../src/github-user.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };
const KEY = Buffer.alloc(32, 7).toString("base64");

let db: BotsPg | undefined;
const emails: Array<string> = [];
const phones: Array<string> = [];
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => {
  if (!db) {return;}
  await db.pg.query("DELETE FROM users WHERE email = ANY($1::text[]) OR phone = ANY($2::text[])", [emails, phones]);
  await db.close();
});

const sql = async (text: string, params: Array<unknown> = []): Promise<Array<Row>> => (await db!.pg.query(text, params)).rows;
const count = async (text: string, params: Array<unknown>): Promise<number> => Number((await sql(text, params))[0].n);
const address = (): string => { const email = `${randomUUID()}@gap144.test`; emails.push(email); return email; };
const freshPhone = (): string => { const phone = `+8210${String(randomInt(1e8)).padStart(8, "0")}`; phones.push(phone); return phone; };
const ip = (): string => `10.${randomInt(250)}.${randomInt(250)}.${randomInt(250)}`;

type Data = { token?: string; user?: { id: string } };
type Reply = { status: number; code: string; data: Data; location: string };

const open = async (method: string, path: string, body: unknown, env: CoreEnv = {}, extra: Partial<Deps> = {}, from = ip()): Promise<Reply> => {
  resetLimits();
  const res = await handle(new Request("https://core.example/api/v1" + path, {
    method, headers: { "content-type": "application/json", "cf-connecting-ip": from, "idempotency-key": randomUUID() },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), { APP_ENV: "production", APP_WEB_ORIGIN: "https://web.example", ...env }, { query: db!.pg.query, transaction: db!.pg.transaction, now: () => new Date(), ...extra });
  const text = await res.text();
  const json: { data?: Data; error?: { code?: string } } = text ? JSON.parse(text) : {};
  return { status: res.status, code: json.error?.code ?? "", data: json.data ?? {}, location: res.headers.get("location") ?? "" };
};

/** The route's statements, with `first` run once just before the first one that matches: a second writer, or a fault. */
type Second = { query: Query; transaction: Transaction };
type Params = Parameters<Query>[1];
const just = (match: RegExp, first: (text: string, params: NonNullable<Params>) => Promise<object | void>): Second => {
  let done = false;
  const wrap = (inner: Query): Query => async (text, params = []) => {
    if (!done && match.test(text)) {
      done = true;
      await first(text, params);
    }
    return inner(text, params);
  };
  return { query: wrap(db!.pg.query), transaction: (work) => db!.pg.transaction!((q) => work(wrap(q))) };
};
const fails = (code: string) => async (): Promise<never> => { throw Object.assign(new Error("database refused"), { code }); };

const mails: Array<string> = [];
const mailer = { send: async (mail: Mail) => { mails.push(mail.text); } };
const codeIn = (text: string | undefined): string => text?.match(/\d{6}/)?.[0] ?? "";

const account = (email: string) => ({ email, displayName: "Ada", accountType: "EMPLOYER", agreeTerms: true });

/** Signs up to the point where the mailed code was checked, and returns the token that sets the password. */
const checkedSignup = async (email: string): Promise<string> => {
  assert.equal((await open("POST", "/auth/email/signup", account(email), {}, { mailer })).status, 202);
  const checked = await open("POST", "/auth/email/signup/code", { email, code: codeIn(mails.at(-1)) });
  assert.equal(checked.status, 200, checked.code);
  return String(checked.data.token);
};
const password = `pw-${randomUUID()}`;
const userWith = (email: string, employer = false) => db!.pg.query(
  "INSERT INTO users (id, provider, provider_subject, display_name, is_employer, email) VALUES ($1::uuid, 'test', $1::uuid::text, 'first', $2, $3)",
  [randomUUID(), employer, email]);

test("a signup with no usable email address is refused before anything is mailed", skip, async () => {
  const before = mails.length;
  for (const email of ["nobody", "a b@example.com", 7]) {
    const res = await open("POST", "/auth/email/signup", { ...account("x@y.zz"), email }, {}, { mailer });
    assert.deepEqual([res.status, res.code], [400, "VALIDATION_ERROR"], String(email));
  }
  assert.equal(mails.length, before);
});

test("a signup works on a database that still allows one pending row per address", skip, async () => {
  const email = address();
  const old = just(/INSERT INTO email_signups/, fails("23505"));
  const res = await open("POST", "/auth/email/signup", account(email), {}, { ...old, mailer });
  assert.equal(res.status, 202, res.code);
  assert.equal(await count("SELECT count(*)::int AS n FROM email_signups WHERE email = $1", [email]), 1);
});

test("an email code two requests check at once works for one of them only", skip, async () => {
  const email = address();
  assert.equal((await open("POST", "/auth/email/signup", account(email), {}, { mailer })).status, 202);
  const code = codeIn(mails.at(-1));
  const twice = just(/UPDATE contact_email_codes SET consumed_at/, (text, params) => db!.pg.query(text, [...params]));
  const res = await open("POST", "/auth/email/signup/code", { email, code }, {}, twice);
  assert.deepEqual([res.status, res.code, res.data.token], [400, "EMAIL_CODE_INVALID", undefined]);
});

const EMPLOYER_ENV: CoreEnv = { NTS_SERVICE_KEY: "nts-key" };
const nts = (async (input: RequestInfo | URL) => {
  const row = String(input instanceof Request ? input.url : input).includes("/validate") ? { valid: "01" } : { b_stt_cd: "01" };
  return new Response(JSON.stringify({ data: [row] }), { status: 200 });
}) as typeof fetch;
const business = (token: string) => ({ token, bNo: `7${String(randomInt(1e9)).padStart(9, "0")}`, startDt: "20200101", pNm: "김대표", bNm: "푸시 테스트" });

test("the eleventh business check from one address in a minute is refused", skip, async () => {
  const token = await checkedSignup(address());
  const from = ip();
  const statuses: Array<number> = [];
  for (let n = 0; n < 11; n += 1) {
    statuses.push((await open("POST", "/auth/email/signup/business", business(token), EMPLOYER_ENV, { fetch: nts }, from)).status);
  }
  assert.deepEqual(statuses, [200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 429]);
});

test("an employer account raced by another of the same address or business number says which", skip, async () => {
  const texts: Array<string> = [];
  const sms = { send: async (_to: string, code: string) => { texts.push(code); } };
  const ready = async (email: string) => {
    const token = await checkedSignup(email);
    const form = business(token);
    const phone = freshPhone();
    assert.equal((await open("POST", "/auth/email/signup/business", form, EMPLOYER_ENV, { fetch: nts })).status, 200);
    assert.equal((await open("POST", "/auth/email/signup/phone/send", { token, phone }, EMPLOYER_ENV, { sms })).status, 202);
    assert.equal((await open("POST", "/auth/email/signup/phone", { token, phone, code: texts.at(-1) }, EMPLOYER_ENV)).status, 200);
    return { token, bNo: form.bNo };
  };
  const taken = address();
  const first = await ready(taken);
  const sameAddress = await open("POST", "/auth/email/verify", { token: first.token, password }, EMPLOYER_ENV,
    just(/INSERT INTO users/, () => userWith(taken, true)));
  assert.deepEqual([sameAddress.status, sameAddress.code], [409, "EMAIL_TAKEN"]);

  const second = await ready(address());
  const company = randomUUID();
  const sameBusiness = await open("POST", "/auth/email/verify", { token: second.token, password }, EMPLOYER_ENV,
    just(/INSERT INTO users/, () => sql("INSERT INTO companies (id, name, b_no) VALUES ($1, 'first', $2)", [company, second.bNo])));
  await sql("DELETE FROM companies WHERE id = $1", [company]);
  assert.deepEqual([sameBusiness.status, sameBusiness.code], [409, "COMPANY_EXISTS"]);
});

test("an invitation signup raced by an account with the invited address answers EMAIL_TAKEN", skip, async () => {
  const boss = await db!.employer("초대 회사", address());
  await sql("UPDATE companies SET plan = 'ULTRA' WHERE id = $1", [boss.companyId]);
  const email = address();
  const links: Array<string> = [];
  const invited = await db!.call(boss, "POST", "/companies/me/invites", { email },
    { mailer: { send: async (mail: Mail) => { links.push(/\/invites\/([^\s"<]+)/.exec(mail.text)?.[1] ?? ""); } } });
  assert.equal(invited.status, 201);
  const form = { token: links.at(-1), displayName: "초대 받은 사람", password, agreeTerms: true, termsVersion: TERMS_VERSION };
  const res = await open("POST", "/auth/email/signup/invite", form, { AI_SHARED_SECRET: "test-secret" }, just(/INSERT INTO users/, () => userWith(email)));
  assert.deepEqual([res.status, res.code], [409, "EMAIL_TAKEN"]);
});

test("a phone sign-in raced by the same phone signs in to the account made first", skip, async () => {
  const phone = freshPhone();
  const id = randomUUID();
  await sql("INSERT INTO phone_codes (id, phone, code_hash, expires_at, attempts, sent_at) VALUES ($1, $2, $3, now() + interval '3 minutes', 0, now())",
    [id, phone, await sha256Hex(`${id}:123456`)]);
  const rival = randomUUID();
  const raced = just(/INSERT INTO users/, (text, params) => db!.pg.query(text, [rival, ...params.slice(1)]));
  const res = await open("POST", "/auth/phone/verify", { phone, code: "123456" }, {}, raced);
  assert.equal(res.status, 200, res.code);
  assert.equal(res.data.user?.id, rival);
  await sql("DELETE FROM phone_codes WHERE phone = $1", [phone]);
});

const GOOGLE_ENV: CoreEnv = { GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "secret", GOOGLE_GMAIL_BETA_ENABLED: "true", TOKEN_ENCRYPTION_KEY: KEY };

test("a Google connect callback takes only a live state made for connecting Google", skip, async () => {
  const user = await db!.person("PRO");
  let exchanges = 0;
  const google: typeof fetch = async () => { exchanges += 1; return Response.json({ access_token: "a", refresh_token: "r", expires_in: 3600 }); };
  for (const [purpose, lasts] of [["GOOGLE", "-1 minute"], ["DRIVE", "5 minutes"]]) {
    const state = randomUUID();
    await sql("INSERT INTO oauth_states (state, provider, code_challenge, redirect_uri, expires_at, user_id, purpose) VALUES ($1, 'google', 'c', 'https://core.example/cb', now() + $2::interval, $3, $4)",
      [state, lasts, user.id, purpose]);
    const res = await open("GET", `/integrations/google/callback?code=x&state=${state}`, undefined, GOOGLE_ENV, { fetch: google });
    assert.deepEqual([res.status, res.code], [401, "UNAUTHENTICATED"], purpose);
  }
  assert.equal(exchanges, 0);
  assert.equal(await count("SELECT count(*)::int AS n FROM integration_codes WHERE user_id = $1", [user.id]), 0);
});

const githubAs = (subject: string): typeof fetch => async (input) => {
  const url = String(input);
  if (url.endsWith("/user/emails")) {return Response.json([]);}
  return Response.json(url.includes("access_token") ? { access_token: "t" } : { id: subject, login: "ada" });
};

test("a web sign-in works on a database without the picture column", skip, async () => {
  const state = randomUUID();
  await sql("INSERT INTO oauth_states (state, provider, code_challenge, redirect_uri, expires_at, final_uri) VALUES ($1, 'github', 'c', 'https://core.example/cb', now() + interval '5 minutes', 'push://auth/callback')", [state]);
  const subject = randomUUID();
  const github = githubAs(subject);
  const res = await open("GET", `/auth/github/callback?code=x&state=${state}`, undefined,
    { GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "secret" }, { ...just(/INSERT INTO exchange_codes.*picture/s, fails("42703")), fetch: github });
  const code = new URL(res.location).searchParams.get("code");
  assert.ok(code, `${res.status} ${res.location}`);
  assert.equal(await count("SELECT count(*)::int AS n FROM exchange_codes WHERE code = $1", [code]), 1);
});

test("an Apple web sign-in finishes when its kept token cannot be read", skip, async () => {
  const user = await db!.person("FREE");
  const code = randomUUID();
  const codeVerifier = "v".repeat(43);
  const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier))).toString("base64url");
  await sql("INSERT INTO exchange_codes (code, user_id, code_challenge, expires_at, provider) VALUES ($1, $2, $3, now() + interval '5 minutes', 'apple')",
    [code, user.id, challenge]);
  const res = await open("POST", "/auth/exchange", { code, codeVerifier }, { APPLE_TOKEN_KEEP: "true", TOKEN_ENCRYPTION_KEY: KEY },
    just(/apple_token_ciphertext IS NOT NULL/, fails("42703")));
  assert.equal(res.status, 200, res.code);
});

/** Older than any other test's row, so a run at DUE_AT sees only the rows made here. */
const DUE_AT = new Date("1999-01-02T00:00:00Z");
const waiting = async (provider: string, ct: string, nonce: string, userId: string): Promise<string> => {
  const id = randomUUID();
  await sql("INSERT INTO oauth_revocations (id, user_id, provider, token_ciphertext, token_nonce, attempts, next_attempt_at) VALUES ($1, $2, $3, decode($4, 'base64'), decode($5, 'base64'), 0, '1999-01-01')",
    [id, userId, provider, ct, nonce]);
  return id;
};

const refreshThenFail: typeof fetch = async (input) => (String(input).endsWith("/access_token")
  ? Response.json({ access_token: "gha", refresh_token: "ghr_new" })
  : new Response("{}", { status: 500 }));

test("a GitHub revocation that fails after a token refresh keeps the new token for the next try", skip, async () => {
  const user = await db!.person("FREE");
  const key = await masterKey(KEY);
  const old = await seal(key, "ghr_old", user.id, GITHUB_USER_PURPOSE);
  const id = await waiting("github", old.ct, old.nonce, user.id);
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  await retryRevocations({ query: db!.pg.query, fetch: refreshThenFail }, {
    APP_ENV: "production", TOKEN_ENCRYPTION_KEY: KEY, GITHUB_APP_CLIENT_ID: "id", GITHUB_APP_CLIENT_SECRET: "secret",
    GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  }, DUE_AT);
  const [row] = await sql("SELECT attempts, encode(token_ciphertext, 'base64') AS ct, encode(token_nonce, 'base64') AS nonce FROM oauth_revocations WHERE id = $1", [id]);
  assert.equal(row.attempts, 1);
  assert.equal(await unseal(key, String(row.ct), String(row.nonce), user.id, GITHUB_USER_PURPOSE), "ghr_new");
  await sql("DELETE FROM oauth_revocations WHERE id = $1", [id]);
});
