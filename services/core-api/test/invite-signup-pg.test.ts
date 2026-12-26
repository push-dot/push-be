// An invited person without an account signs up through the invitation. Real routes on a migrated Postgres
// (BILLING_PG_URL); the invitation token comes from the mail a fake mailer takes.
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import type { Query, Row } from "../src/db.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { TERMS_VERSION } from "../src/terms-versions.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import { everyOrder } from "../test-support/orders.ts";
import type { Side } from "../test-support/orders.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };
const ENV: CoreEnv = { APP_ENV: "production", AI_SHARED_SECRET: "test-secret" };
const PATH = "/auth/email/signup/invite";
const PASSWORD = "a-long-password-1";

let db: BotsPg | undefined;
const emails: Array<string> = [];
const keys: Array<string> = [];
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => {
  if (!db) {return;}
  await db.pg.query("DELETE FROM sign_in_repeats WHERE key = ANY($1::uuid[])", [keys]);
  await db.pg.query("DELETE FROM users WHERE email = ANY($1::text[])", [emails]);
  await db.close();
});

const sql = async (text: string, params: Array<unknown> = []): Promise<Array<Row>> => (await db!.pg.query(text, params)).rows;
const key = (): string => { const made = randomUUID(); keys.push(made); return made; };
const address = (): string => { const email = `${randomUUID()}@invite-signup.test`; emails.push(email); return email; };
const ip = (): string => `10.${randomInt(250)}.${randomInt(250)}.${randomInt(250)}`;

type Reply = {
  status: number;
  data: { restored?: boolean; accessToken?: string; refreshToken?: string; user?: { id: string }; role?: string; companyName?: string; email?: string };
  error: { code?: string; message?: string; requestId?: string; details?: { field?: string; accountType?: string; retryAfterSec?: number } | null } | undefined;
  cookie: string;
};
type Fields = { [field: string]: string | boolean | undefined };
type Options = { key?: string; from?: string; token?: string; headers?: Record<string, string>; now?: Date; query?: Query; extra?: Partial<Deps> };

const request = async (method: string, path: string, body?: unknown, options: Options = {}): Promise<Reply> => {
  resetLimits();
  const headers = new Headers({ "content-type": "application/json", "cf-connecting-ip": options.from ?? ip(), ...options.headers });
  if (options.key) {headers.set("idempotency-key", options.key);}
  if (options.token) {headers.set("authorization", `Bearer ${options.token}`);}
  const res = await handle(new Request("https://core.example/api/v1" + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), ENV,
    { query: options.query ?? db!.pg.query, transaction: db!.pg.transaction, now: () => options.now ?? new Date(), ...options.extra });
  const text = await res.text();
  const json: { data?: Reply["data"]; error?: Reply["error"] } = text ? JSON.parse(text) : {};
  return { status: res.status, data: json.data ?? {}, error: json.error, cookie: res.headers.get("set-cookie") ?? "" };
};

const form = (token: string, more: Fields = {}) =>
  ({ token, displayName: "초대 받은 사람", password: PASSWORD, agreeTerms: true, termsVersion: TERMS_VERSION, ...more });
const signup = (token: string, options: Options = {}, more: Fields = {}) => request("POST", PATH, form(token, more), options);

const mailed: Array<string> = [];
const mailer: Partial<Deps> = { mailer: { send: async (mail) => { mailed.push(/\/invites\/([^\s"<]+)/.exec(mail.text)?.[1] ?? ""); } } };

const company = async (): Promise<Person> => {
  const boss = await db!.employer("초대 회사", address());
  // Invitations take seats, which only a paid plan has.
  await sql("UPDATE companies SET plan = 'ULTRA' WHERE id = $1", [boss.companyId]);
  return boss;
};
const invite = async (boss: Person, email: string): Promise<{ id: string; token: string }> => {
  const res = await db!.call(boss, "POST", "/companies/me/invites", { email }, mailer);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const rows = await sql("SELECT id FROM company_invites WHERE company_id = $1 AND lower(email) = $2 AND accepted_at IS NULL", [boss.companyId, email]);
  return { id: String(rows[0].id), token: mailed.at(-1) ?? "" };
};
const invited = async () => {
  const boss = await company();
  const email = address();
  return { boss, email, ...(await invite(boss, email)) };
};

const written = async (email: string): Promise<{ users: number; members: number; consents: number }> => {
  const [row] = await sql(`SELECT count(u.id)::int AS users, count(m.user_id)::int AS members, count(c.user_id)::int AS consents
    FROM users u LEFT JOIN company_members m ON m.user_id = u.id LEFT JOIN user_consents c ON c.user_id = u.id WHERE lower(u.email) = $1`, [email]);
  return { users: Number(row.users), members: Number(row.members), consents: Number(row.consents) };
};
const NOTHING = { users: 0, members: 0, consents: 0 };
const ONE = { users: 1, members: 1, consents: 1 };
const open = async (id: string): Promise<boolean> =>
  (await sql("SELECT 1 FROM company_invites WHERE id = $1 AND accepted_at IS NULL", [id])).length === 1;
const refusal = (reply: Reply) => {
  const { requestId: _requestId, ...error } = reply.error ?? {};
  return { status: reply.status, error };
};
const GONE = { status: 404, error: { code: "NOT_FOUND", message: "resource not found", details: null } };

/** Holds every request at the last read before its writes until `count` of them stand there. */
const together = (count: number): Query => {
  let arrived = 0;
  const held = { open: (): void => {} };
  const all = new Promise<void>((resolve) => { held.open = resolve; });
  return async (text, params) => {
    const result = await db!.pg.query(text, params);
    if (text.startsWith("SELECT id, is_employer FROM users")) {
      arrived += 1;
      if (arrived >= count) {held.open();}
      await all;
    }
    return result;
  };
};

test("an invited person previews, signs up and is a MEMBER at once", skip, async () => {
  const { boss, email, id, token } = await invited();
  const preview = await request("GET", `/companies/invites/${token}`);
  assert.deepEqual([preview.status, preview.data.email], [200, email]);
  const res = await signup(token);
  assert.equal(res.status, 200, JSON.stringify(res.error));
  assert.equal(res.data.restored, false);
  const mine = await request("GET", "/companies/me", undefined, { token: res.data.accessToken });
  assert.deepEqual([mine.status, mine.data.role], [200, "MEMBER"]);
  const members = await db!.call(boss, "GET", "/companies/me/members");
  assert.ok(JSON.stringify(members.body).includes(email));
  const invites = await db!.call(boss, "GET", "/companies/me/invites");
  assert.ok(!JSON.stringify(invites.body).includes(id));
  const [user] = await sql("SELECT provider, is_employer, phone, email_verified_at FROM users WHERE id = $1", [res.data.user?.id]);
  assert.deepEqual([user.provider, user.is_employer, user.phone], ["email", true, null]);
  assert.ok(user.email_verified_at);
});

test("the terms record holds the agreed version and the three times", skip, async () => {
  const { email, token } = await invited();
  const now = new Date();
  assert.equal((await signup(token, { now })).status, 200);
  const [row] = await sql("SELECT c.reference_data, c.terms_version, c.age14_at, c.service_terms_at, c.privacy_at, c.ai_transfer_at FROM user_consents c JOIN users u ON u.id = c.user_id WHERE lower(u.email) = $1", [email]);
  assert.deepEqual([row.reference_data, row.terms_version, row.ai_transfer_at], [false, TERMS_VERSION, null]);
  for (const column of ["age14_at", "service_terms_at", "privacy_at"]) {
    assert.equal(new Date(String(row[column])).getTime(), now.getTime(), column);
  }
});

test("a field error is the same for any token and writes nothing", skip, async () => {
  const { email, id, token } = await invited();
  const bad: Array<[string, Fields]> = [
    ["displayName", { displayName: "  " }], ["password", { password: "1234567" }],
    ["agreeTerms", { agreeTerms: "true" }], ["termsVersion", { termsVersion: "0.1" }],
  ];
  for (const [field, more] of bad) {
    for (const each of [token, "no-such-token"]) {
      const res = await signup(each, {}, more);
      assert.deepEqual([res.status, res.error?.code, res.error?.details?.field], [400, "VALIDATION_ERROR", field]);
    }
  }
  assert.deepEqual([await written(email), await open(id)], [NOTHING, true]);
});

test("every dead token gets one answer and writes nothing", skip, async () => {
  const expired = await invited();
  await sql("UPDATE company_invites SET expires_at = now() - interval '1 minute' WHERE id = $1", [expired.id]);
  const used = await invited();
  assert.equal((await signup(used.token)).status, 200);
  const taken = await invited();
  assert.equal((await db!.call(taken.boss, "DELETE", `/companies/me/invites/${taken.id}`)).status, 204);
  const replaced = await invited();
  // The same invitation is sent again after the 60 s wait, with a new token.
  assert.equal((await db!.call(replaced.boss, "POST", "/companies/me/invites", { email: replaced.email }, { ...mailer, now: () => new Date(Date.now() + 61_000) })).status, 201);
  const deleting = await invited();
  await sql("UPDATE companies SET deletion_requested_at = now() WHERE id = $1", [deleting.boss.companyId]);
  for (const [name, each] of Object.entries({ unknown: { token: "no-such-token", email: "" }, expired, used, taken, replaced, deleting })) {
    assert.deepEqual(refusal(await signup(each.token)), GONE, name);
    if (name !== "used" && each.email) {assert.deepEqual(await written(each.email), NOTHING, name);}
  }
  assert.deepEqual(await written(used.email), ONE);
});

test("email, companyId and role in the body change nothing", skip, async () => {
  const { boss, email, token } = await invited();
  const other = await company();
  const wanted = address();
  const res = await signup(token, {}, { email: wanted, companyId: other.companyId, role: "ADMIN" });
  assert.equal(res.status, 200);
  const [row] = await sql("SELECT u.email, m.company_id, m.role FROM users u JOIN company_members m ON m.user_id = u.id WHERE u.id = $1", [res.data.user?.id]);
  assert.deepEqual([row.email, row.company_id, row.role], [email, boss.companyId, "MEMBER"]);
  assert.deepEqual(await written(wanted), NOTHING);
});

test("an address with an account is 409 and the invitation stays open", skip, async () => {
  for (const employer of [false, true]) {
    const boss = await company();
    const email = address();
    await sql("INSERT INTO users (id, provider, provider_subject, display_name, is_employer, email) VALUES ($1::uuid, 'test', $1::uuid::text, 'a', $2, $3)", [randomUUID(), employer, email]);
    const { id, token } = await invite(boss, email);
    const res = await signup(token);
    assert.deepEqual([res.status, res.error?.code, res.error?.details?.accountType], [409, "EMAIL_TAKEN", employer ? "EMPLOYER" : "PERSONAL"]);
    assert.deepEqual([await written(email), await open(id)], [{ users: 1, members: 0, consents: 0 }, true]);
  }
});

const answered = (reply: Reply): string => [reply.status, reply.error?.code, reply.data.user?.id].filter(Boolean).join(" ");

test("two requests at the same moment make one account", skip, async () => {
  const errors: Array<string> = [];
  const extra = { capture: (error: unknown) => { errors.push(String(error)); } };
  const seen = (replies: Array<Reply>) => `answers: ${replies.map(answered).join(" | ")}; server: ${errors.join(" | ") || "no error"}`;

  const plain = await invited();
  const query = together(2);
  const both = await Promise.all([signup(plain.token, { query, extra }), signup(plain.token, { query, extra })]);
  assert.deepEqual(both.map((res) => res.status).sort((a, b) => a - b), [200, 404], seen(both));
  assert.deepEqual(await written(plain.email), ONE);

  const keyed = await invited();
  const same = key();
  const pair = await Promise.all([signup(keyed.token, { key: same, extra }), signup(keyed.token, { key: same, extra })]);
  // The second finds the first still running, or done and then gets the same account.
  const [won, other] = [...pair].sort((a, b) => a.status - b.status);
  assert.ok(won.status === 200 && (other.status === 409 ? other.error?.code === "IDEMPOTENCY_CONFLICT" : other.data.user?.id === won.data.user?.id), seen(pair));
  assert.deepEqual(await written(keyed.email), ONE);
});

const keyedSignup = (which: 0 | 1) => (made: { token: string; keys: ReadonlyArray<string | undefined> }, on: Side) =>
  signup(made.token, { key: made.keys[which], query: on.deps.query, extra: on.deps });

for (const [name, keysOf] of [
  ["the same key", () => { const same = key(); return [same, same]; }],
  ["two keys", () => [key(), key()]],
  ["no key", () => [undefined, undefined]],
] as const) {
  test(`signup with ${name}: every order of two requests makes one account and answers no server error`, skip, async (t) => {
    const orders = await everyOrder(db!.pg, async () => ({ ...(await invited()), keys: keysOf() }), keyedSignup(0), keyedSignup(1));
    assert.ok(orders.length > 3);
    for (const { at, statement, held, free, waited, errors, made } of orders) {
      const line = `held before ${at} "${statement}": held ${answered(held)}, other ${answered(free)}${waited ? " (waited)" : ""}; server: ${errors.join(" | ") || "no error"}`;
      t.diagnostic(line);
      const won = [held, free].filter((reply) => reply.status === 200);
      assert.ok(won.length > 0 && new Set(won.map((reply) => reply.data.user?.id)).size === 1, line);
      for (const reply of [held, free].filter((each) => each.status !== 200)) {
        assert.ok(["409 IDEMPOTENCY_CONFLICT", "404 NOT_FOUND", "409 EMAIL_TAKEN"].includes(answered(reply)), line);
      }
      assert.deepEqual(await written(made.email), ONE, line);
    }
  });
}

test("a repeat with the same key gets a session of the same account for ten minutes", skip, async () => {
  const { email, token } = await invited();
  const same = key();
  const first = await signup(token, { key: same });
  const again = await signup(token, { key: same });
  assert.deepEqual([first.status, again.status], [200, 200]);
  assert.equal(again.data.user?.id, first.data.user?.id);
  assert.ok(again.data.accessToken);
  const other = await signup((await invited()).token, { key: same });
  assert.deepEqual([other.status, other.error?.code], [409, "IDEMPOTENCY_CONFLICT"]);
  const late = await signup(token, { key: same, now: new Date(Date.now() + 11 * 60_000) });
  assert.deepEqual(refusal(late), GONE);
  assert.deepEqual(await written(email), ONE);
});

test("an invitation taken back at the same moment leaves all or nothing", skip, async () => {
  const before_ = await invited();
  const takeBack: Query = async (text, params) => {
    if (text.startsWith("WITH claimed")) {await sql("DELETE FROM company_invites WHERE id = $1", [before_.id]);}
    return db!.pg.query(text, params);
  };
  assert.deepEqual(refusal(await signup(before_.token, { query: takeBack })), GONE);
  assert.deepEqual(await written(before_.email), NOTHING);

  for (let round = 0; round < 5; round += 1) {
    const raced = await invited();
    const [joined, removed] = await Promise.all([signup(raced.token), db!.call(raced.boss, "DELETE", `/companies/me/invites/${raced.id}`)]);
    assert.deepEqual([joined.status, removed.status], joined.status === 200 ? [200, 404] : [404, 204]);
    assert.deepEqual(await written(raced.email), joined.status === 200 ? ONE : NOTHING);
  }
});

test("the new member is no admin, and after removal reaches no company route", skip, async () => {
  const { boss, token } = await invited();
  const res = await signup(token);
  const session = { token: res.data.accessToken };
  const refused = await request("POST", "/companies/me/invites", { email: address() }, { ...session, key: key() });
  assert.equal(refused.status, 403);
  assert.equal((await request("DELETE", `/companies/me/members/${boss.id}`, undefined, session)).status, 403);
  assert.equal((await db!.call(boss, "DELETE", `/companies/me/members/${res.data.user?.id}`)).status, 204);
  for (const path of ["/companies/me", "/companies/me/members", "/companies/me/invites"]) {
    assert.ok([403, 404].includes((await request("GET", path, undefined, session)).status), path);
  }
});

test("the eleventh try from one address in a minute is 429", skip, async () => {
  const from = ip();
  const now = new Date();
  for (let attempt = 0; attempt < 10; attempt += 1) {
    assert.equal((await signup("no-such-token", { from, now })).status, 404);
  }
  const res = await signup("no-such-token", { from, now });
  assert.deepEqual([res.status, res.error?.code], [429, "RATE_LIMITED"]);
});

test("the new password signs in and the web gets the session cookie", skip, async () => {
  const { email, token } = await invited();
  const res = await signup(token, { headers: { "x-csrf": "1" } });
  assert.equal(res.status, 200);
  assert.match(res.cookie, /^push_rt=.+HttpOnly/);
  assert.equal(res.data.refreshToken, undefined);
  const login = await request("POST", "/auth/email/login", { email, password: PASSWORD });
  assert.equal(login.status, 200);
  assert.ok(login.data.accessToken);
});
