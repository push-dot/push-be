// The secure input vault on a migrated Postgres (BILLING_PG_URL): the app routes, the AI's act-as routes, the chat password
// guard and every "하지 않을 것" limit of the plan. Sign-in is the dev token, so each statement runs for real.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, test } from "node:test";

import type { Row } from "../src/db.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import type { JsonObject } from "../src/json.ts";
import { purgeEphemeral } from "../src/routes/vault.ts";
import { dataKeyOf, openFields, rewrapDataKey, sealFields, secretAad } from "../src/vault/crypto.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";
const DEV = "dev-token-vault-test";
const INTERNAL = "internal-secret-vault-test";
const MASTER = Buffer.alloc(32, 5).toString("base64");

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

// Every distinctive value a test submits. The last test checks that none of them is in any response or any table it should not be in.
const PASSWORD = "Zq9!uniqueVALUE-pass";
const USERNAME = "seojun-unique-id";
const CODE = "OTP-424242-unique";
const SECRETS = [PASSWORD, USERNAME, CODE, "Hunter2!x-chat"];
const COOKIE = "session-cookie-unique-7c1f";
const seen: Array<string> = [];

type Parsed = { data?: Row; error?: { code: string; details?: { field?: string } } };
type Answer = { status: number; data: Row; error?: { code: string; details?: { field?: string } }; text: string; headers: Headers };
type CallOptions = { key?: string | null; headers?: Record<string, string>; env?: Partial<CoreEnv>; deps?: Partial<Deps>; bearer?: boolean };

const envOf = (user: Person, extra: Partial<CoreEnv> = {}): CoreEnv => ({
  APP_ENV: "development", BOT_SITE_ACTIONS_ENABLED: "true", DEV_AUTH_TOKEN: DEV, DEV_USER_ID: user.id, QUEUE_BACKEND: "redis", VAULT_MASTER_KEY: MASTER, INTERNAL_API_SECRET: INTERNAL, ...extra,
});

const call = async (user: Person, method: string, path: string, body?: unknown, options: CallOptions = {}): Promise<Answer> => {
  const headers = new Headers({ "content-type": "application/json", ...options.headers });
  if (options.bearer !== false && !headers.has("x-push-act-as")) {headers.set("authorization", `Bearer ${DEV}`);}
  const key = options.key === undefined ? crypto.randomUUID() : options.key;
  if (method === "POST" && key) {headers.set("idempotency-key", key);}
  const res = await handle(new Request("https://core.example/api/v1" + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    envOf(user, options.env), { query: db!.pg.query, transaction: db!.pg.transaction, now: () => new Date(), fetch: async () => new Response("{}"), ...options.deps });
  const text = await res.text();
  seen.push(text);
  let parsed: Parsed = {};
  try { parsed = text ? JSON.parse(text) : {}; } catch { /* a body that is not JSON */ }
  return { status: res.status, data: parsed.data ?? {}, error: parsed.error, text, headers: res.headers };
};

const AI = (user: Person): CallOptions => ({ bearer: false, headers: { "x-push-internal-secret": INTERNAL, "x-push-act-as": user.id } });

const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);
const items = (value: unknown): Array<Row> => (Array.isArray(value) ? value.filter(isRow) : []);
const resumeOf = (jobs: Array<Row>): Array<Row> => jobs.flatMap((job) => (isRow(job.payload) && isRow(job.payload.resume) ? [job.payload.resume] : []));

const rows = async (sql: string, params: Array<unknown> = []): Promise<Array<Row>> => (await db!.pg.query(sql, params)).rows;

type Scene = { user: Person; conversation: string; job: string };

const scene = async (): Promise<Scene> => {
  const user = await db!.person("PRO");
  const conversation = crypto.randomUUID();
  const job = crypto.randomUUID();
  await rows("INSERT INTO conversations (id, user_id, title) VALUES ($1::uuid, $2::uuid, 'vault')", [conversation, user.id]);
  await rows("INSERT INTO ai_jobs (id, type, queue, user_id, max_attempts, payload, conversation_id) VALUES ($1::uuid, 'chat', 'q:chat', $2::uuid, 3, '{}', $3::uuid)", [job, user.id, conversation]);
  return { user, conversation, job };
};

const openCard = async (s: Scene, kind: string, payload: JsonObject): Promise<Answer> =>
  call(s.user, "POST", "/internal/vault/requests", { conversationId: s.conversation, jobId: s.job, kind, payload }, AI(s.user));

const secureCard = async (s: Scene, payload: JsonObject): Promise<string> => {
  const card = await openCard(s, "SECURE_INPUT", payload);
  assert.equal(card.status, 201, card.text);
  return String(card.data.requestId);
};

const LOGIN = { kind: "login", label: "사람인 로그인", site: { domain: "saramin.co.kr", name: "사람인" }, mode: "persistent" };

const saveLogin = async (s: Scene, domain = "saramin.co.kr", requestId?: string): Promise<{ requestId: string; secretRef: string }> => {
  const id = requestId ?? await secureCard(s, { ...LOGIN, site: { domain, name: domain } });
  const saved = await call(s.user, "POST", "/vault/secrets", {
    requestId: id, kind: "login", site: { domain }, mode: "persistent", fields: { username: USERNAME, password: PASSWORD },
  });
  assert.equal(saved.status, 201, saved.text);
  return { requestId: id, secretRef: String(saved.data.secretRef) };
};

const approveUse = async (s: Scene, secretRef: string, approved = true): Promise<void> => {
  const card = await openCard(s, "SECRET_USE", { secretRef });
  assert.equal(card.status, 201, card.text);
  const answered = await call(s.user, "POST", "/vault/secret-use", { requestId: card.data.requestId, approved });
  assert.equal(answered.status, 200, answered.text);
};

const reveal = (s: Scene, secretRef: string, url?: string) => call(s.user, "POST", `/internal/vault/secrets/${secretRef}/reveal`, url === undefined ? {} : { url }, AI(s.user));

const sessionCall = (s: Scene, method: string, domain: string, body?: unknown) =>
  call(s.user, method, `/internal/vault/site-sessions/${domain}`, body, AI(s.user));

const connectSite = async (s: Scene, domain: string): Promise<void> => {
  await rows("INSERT INTO site_logins (user_id, domain, name, method) VALUES ($1::uuid, $2, $2, 'password')", [s.user.id, domain]);
};

test("migration 0118 runs twice, and site_sessions refuses every Google domain", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const migrations = resolve(import.meta.dirname, "../../../db/migrations");
  const sql = (name: string): string => readFileSync(resolve(migrations, name), "utf8");
  // Test files that run at the same time hold locks on the same tables, so a migration can lose a deadlock: run it again.
  const { pg } = db;
  const run = async (text: string, tries = 5): Promise<void> => {
    try {
      await pg.query(text);
    } catch (error) {
      if (tries === 1 || !(error instanceof Error && "code" in error && error.code === "40P01")) {throw error;}
      await run(text, tries - 1);
    }
  };
  await run(sql("0118_vault.sql"));
  await run(sql("0118_vault.sql"));
  // 0118 recreates approvals_kind_chk without the kinds added after it. Only the migrations that set it run again:
  // the others would undo each other for a moment under the test files that run at the same time.
  const later = readdirSync(migrations).filter((name) => name > "0118_vault.sql" && name.endsWith(".sql")).sort();
  for (const name of later) {if (sql(name).includes("approvals_kind_chk")) {await run(sql(name));}}
  const user = await db.person("PRO");
  for (const domain of ["accounts.google.com", "google.com", "mail.google.com", "GOOGLE.COM", "accounts.google.co.kr", "google.com."]) {
    await assert.rejects(rows("INSERT INTO site_sessions (user_id, domain, ciphertext, nonce) VALUES ($1::uuid, $2, decode('00', 'hex'), decode('00', 'hex'))", [user.id, domain]), /site_sessions_not_google_chk/, domain);
  }
  for (const domain of ["saramin.co.kr", "notgoogle.com", "googleish.example.com"]) {
    await rows("INSERT INTO site_sessions (user_id, domain, ciphertext, nonce) VALUES ($1::uuid, $2, decode('00', 'hex'), decode('00', 'hex'))", [user.id, domain]);
  }
  assert.deepEqual((await rows("SELECT column_name FROM information_schema.columns WHERE table_name IN ('vault_secrets', 'vault_keys', 'site_logins', 'site_sessions') AND column_name ~* 'share|bot|shared_with'")), [], "no sharing column of any kind");
  await rows("INSERT INTO approvals (id, user_id, kind, target_id, payload_hash) VALUES (gen_random_uuid(), $1::uuid, 'TOOL_ACTION', gen_random_uuid(), 'h')", [user.id]);
  await rows("INSERT INTO approvals (id, user_id, kind, target_id, payload_hash) VALUES (gen_random_uuid(), $1::uuid, 'EMPLOYER_GATE', gen_random_uuid(), 'h')", [user.id]);
});

test("a login is saved encrypted, bound to its domain, and the run resumes with only a secretRef", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  const requestId = await secureCard(s, LOGIN);
  const pending = await call(s.user, "GET", "/vault/requests?status=pending");
  assert.equal(pending.status, 200);
  assert.deepEqual(items(pending.data.items).map(({ expiresAt: _at, ...frame }) => frame),
    [{ type: "request_secure_input", requestId, kind: "login", label: "사람인 로그인", site: { domain: "saramin.co.kr", name: "사람인" }, mode: "persistent", identity: false, status: "pending" }]);
  assert.equal((await call(s.user, "GET", "/vault/requests?status=done")).status, 400);

  const saved = await call(s.user, "POST", "/vault/secrets", {
    requestId, kind: "login", site: { domain: "https://www.Saramin.co.kr/login" }, mode: "persistent", fields: { username: USERNAME, password: PASSWORD },
  }, { key: null });
  assert.equal(saved.status, 201, saved.text);
  assert.equal(saved.data.status, "saved");
  assert.equal(saved.text.includes(PASSWORD), false);
  const secretRef = String(saved.data.secretRef);

  const [secret] = await rows("SELECT kind, label, site_domain, mode, identity, expires_at, position(convert_to($2, 'UTF8') IN ciphertext) AS at FROM vault_secrets WHERE id = $1::uuid", [secretRef, PASSWORD]);
  assert.deepEqual({ ...secret }, { kind: "login", label: "사람인 로그인", site_domain: "saramin.co.kr", mode: "persistent", identity: false, expires_at: null, at: 0 });
  const [key] = await rows("SELECT length(wrapped_key) AS len, key_version FROM vault_keys WHERE user_id = $1::uuid", [s.user.id]);
  assert.deepEqual({ ...key }, { len: 48, key_version: 1 });
  const [card] = await rows("SELECT status, option_id FROM approvals WHERE id = $1::uuid", [requestId]);
  assert.deepEqual({ ...card }, { status: "APPROVED", option_id: "done" });
  const resumes = await rows("SELECT payload FROM ai_jobs WHERE conversation_id = $1::uuid AND payload ? 'resume'", [s.conversation]);
  assert.deepEqual(resumeOf(resumes), [{ approvalId: requestId, optionId: "done", secretRef }]);

  const again = await call(s.user, "POST", "/vault/secrets", { requestId, kind: "login", site: { domain: "saramin.co.kr" }, mode: "persistent", fields: { password: PASSWORD } }, { key: null });
  assert.equal(again.status, 409);
  assert.equal(again.error?.code, "REQUEST_NOT_PENDING");
  assert.deepEqual(await rows("SELECT id FROM idempotency_keys WHERE user_id = $1::uuid AND path = '/api/v1/vault/secrets'", [s.user.id]), [], "the secret body is never hashed or stored");
  const sent = await call(s.user, "POST", "/vault/secrets", { requestId, kind: "login", site: { domain: "saramin.co.kr" }, mode: "persistent", fields: { password: PASSWORD } });
  assert.equal(sent.status, 409);
  assert.deepEqual(await rows("SELECT id FROM idempotency_keys WHERE user_id = $1::uuid AND path = '/api/v1/vault/secrets'", [s.user.id]), [], "not even with an Idempotency-Key");

  const list = await call(s.user, "GET", "/vault/secrets");
  assert.deepEqual(list.data.items, [{ secretRef, kind: "login", label: "사람인 로그인", site: { domain: "saramin.co.kr", name: "사람인" }, mode: "persistent", createdAt: items(list.data.items)[0].createdAt, lastUsedAt: null }]);
  assert.equal(list.text.includes(PASSWORD) || list.text.includes(USERNAME), false);
  const status = await call(s.user, "GET", `/internal/vault/secrets/${secretRef}/status`, undefined, AI(s.user));
  assert.deepEqual(status.data, { kind: "login", domain: "saramin.co.kr", mode: "persistent", exists: true });
  assert.equal(status.text.includes(PASSWORD), false);
  assert.equal(JSON.stringify(await rows("SELECT payload FROM ai_jobs WHERE user_id = $1::uuid", [s.user.id])).includes(PASSWORD), false);
});

test("a new login for the same site replaces the old one", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  const first = await saveLogin(s);
  const second = await saveLogin(s);
  assert.notEqual(first.secretRef, second.secretRef);
  assert.deepEqual((await rows("SELECT id FROM vault_secrets WHERE user_id = $1::uuid", [s.user.id])).map((row) => row.id), [second.secretRef]);
});

test("reveal returns a value only with the owner, a fresh SECRET_USE approval and the bound host", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  const { secretRef } = await saveLogin(s);
  const other = await saveLogin(s, "jobkorea.co.kr");
  const refused = async (target: string, url: string | undefined, code: string, who = s) => {
    const answer = await reveal(who, target, url);
    assert.equal(answer.status, 403, `${url}: ${answer.text}`);
    assert.equal(answer.error?.code, code, url);
    assert.equal(answer.text.includes(PASSWORD) || answer.text.includes(USERNAME), false);
  };

  await refused(secretRef, "https://saramin.co.kr/login", "SECRET_USE_NOT_APPROVED");
  await approveUse(s, secretRef);

  for (const url of ["https://jobkorea.co.kr/login", "https://evil-saramin.co.kr/", "https://saramin.co.kr.evil.com/", "https://evil.com/saramin.co.kr",
    "https://saramin.co.kr@evil.com/", "https://sаramin.co.kr/", "http://saramin.co.kr/", "https://saramin.co.kr:8443/", "not a url"]) {
    await refused(secretRef, url, "DOMAIN_MISMATCH");
  }
  await refused(secretRef, undefined, "DOMAIN_MISMATCH");
  await refused(other.secretRef, "https://jobkorea.co.kr/login", "SECRET_USE_NOT_APPROVED");

  const shown = await reveal(s, secretRef, "https://login.Saramin.co.kr/auth");
  assert.equal(shown.status, 200, shown.text);
  assert.deepEqual(shown.data, { fields: { username: USERNAME, password: PASSWORD } });
  assert.equal(shown.headers.get("cache-control"), "no-store");
  assert.notEqual((await rows("SELECT last_used_at FROM vault_secrets WHERE id = $1::uuid", [secretRef]))[0].last_used_at, null);
  assert.deepEqual(await rows("SELECT id FROM idempotency_keys WHERE user_id = $1::uuid AND path LIKE '%reveal'", [s.user.id]), [], "a revealed value is never stored for replay");
  assert.equal((await reveal(s, secretRef, "https://saramin.co.kr/")).status, 200, "a persistent secret can be used again inside the window");

  await rows("UPDATE approvals SET decided_at = now() - interval '6 minutes' WHERE user_id = $1::uuid AND kind = 'SECRET_USE'", [s.user.id]);
  await refused(secretRef, "https://saramin.co.kr/login", "SECRET_USE_NOT_APPROVED");
  await approveUse(s, secretRef, false);
  await refused(secretRef, "https://saramin.co.kr/login", "SECRET_USE_NOT_APPROVED");
});

test("a secret is never read, listed, deleted or answered by another user", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const a = await scene();
  const b = await scene();
  const requestId = await secureCard(a, LOGIN);
  const { secretRef } = await saveLogin(a, "saramin.co.kr", await secureCard(a, LOGIN));
  await approveUse(a, secretRef);

  const stolen = await reveal(b, secretRef, "https://saramin.co.kr/");
  assert.equal(stolen.status, 403);
  assert.equal(stolen.error?.code, "SECRET_NOT_FOUND");
  assert.equal((await call(b.user, "GET", `/internal/vault/secrets/${secretRef}/status`, undefined, AI(b.user))).data.exists, false);
  assert.deepEqual((await call(b.user, "GET", "/vault/secrets")).data.items, []);
  assert.equal((await call(b.user, "DELETE", `/vault/secrets/${secretRef}`)).status, 204);
  assert.equal((await rows("SELECT id FROM vault_secrets WHERE id = $1::uuid", [secretRef])).length, 1, "the other user's delete did nothing");
  const useCard = await openCard(b, "SECRET_USE", { secretRef });
  assert.equal(useCard.status, 404, "b cannot ask to use a's secret");
  const mine = await call(b.user, "POST", "/vault/secrets", { requestId, kind: "login", site: { domain: "saramin.co.kr" }, mode: "persistent", fields: { password: PASSWORD } }, { key: null });
  assert.equal(mine.status, 404, "a's open request is not b's");
  assert.equal((await call(b.user, "POST", "/vault/secrets/cancel", { requestId })).status, 404);
  assert.deepEqual((await call(b.user, "GET", "/vault/requests?status=pending")).data.items, []);
  assert.deepEqual((await call(b.user, "GET", "/vault/sites")).data.items, []);
  assert.equal((await call(b.user, "DELETE", "/vault/sites/saramin.co.kr")).status, 204);
  assert.equal((await rows("SELECT id FROM vault_secrets WHERE id = $1::uuid", [secretRef])).length, 1);
  assert.equal((await reveal(a, secretRef, "https://saramin.co.kr/")).status, 200, "the owner still can");
  const keys = await rows("SELECT user_id FROM vault_keys WHERE user_id = ANY($1::uuid[])", [[a.user.id, b.user.id]]);
  assert.deepEqual(keys.map((row) => row.user_id), [a.user.id], "one data key per user, made when the first secret is saved");
});

test("a SECRET_USE approval covers its own secret only", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  const first = await saveLogin(s, "saramin.co.kr");
  const second = await saveLogin(s, "jobkorea.co.kr");
  await approveUse(s, first.secretRef);
  const answer = await reveal(s, second.secretRef, "https://jobkorea.co.kr/");
  assert.equal(answer.status, 403);
  assert.equal(answer.error?.code, "SECRET_USE_NOT_APPROVED");
  assert.equal((await reveal(s, first.secretRef, "https://jobkorea.co.kr/")).error?.code, "DOMAIN_MISMATCH", "a login is not used on another site");
});

test("an ephemeral secret is shown once and then gone, and an unused one expires", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  const requestId = await secureCard(s, { kind: "otp", label: "인증번호", site: { domain: "saramin.co.kr" }, mode: "ephemeral" });
  const saved = await call(s.user, "POST", "/vault/secrets", { requestId, kind: "otp", site: { domain: "saramin.co.kr" }, mode: "ephemeral", fields: { code: CODE } }, { key: null });
  assert.equal(saved.status, 201, saved.text);
  const secretRef = String(saved.data.secretRef);
  const [row] = await rows("SELECT extract(epoch FROM expires_at - created_at) AS ttl FROM vault_secrets WHERE id = $1::uuid", [secretRef]);
  assert.equal(Number(row.ttl), 600);
  await rows("INSERT INTO site_sessions (user_id, domain, ciphertext, nonce) VALUES ($1::uuid, 'saramin.co.kr', decode('01', 'hex'), decode('02', 'hex'))", [s.user.id]);
  await approveUse(s, secretRef);
  const shown = await reveal(s, secretRef, "https://saramin.co.kr/otp");
  assert.deepEqual(shown.data, { fields: { code: CODE } });
  assert.deepEqual(await rows("SELECT id FROM vault_secrets WHERE id = $1::uuid", [secretRef]), []);
  assert.deepEqual(await rows("SELECT domain FROM site_sessions WHERE user_id = $1::uuid", [s.user.id]), [], "the one look took its cookies too");
  assert.equal((await reveal(s, secretRef)).error?.code, "SECRET_NOT_FOUND");

  const second = await call(s.user, "POST", "/vault/secrets", { requestId: await secureCard(s, { kind: "otp", label: "코드", site: { domain: "saramin.co.kr" }, mode: "ephemeral" }), kind: "otp", site: { domain: "saramin.co.kr" }, mode: "ephemeral", fields: { code: CODE } }, { key: null });
  const ref = String(second.data.secretRef);
  await approveUse(s, ref);
  await rows("INSERT INTO site_sessions (user_id, domain, ciphertext, nonce) VALUES ($1::uuid, 'saramin.co.kr', decode('01', 'hex'), decode('02', 'hex'))", [s.user.id]);
  await rows("UPDATE vault_secrets SET expires_at = now() - interval '1 minute' WHERE id = $1::uuid", [ref]);
  assert.equal((await call(s.user, "GET", `/internal/vault/secrets/${ref}/status`, undefined, AI(s.user))).data.exists, false);
  assert.deepEqual((await call(s.user, "GET", "/vault/secrets")).data.items, []);
  assert.equal((await reveal(s, ref)).error?.code, "SECRET_EXPIRED");
  assert.deepEqual(await rows("SELECT domain FROM site_sessions WHERE user_id = $1::uuid", [s.user.id]), [], "expiry took the cookies");

  const third = await call(s.user, "POST", "/vault/secrets", { requestId: await secureCard(s, { kind: "otp", label: "코드", site: { domain: "saramin.co.kr" }, mode: "ephemeral" }), kind: "otp", site: { domain: "saramin.co.kr" }, mode: "ephemeral", fields: { code: CODE } }, { key: null });
  await rows("INSERT INTO site_sessions (user_id, domain, ciphertext, nonce) VALUES ($1::uuid, 'saramin.co.kr', decode('01', 'hex'), decode('02', 'hex'))", [s.user.id]);
  await rows("UPDATE vault_secrets SET expires_at = now() - interval '1 minute' WHERE id = $1::uuid", [String(third.data.secretRef)]);
  await purgeEphemeral(db.pg.query, new Date());
  assert.deepEqual(await rows("SELECT id FROM vault_secrets WHERE user_id = $1::uuid", [s.user.id]), [], "the hourly sweep removed it");
  assert.deepEqual(await rows("SELECT domain FROM site_sessions WHERE user_id = $1::uuid", [s.user.id]), [], "the sweep took the cookies");
});

test("a 주민등록번호 or a card number is refused at the API, in every field, and nothing is stored", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  const requestId = await secureCard(s, { kind: "secret", label: "메모", mode: "persistent" });
  for (const value of ["900101-1234567", "9001011234567", "4111 1111 1111 1111", "4111-1111-1111-1111", "4111111111111111"]) {
    for (const fields of [{ value }]) {
      const answer = await call(s.user, "POST", "/vault/secrets", { requestId, kind: "secret", mode: "persistent", fields }, { key: null });
      assert.equal(answer.status, 400, value);
      assert.equal(answer.error?.code, "SECRET_KIND_REFUSED", value);
      assert.equal(answer.text.includes(value), false);
    }
  }
  const loginCard = await secureCard(s, LOGIN);
  for (const fields of [{ username: "900101-1234567", password: "x" }, { username: "ok", password: "4111111111111111" }]) {
    const answer = await call(s.user, "POST", "/vault/secrets", { requestId: loginCard, kind: "login", site: { domain: "saramin.co.kr" }, mode: "persistent", fields }, { key: null });
    assert.equal(answer.error?.code, "SECRET_KIND_REFUSED");
  }
  assert.deepEqual(await rows("SELECT id FROM vault_secrets WHERE user_id = $1::uuid", [s.user.id]), []);
  assert.equal((await rows("SELECT status FROM approvals WHERE id = $1::uuid", [requestId]))[0].status, "PENDING", "the card is still open for a right answer");
  const ok = await call(s.user, "POST", "/vault/secrets", { requestId, kind: "secret", mode: "persistent", fields: { value: "plain api key 12345" } }, { key: null });
  assert.equal(ok.status, 201);
});

test("the AI cannot open a card that asks for a 주민등록번호, a card number or an identity document", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  for (const label of ["주민등록번호", "주민번호 뒷자리", "카드 번호", "신용카드 번호", "Resident registration number", "Credit card number", "CVC"]) {
    const answer = await openCard(s, "SECURE_INPUT", { kind: "secret", label, mode: "ephemeral" });
    assert.equal(answer.status, 400, label);
    assert.equal(answer.error?.code, "SECRET_KIND_REFUSED", label);
  }
  for (const label of ["여권 번호", "운전면허 번호", "외국인등록번호", "Passport number"]) {
    const answer = await openCard(s, "SECURE_INPUT", { kind: "secret", label, mode: "persistent" });
    assert.equal(answer.status, 400, label);
    assert.equal(answer.error?.code, "SECRET_KIND_REFUSED", label);
  }
  assert.equal((await openCard(s, "SECURE_INPUT", { kind: "secret", label: "ok", note: "카드번호" })).status, 400, "an unknown key is refused too");
  const identity = await openCard(s, "SECURE_INPUT", { kind: "secret", label: "메모", mode: "persistent", identity: true });
  assert.equal(identity.status, 400);
  assert.equal(identity.error?.code, "VALIDATION_ERROR");
  assert.equal(identity.error?.details?.field, "payload.identity");
  assert.deepEqual(await rows("SELECT id FROM approvals WHERE user_id = $1::uuid", [s.user.id]), [], "no card was stored");
});

test("an old card that asks for an identity document is refused, and a normal secret stores identity false", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  const requestId = await secureCard(s, { kind: "secret", label: "메모", mode: "persistent" });
  await rows("UPDATE approvals SET tool_args = jsonb_set(tool_args, '{identity}', 'true') WHERE id = $1::uuid", [requestId]);
  const send = (extra: JsonObject) => call(s.user, "POST", "/vault/secrets", { requestId, kind: "secret", mode: "persistent", fields: { value: "M12345678" }, ...extra }, { key: null });
  const extras: Array<JsonObject> = [{}, { identityConsent: false }, { identityConsent: "true" }, { identityConsent: true }];
  for (const extra of extras) {
    const answer = await send(extra);
    assert.equal(answer.status, 422);
    assert.equal(answer.error?.code, "IDENTITY_NOT_ACCEPTED");
  }
  assert.deepEqual(await rows("SELECT id FROM vault_secrets WHERE user_id = $1::uuid", [s.user.id]), [], "nothing was stored");
  const normal = await secureCard(s, { kind: "secret", label: "메모", mode: "persistent" });
  const saved = await call(s.user, "POST", "/vault/secrets", { requestId: normal, kind: "secret", mode: "persistent", fields: { value: "M12345678" } }, { key: null });
  assert.equal(saved.status, 201, saved.text);
  const [row] = await rows("SELECT identity FROM vault_secrets WHERE id = $1::uuid", [String(saved.data.secretRef)]);
  assert.equal(row.identity, false);
});

test("a request must be the caller's own, pending, unexpired card of the right kind and shape", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  const body = { kind: "login", site: { domain: "saramin.co.kr" }, mode: "persistent", fields: { username: USERNAME, password: PASSWORD } };
  const send = (requestId: string, patch: JsonObject = {}) => call(s.user, "POST", "/vault/secrets", { requestId, ...body, ...patch }, { key: null });
  assert.equal((await send(crypto.randomUUID())).error?.code, "REQUEST_NOT_FOUND");
  assert.equal((await send("not-a-uuid")).status, 400);
  const method = await openCard(s, "LOGIN_METHOD", { site: { domain: "saramin.co.kr", name: "사람인" } });
  assert.equal(method.status, 400, "the login method card is gone");

  const card = await secureCard(s, LOGIN);
  assert.equal((await send(card, { kind: "otp", fields: { code: "1" } })).status, 400, "kind must match the card");
  assert.equal((await send(card, { mode: "ephemeral" })).status, 400, "mode must match the card");
  assert.equal((await send(card, { site: { domain: "jobkorea.co.kr" } })).status, 400, "site must match the card");
  assert.equal((await send(card, { fields: { password: PASSWORD, extra: "x" } })).status, 400);
  assert.equal((await send(card, { fields: { username: USERNAME } })).status, 400, "a login needs its password");
  assert.equal((await send(card, { unknown: true })).status, 400);
  assert.equal((await openCard(s, "SECURE_INPUT", { kind: "login", label: "x", mode: "persistent" })).status, 400, "the AI cannot open a login card without a site");

  await rows("UPDATE approvals SET expires_at = now() - interval '1 second' WHERE id = $1::uuid", [card]);
  const late = await send(card);
  assert.equal(late.status, 410);
  assert.equal(late.error?.code, "REQUEST_EXPIRED");
  assert.equal((await rows("SELECT status FROM approvals WHERE id = $1::uuid", [card]))[0].status, "EXPIRED");
  assert.equal((await send(card)).status, 410);
  assert.equal(items((await call(s.user, "GET", "/vault/requests?status=pending")).data.items).length, 0, "the expired card is closed");
  const fresh = await secureCard(s, LOGIN);
  const [freshRow] = await rows("SELECT extract(epoch FROM expires_at - created_at) AS ttl FROM approvals WHERE id = $1::uuid", [fresh]);
  assert.equal(Number(freshRow.ttl), 600);
});

test("cancel closes the card and resumes the run with canceled", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  const requestId = await secureCard(s, LOGIN);
  const canceled = await call(s.user, "POST", "/vault/secrets/cancel", { requestId });
  assert.equal(canceled.status, 200, canceled.text);
  assert.deepEqual((await rows("SELECT status, option_id FROM approvals WHERE id = $1::uuid", [requestId]))[0], { status: "REJECTED", option_id: "canceled" });
  const resumes = await rows("SELECT payload FROM ai_jobs WHERE conversation_id = $1::uuid AND payload ? 'resume'", [s.conversation]);
  assert.deepEqual(resumeOf(resumes), [{ approvalId: requestId, optionId: "canceled" }]);
  assert.equal((await call(s.user, "POST", "/vault/secrets/cancel", { requestId })).status, 409);
  assert.equal((await call(s.user, "POST", "/vault/secrets", { requestId, kind: "login", site: { domain: "saramin.co.kr" }, mode: "persistent", fields: { password: PASSWORD } }, { key: null })).status, 409);
});

test("a vault card is answered only through the vault", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  const requestId = await secureCard(s, LOGIN);
  const answer = await call(s.user, "POST", `/conversations/${s.conversation}/approvals/${requestId}`, { optionId: "done" });
  assert.equal(answer.status, 400);
  assert.equal((await rows("SELECT status FROM approvals WHERE id = $1::uuid", [requestId]))[0].status, "PENDING");
});

test("saving a login secret connects the site with the password method", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  const requestId = await secureCard(s, LOGIN);
  const saved = await call(s.user, "POST", "/vault/secrets", {
    requestId, kind: "login", site: { domain: "saramin.co.kr", name: "앱이 보낸 이름" }, mode: "persistent",
    fields: { username: USERNAME, password: PASSWORD },
  }, { key: null });
  assert.equal(saved.status, 201, saved.text);
  assert.deepEqual(
    (await rows("SELECT domain, name, method FROM site_logins WHERE user_id = $1::uuid", [s.user.id])).map((row) => ({ ...row })),
    [{ domain: "saramin.co.kr", name: "사람인", method: "password" }],
    "the name comes from the card's site, not the app body");
});

test("the removed login method routes are gone", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  const removed = ["login", "method"].join("-");
  assert.equal((await call(s.user, "POST", `/vault/${removed}`, { requestId: crypto.randomUUID(), method: "password" })).status, 404);
  assert.equal((await call(s.user, "PATCH", "/vault/sites/x.com", { method: "password" })).status, 404);
});

test("the AI cannot open a login method card", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  const loginMethod = await openCard(s, "LOGIN_METHOD", { site: { domain: "saramin.co.kr", name: "사람인" } });
  const unknown = await openCard(s, "NOPE", {});
  assert.equal(loginMethod.status, 400);
  assert.equal(unknown.status, 400);
});

test("the site list keeps the Google connection fields", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  await saveLogin(s);
  assert.deepEqual({ ...(await call(s.user, "GET", "/vault/sites")).data, items: undefined }, { googleConnected: false, googleEmail: null, items: undefined });
  await rows("UPDATE users SET provider = 'google', email = 'seojun@gmail.com' WHERE id = $1::uuid", [s.user.id]);
  await rows("INSERT INTO google_integrations (user_id, access_ciphertext, access_nonce) VALUES ($1::uuid, decode('00', 'hex'), decode('00', 'hex'))", [s.user.id]);
  const sites = await call(s.user, "GET", "/vault/sites");
  assert.equal(sites.data.googleConnected, true);
  assert.equal(sites.data.googleEmail, "seojun@gmail.com");
  assert.deepEqual(items(sites.data.items).map((item) => [item.domain, item.method, item.lastLoginAt]), [["saramin.co.kr", "password", null]]);
});

test("disconnecting a site deletes its saved login, secrets and cookies at once, and only that site's", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  const kept = await saveLogin(s, "jobkorea.co.kr");
  const gone = await saveLogin(s, "saramin.co.kr");
  for (const domain of ["saramin.co.kr", "jobkorea.co.kr"]) {
    await rows("INSERT INTO site_sessions (user_id, domain, ciphertext, nonce) VALUES ($1::uuid, $2, decode('01', 'hex'), decode('02', 'hex'))", [s.user.id, domain]);
  }
  assert.equal((await call(s.user, "DELETE", "/vault/sites/WWW.Saramin.co.kr")).status, 204);
  const left = async (table: string, column: string) => (await rows(`SELECT ${column} AS d FROM ${table} WHERE user_id = $1::uuid`, [s.user.id])).map((row) => row.d);
  assert.deepEqual(await left("site_logins", "domain"), ["jobkorea.co.kr"]);
  assert.deepEqual(await left("site_sessions", "domain"), ["jobkorea.co.kr"]);
  assert.deepEqual(await left("vault_secrets", "id"), [kept.secretRef]);
  assert.equal((await call(s.user, "GET", `/internal/vault/secrets/${gone.secretRef}/status`, undefined, AI(s.user))).data.exists, false);
  assert.equal((await call(s.user, "DELETE", "/vault/sites/saramin.co.kr")).status, 204, "again is fine");
  assert.equal((await call(s.user, "DELETE", "/vault/sites/co.kr")).status, 400);
});

test("the user deletes a secret from the list", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  const { secretRef } = await saveLogin(s);
  assert.equal((await call(s.user, "DELETE", `/vault/secrets/${secretRef}`)).status, 204);
  assert.deepEqual((await call(s.user, "GET", "/vault/secrets")).data.items, []);
  assert.equal((await call(s.user, "DELETE", `/vault/secrets/${secretRef}`)).status, 204);
  assert.equal((await call(s.user, "DELETE", "/vault/secrets/nope")).status, 400);
});

test("the vault routes are for the AI service only where they say so, and the AI cannot list or reveal through the app routes", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  const { secretRef } = await saveLogin(s);
  await approveUse(s, secretRef);
  const asUser = (path: string, method = "POST") => call(s.user, method, path, { url: "https://saramin.co.kr/" });
  assert.equal((await asUser(`/internal/vault/secrets/${secretRef}/reveal`)).status, 401, "a user's token cannot reveal");
  assert.equal((await asUser("/internal/vault/requests")).status, 401);
  assert.equal((await call(s.user, "GET", `/internal/vault/secrets/${secretRef}/status`)).status, 401);
  const wrongSecret = await call(s.user, "POST", `/internal/vault/secrets/${secretRef}/reveal`, { url: "https://saramin.co.kr/" }, { bearer: false, headers: { "x-push-internal-secret": "nope", "x-push-act-as": s.user.id } });
  assert.equal(wrongSecret.status, 401);
  for (const [method, path] of [["GET", "/vault/secrets"], ["GET", "/vault/requests?status=pending"], ["DELETE", `/vault/secrets/${secretRef}`]] as const) {
    const answer = await call(s.user, method, path, undefined, AI(s.user));
    assert.equal(answer.status, 403, `${method} ${path}`);
  }
  assert.equal((await call(s.user, "GET", `/internal/vault/secrets/${secretRef}/reveal`, undefined, AI(s.user))).status, 403, "reveal is a POST");
  const sites = await call(s.user, "GET", "/vault/sites", undefined, AI(s.user));
  assert.equal(sites.status, 200, "the AI may read the sites, as the user");
  assert.deepEqual({ ...sites.data, items: undefined }, { googleConnected: false, googleEmail: null, items: undefined });
  assert.equal((await rows("SELECT id FROM vault_secrets WHERE id = $1::uuid", [secretRef])).length, 1);
});

test("a password typed into the chat never reaches the message, the job or the AI", async (t) => {
  if (!db) {return t.skip(SKIP);}
  for (const queue of ["redis", "postgres"]) {
    const s = await scene();
    const options: CallOptions = { env: { QUEUE_BACKEND: queue, AI_ORIGIN: "https://ai.example.test" } };
    const sent = await call(s.user, "POST", `/conversations/${s.conversation}/messages`, { text: "사람인 비밀번호는 Hunter2!x-chat 이야 로그인해줘" }, options);
    assert.equal(sent.status, 202, `${queue}: ${sent.text}`);
    const jobId = String(sent.data.id);
    const [message] = await rows("SELECT id, text FROM messages WHERE conversation_id = $1::uuid", [s.conversation]);
    assert.equal(message.text, "사람인 비밀번호는 •••• 이야 로그인해줘", queue);
    assert.deepEqual(sent.data.userMessage, {
      id: message.id, text: "사람인 비밀번호는 •••• 이야 로그인해줘", masked: true,
    }, queue);
    const [job] = await rows("SELECT payload FROM ai_jobs WHERE id = $1::uuid", [jobId]);
    assert.equal(isRow(job.payload) ? job.payload.text : null, "사람인 비밀번호는 •••• 이야 로그인해줘", queue);
    assert.equal(JSON.stringify(job.payload).includes("Hunter2"), false);
    const events = await rows("SELECT type, payload FROM chat_events WHERE job_id = $1::uuid ORDER BY id", [jobId]);
    assert.deepEqual(events.filter((event) => event.type === "secret_in_chat").map((event) => event.payload), [{ messageId: message.id }], queue);
    assert.equal(JSON.stringify(events).includes("Hunter2"), false);

    const plain = await call(s.user, "POST", `/conversations/${s.conversation}/messages`, { text: "비밀번호 변경하는 법 알려줘" }, options);
    assert.equal(plain.status, 202);
    const [plainMessage] = await rows("SELECT id FROM messages WHERE conversation_id = $1::uuid AND text = $2", [s.conversation, "비밀번호 변경하는 법 알려줘"]);
    assert.deepEqual(plain.data.userMessage, {
      id: plainMessage.id, text: "비밀번호 변경하는 법 알려줘", masked: false,
    }, queue);
    assert.deepEqual(await rows("SELECT type FROM chat_events WHERE job_id = $1::uuid AND type = 'secret_in_chat'", [String(plain.data.id)]), []);
  }
  const s = await scene();
  const bot = await call(s.user, "POST", "/bots/push/messages/stream", { text: "카드번호 4111 1111 1111 1111 pw: Hunter2!x-chat" });
  assert.equal(bot.status, 202, bot.text);
  const stored = await rows("SELECT text FROM messages WHERE user_id = $1::uuid", [s.user.id]);
  assert.deepEqual(stored.map((row) => row.text), ["카드번호 •••• pw: ••••"]);
});

test("a failing save answers and reports without the value", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  const requestId = await secureCard(s, LOGIN);
  const captured: Array<string> = [];
  const failing: Deps["query"] = async (sql, params) => {
    if (sql.startsWith("INSERT INTO vault_secrets")) {throw new Error("connection reset");}
    return db!.pg.query(sql, params);
  };
  const answer = await call(s.user, "POST", "/vault/secrets", { requestId, kind: "login", site: { domain: "saramin.co.kr" }, mode: "persistent", fields: { username: USERNAME, password: PASSWORD } },
    { key: null, deps: { query: failing, transaction: async (work) => work(failing), capture: (error, tags) => { captured.push(`${String(error)} ${JSON.stringify(tags)}`); } } });
  assert.equal(answer.status, 500);
  assert.equal(captured.length, 1);
  assert.equal(captured.some((line) => SECRETS.some((value) => line.includes(value))), false);
  assert.equal((await rows("SELECT status FROM approvals WHERE id = $1::uuid", [requestId]))[0].status, "PENDING", "a failed save keeps the card open");
});

test("without VAULT_MASTER_KEY the app and AI routes answer 503 and store nothing", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  const requestId = await secureCard(s, LOGIN);
  const answer = await call(s.user, "POST", "/vault/secrets", { requestId, kind: "login", site: { domain: "saramin.co.kr" }, mode: "persistent", fields: { password: PASSWORD } }, { key: null, env: { VAULT_MASTER_KEY: "" } });
  assert.equal(answer.status, 503);
  assert.deepEqual(await rows("SELECT id FROM vault_secrets WHERE user_id = $1::uuid", [s.user.id]), []);
  assert.deepEqual(await rows("SELECT user_id FROM vault_keys WHERE user_id = $1::uuid", [s.user.id]), []);
});

test("no value of any test is in a response outside reveal, or in any table in the clear", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const leaks = seen.filter((text) => SECRETS.some((value) => text.includes(value)));
  assert.deepEqual(leaks.filter((text) => !text.includes('"fields"')), [], "only reveal answers carry a value");
  for (const value of SECRETS) {
    const hits = await rows(
      `SELECT (SELECT count(*) FROM messages WHERE text LIKE $1) + (SELECT count(*) FROM ai_jobs WHERE payload::text LIKE $1)
        + (SELECT count(*) FROM chat_events WHERE payload::text LIKE $1) + (SELECT count(*) FROM approvals WHERE tool_args::text LIKE $1 OR title LIKE $1)
        + (SELECT count(*) FROM vault_secrets WHERE label LIKE $1) AS n`, [`%${value}%`]);
    assert.equal(Number(hits[0].n), 0, `a value is stored in the clear: ${value.slice(0, 4)}…`);
  }
});

test("the same Idempotency-Key opens one card, and an answered card leaves PENDING", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  const key = crypto.randomUUID();
  const open = () => call(s.user, "POST", "/internal/vault/requests", { conversationId: s.conversation, jobId: s.job, kind: "SECURE_INPUT", payload: LOGIN }, { ...AI(s.user), key });
  const first = await open();
  const again = await open();
  assert.equal(first.status, 201);
  assert.equal(again.status, 200);
  assert.deepEqual(again.data, first.data);
  assert.equal((await rows("SELECT id FROM approvals WHERE user_id = $1::uuid", [s.user.id])).length, 1);
  assert.equal((await call(s.user, "POST", "/vault/secrets/cancel", { requestId: first.data.requestId })).status, 200);
  assert.notEqual((await rows("SELECT status FROM approvals WHERE id = $1::uuid", [String(first.data.requestId)]))[0].status, "PENDING");
  const other = await call(s.user, "POST", "/internal/vault/requests", { conversationId: s.conversation, jobId: s.job, kind: "SECURE_INPUT", payload: LOGIN }, AI(s.user));
  assert.notEqual(other.data.requestId, first.data.requestId, "no key, a new card");
});

test("a secret saved without a site is never revealed", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  const requestId = await secureCard(s, { kind: "secret", label: "API 키", mode: "persistent" });
  const saved = await call(s.user, "POST", "/vault/secrets", { requestId, kind: "secret", mode: "persistent", fields: { value: "api-key-unique-9f3" } }, { key: null });
  assert.equal(saved.status, 201, saved.text);
  const secretRef = String(saved.data.secretRef);
  await approveUse(s, secretRef);
  for (const url of ["https://example.com", undefined]) {
    const answer = await reveal(s, secretRef, url);
    assert.equal(answer.status, 403, answer.text);
    assert.equal(answer.error?.code, "DOMAIN_REQUIRED");
    assert.equal(answer.text.includes("api-key-unique-9f3") || answer.text.includes("fields"), false);
  }
});

test("the AI stores a site's cookies encrypted and reads back only that site's cookies and origins", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  const domain = "saramin.co.kr";
  await connectSite(s, domain);
  const body = {
    cookies: [
      { name: "sid", value: COOKIE, domain: ".saramin.co.kr", path: "/", httpOnly: true, secure: true, sameSite: "Lax" },
      { name: "sub", value: "sub-cookie", domain: "login.saramin.co.kr", path: "/" },
      { name: "other", value: "other-site-cookie-unique-8d2a", domain: "jobkorea.co.kr", path: "/" },
      { name: "g", value: "google-cookie", domain: ".google.com", path: "/" },
      { name: "ga", value: "google-accounts-cookie", domain: "accounts.google.com", path: "/" },
      { name: "no-domain", value: "dropped" },
    ],
    origins: [
      { origin: "https://saramin.co.kr", localStorage: [{ name: "token", value: "ls-value" }] },
      { origin: "https://login.saramin.co.kr", localStorage: [] },
      { origin: "https://jobkorea.co.kr", localStorage: [] },
      { origin: "http://saramin.co.kr", localStorage: [] },
    ],
  };
  const saved = await sessionCall(s, "PUT", domain, body);
  assert.equal(saved.status, 204, saved.text);
  const [row] = await rows("SELECT position(convert_to($2, 'UTF8') IN ciphertext) AS at FROM site_sessions WHERE user_id = $1::uuid AND domain = $3", [s.user.id, COOKIE, domain]);
  assert.equal(Number(row.at), 0, "the cookie value is not in the ciphertext");

  const loaded = await sessionCall(s, "GET", domain);
  assert.equal(loaded.status, 200, loaded.text);
  assert.deepEqual(loaded.data.cookies, [body.cookies[0], body.cookies[1]], "another site's and every Google cookie is dropped");
  assert.deepEqual(loaded.data.origins, [body.origins[0], body.origins[1]], "only https origins on the site stay");
  assert.equal(loaded.headers.get("cache-control"), "no-store");

  const replacement = { cookies: [{ name: "sid", value: "new-cookie", domain: "saramin.co.kr" }] };
  assert.equal((await sessionCall(s, "PUT", domain, replacement)).status, 204, "a second save replaces the first");
  assert.deepEqual((await sessionCall(s, "GET", domain)).data, { ...replacement, origins: [] });
  assert.deepEqual(await rows("SELECT id FROM idempotency_keys WHERE user_id = $1::uuid AND path LIKE '%site-sessions%'", [s.user.id]), [], "cookie routes never enter the idempotency store");

  const tooBig = await sessionCall(s, "PUT", domain, { cookies: [{ name: "big", value: "x".repeat(256 * 1024), domain }] });
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.error?.code, "PAYLOAD_TOO_LARGE");
});

test("a Google site session is refused, and a site needs its saved login first", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  for (const domain of ["google.com", "accounts.google.com", "www.google.co.kr", "mail.google.com"]) {
    const answer = await sessionCall(s, "PUT", domain, { cookies: [{ name: "sid", value: COOKIE, domain: ".google.com" }] });
    assert.equal(answer.status, 400, `${domain}: ${answer.text}`);
    assert.equal(answer.error?.code, "GOOGLE_COOKIE_REFUSED", domain);
  }
  assert.deepEqual(await rows("SELECT domain FROM site_sessions WHERE user_id = $1::uuid", [s.user.id]), []);

  const missing = await sessionCall(s, "PUT", "saramin.co.kr", { cookies: [] });
  assert.equal(missing.status, 409, missing.text);
  assert.equal(missing.error?.code, "SITE_NOT_CONNECTED");
  assert.equal((await sessionCall(s, "PUT", "co.kr", { cookies: [] })).error?.code, "BAD_SITE");
  await connectSite(s, "saramin.co.kr");
  assert.equal((await sessionCall(s, "PUT", "saramin.co.kr", { cookies: [] })).status, 204);
});

test("the AI deletes a stored session, and a site disconnect removes it too", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  const domain = "saramin.co.kr";
  await connectSite(s, domain);
  assert.equal((await sessionCall(s, "PUT", domain, { cookies: [{ name: "sid", value: COOKIE, domain }] })).status, 204);
  assert.equal((await sessionCall(s, "DELETE", domain)).status, 204);
  const gone = await sessionCall(s, "GET", domain);
  assert.equal(gone.status, 404);
  assert.equal(gone.error?.code, "SESSION_NOT_FOUND");
  assert.equal((await sessionCall(s, "DELETE", domain)).status, 204, "deleting twice is fine");

  assert.equal((await sessionCall(s, "PUT", domain, { cookies: [{ name: "sid", value: COOKIE, domain }] })).status, 204);
  assert.equal((await call(s.user, "DELETE", "/vault/sites/WWW.Saramin.co.kr")).status, 204);
  assert.deepEqual(await rows("SELECT domain FROM site_sessions WHERE user_id = $1::uuid", [s.user.id]), []);
  assert.equal((await sessionCall(s, "GET", domain)).status, 404);
});

test("production stores no secret and no site session; listing and deleting stay open", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  await connectSite(s, "saramin.co.kr");
  await rows("DELETE FROM vault_secrets WHERE user_id = $1::uuid", [s.user.id]);
  const production = { env: { APP_ENV: "production", BOT_SITE_ACTIONS_ENABLED: "" } };
  const ai = { ...AI(s.user), ...production };
  const answers = [
    await call(s.user, "PUT", "/internal/vault/site-sessions/saramin.co.kr", { cookies: [{ name: "sid", value: COOKIE, domain: "saramin.co.kr" }] }, ai),
    await call(s.user, "POST", "/internal/vault/requests", { conversationId: s.conversation, jobId: s.job, kind: "SECURE_INPUT", payload: {} }, ai),
  ];
  for (const answer of answers) {assert.deepEqual([answer.status, answer.error?.code], [403, "FEATURE_DISABLED"], answer.text);}
  for (const table of ["vault_secrets", "site_sessions"]) {
    assert.deepEqual(await rows(`SELECT 1 FROM ${table} WHERE user_id = $1::uuid`, [s.user.id]), [], table);
  }
  assert.equal((await call(s.user, "DELETE", "/internal/vault/site-sessions/saramin.co.kr", undefined, ai)).status, 204);
});

test("site session routes are act-as only and refuse the wrong method", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  await connectSite(s, "saramin.co.kr");
  const asUser = (method: string) => call(s.user, method, "/internal/vault/site-sessions/saramin.co.kr", method === "PUT" ? { cookies: [] } : undefined);
  assert.equal((await asUser("PUT")).status, 401, "a user's token cannot store cookies");
  assert.equal((await asUser("GET")).status, 401);
  assert.equal((await asUser("DELETE")).status, 401);
  const post = await call(s.user, "POST", "/internal/vault/site-sessions/saramin.co.kr", { cookies: [] }, AI(s.user));
  assert.equal(post.status, 403, "the AI's act-as list names the exact methods");
});

test("K-28 rotation re-wraps the data key and the secret still opens", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  await saveLogin(s);
  const before = await dataKeyOf(db.pg.query, MASTER, s.user.id, false);
  assert.ok(before);
  const aad = secretAad(s.user.id, "rotation-check", "secret", null);
  const sealed = await sealFields(before.key, before.version, aad, { value: "unchanged" });
  const other = Buffer.alloc(32, 9).toString("base64");
  const ring = { current: 2, keys: [{ version: 1, raw: MASTER }, { version: 2, raw: other }] };
  assert.equal(await rewrapDataKey(db.pg.query, ring, s.user.id, 2), true);
  assert.equal(await rewrapDataKey(db.pg.query, ring, s.user.id, 2), false, "already on v2");
  const [row] = await rows("SELECT kek_version, key_version FROM vault_keys WHERE user_id = $1::uuid", [s.user.id]);
  assert.equal(Number(row.kek_version), 2);
  assert.equal(Number(row.key_version), 1, "the data key itself is unchanged");
  const after = await dataKeyOf(db.pg.query, ring, s.user.id, false);
  assert.ok(after);
  assert.deepEqual(await openFields(after.key, aad, sealed.ciphertext, sealed.nonce), { value: "unchanged" });
});

test("requesting account deletion clears the vault at once", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  await saveLogin(s);
  await rows("INSERT INTO site_sessions (user_id, domain, ciphertext, nonce) VALUES ($1::uuid, 'saramin.co.kr', decode('01', 'hex'), decode('02', 'hex'))", [s.user.id]);
  const deleted = await call(s.user, "DELETE", "/me");
  assert.equal(deleted.status, 204, deleted.text);
  for (const table of ["vault_secrets", "site_sessions", "site_logins", "vault_keys"]) {
    assert.deepEqual(await rows(`SELECT user_id FROM ${table} WHERE user_id = $1::uuid`, [s.user.id]), [], table);
  }
});

/** Every statement runs for real except the wake-up's first read, inside a transaction or outside one. */
const failingWake = (run: Deps["query"]): Deps["query"] => async (sql, params) => {
  if (sql.includes("FROM conversations c LEFT JOIN companies")) {throw new Error("down");}
  return run(sql, params);
};
const noWake = (): Partial<Deps> => ({
  query: failingWake(db!.pg.query),
  transaction: (work) => db!.pg.transaction!((q) => work(failingWake(q))),
});
const cardState = async (requestId: string): Promise<Row> =>
  ({ ...(await rows("SELECT status, option_id, decided_at FROM approvals WHERE id = $1::uuid", [requestId]))[0] });
const OPEN_CARD = { status: "PENDING", option_id: null, decided_at: null };
const secretsOf = (s: Scene) => rows("SELECT id, encode(ciphertext, 'base64') AS sealed FROM vault_secrets WHERE user_id = $1::uuid", [s.user.id]);
const loginsOf = (s: Scene) => rows("SELECT domain, method, connected_at FROM site_logins WHERE user_id = $1::uuid", [s.user.id]);
const resumesOf = async (s: Scene) =>
  resumeOf(await rows("SELECT payload FROM ai_jobs WHERE conversation_id = $1::uuid AND payload ? 'resume' ORDER BY created_at", [s.conversation]));
const loginAnswer = (requestId: string) =>
  ({ requestId, kind: "login", site: { domain: "saramin.co.kr" }, mode: "persistent", fields: { username: USERNAME, password: PASSWORD } });

test("a first password is not saved and its site not connected when the run cannot wake up", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  const requestId = await secureCard(s, LOGIN);
  assert.equal((await call(s.user, "POST", "/vault/secrets", loginAnswer(requestId), { key: null, deps: noWake() })).status, 500);
  assert.deepEqual(await cardState(requestId), OPEN_CARD);
  assert.deepEqual(await secretsOf(s), []);
  assert.deepEqual(await loginsOf(s), []);
});

test("an earlier password stays when the run cannot wake up, and saving again replaces it", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  const first = await saveLogin(s);
  const [old, logins] = [await secretsOf(s), await loginsOf(s)];
  const requestId = await secureCard(s, LOGIN);
  assert.equal((await call(s.user, "POST", "/vault/secrets", loginAnswer(requestId), { key: null, deps: noWake() })).status, 500);
  assert.deepEqual(await cardState(requestId), OPEN_CARD);
  assert.deepEqual(await secretsOf(s), old);
  assert.deepEqual(await loginsOf(s), logins);

  const { secretRef } = await saveLogin(s, "saramin.co.kr", requestId);
  assert.deepEqual((await secretsOf(s)).map((secret) => secret.id), [secretRef]);
  assert.deepEqual(await resumesOf(s), [
    { approvalId: first.requestId, optionId: "done", secretRef: first.secretRef },
    { approvalId: requestId, optionId: "done", secretRef },
  ]);
});

test("a card answered without a password stays open when the run cannot wake up", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  const { secretRef } = await saveLogin(s);
  const use = String((await openCard(s, "SECRET_USE", { secretRef })).data.requestId);
  const res = await call(s.user, "POST", "/vault/secret-use", { requestId: use, approved: true }, { deps: noWake() });
  assert.equal(res.status, 500);
  assert.deepEqual(await cardState(use), OPEN_CARD);
  assert.equal((await resumesOf(s)).length, 1, "only the save woke the run");
});

test("the dispatcher is told after the commit, and a kick that fails keeps the saved password", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  const requestId = await secureCard(s, LOGIN);
  const seenByKick: Array<number> = [];
  const down: typeof fetch = async () => {
    // Another connection sees the job only once it is committed.
    seenByKick.push((await resumesOf(s)).length);
    throw new Error("dispatcher down");
  };
  const res = await call(s.user, "POST", "/vault/secrets", loginAnswer(requestId),
    { key: null, env: { DISPATCH_ORIGIN: "https://dispatch.example.test" }, deps: { fetch: down } });
  assert.equal(res.status, 201, res.text);
  assert.deepEqual(seenByKick, [1, 1], "one kick and its retry");
  assert.deepEqual((await secretsOf(s)).map((secret) => secret.id), [String(res.data.secretRef)]);
});

test("open cards are rebuilt from the stored rows", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const s = await scene();
  const { secretRef } = await saveLogin(s);
  const use = String((await openCard(s, "SECRET_USE", { secretRef })).data.requestId);
  const asText = await secureCard(s, LOGIN);
  const broken = await secureCard(s, LOGIN);
  // Older rows hold the card as a JSON text, not as an object.
  await rows("UPDATE approvals SET tool_args = to_jsonb(tool_args::text) WHERE id = $1::uuid", [asText]);
  await rows("UPDATE approvals SET tool_args = to_jsonb('not json'::text) WHERE id = $1::uuid", [broken]);
  const listed = await call(s.user, "GET", "/vault/requests?status=pending");
  assert.equal(listed.status, 200, listed.text);
  const frames = new Map(items(listed.data.items).map(({ expiresAt: _at, requestId, ...frame }) => [requestId, frame]));
  assert.deepEqual(frames.get(use), { type: "request_secret_use", secretRef, site: { domain: "saramin.co.kr", name: "saramin.co.kr" }, label: "사람인 로그인", status: "pending" });
  assert.deepEqual(frames.get(asText), { type: "request_secure_input", kind: "login", label: "사람인 로그인", site: { domain: "saramin.co.kr", name: "사람인" }, mode: "persistent", identity: false, status: "pending" });
  assert.deepEqual(frames.get(broken), { type: "request_secure_input", kind: null, label: "", site: null, mode: "persistent", identity: false, status: "pending" });
});
