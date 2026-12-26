// The limits for mails to an address somebody types, on a migrated Postgres (BILLING_PG_URL). The clock is moved by
// hand; rows of earlier mails are seeded where reaching a limit through the routes would take hundreds of requests.
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import type { Deps } from "../src/handler.ts";
import type { Mail } from "../src/mail/mailer.ts";
import { ipLimitKey } from "../src/ratelimit.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const address = (): string => `${randomUUID()}@mail-limit.test`;
const at = (time: number): Partial<Deps> => ({ now: () => new Date(time) });
const sql = async (text: string, params: Array<unknown> = []) => (await db!.pg.query(text, params)).rows;
const counted = async (column: "owner" | "address_hash", value: string): Promise<number> =>
  Number((await sql(`SELECT count(*) AS n FROM mail_sends WHERE ${column} = $1`, [value]))[0].n);
const hashOf = (value: string): Promise<string> => ipLimitKey(undefined, value);

const box = () => {
  const mails: Array<Mail> = [];
  return { mails, deps: { mailer: { send: async (mail: Mail) => { mails.push(mail); } } } satisfies Partial<Deps> };
};
const broken: Partial<Deps> = { mailer: { send: async () => { throw new Error("mail down"); } } };

const company = async (): Promise<Person> => {
  const boss = await db!.employer("메일 한도 회사", address());
  await sql("UPDATE companies SET plan = 'ULTRA' WHERE id = $1", [boss.companyId]);
  return boss;
};

/** No plan has more than five seats; these deps let one company hold any number of open invitations. */
const roomy = (boss: Person): Partial<Deps> => ({
  query: async (text, params = []) => {
    const answer = await db!.queryAs(boss)(text, params);
    return text.includes("AS member_count") ? { ...answer, rows: answer.rows.map((row) => ({ ...row, invite_count: 0 })) } : answer;
  },
  transaction: (work) => db!.pg.transaction!((q) => work((text, params = []) =>
    q(text, text.startsWith("INSERT INTO company_invites") ? params.map((value, index) => (index === 6 ? 1000 : value)) : params))),
});

const invite = (boss: Person, email: string, ...extra: Array<Partial<Deps>>) =>
  db!.call(boss, "POST", "/companies/me/invites", { email }, Object.assign({}, ...extra));
const rowsFor = (boss: Person, email: string) => sql("SELECT id, token_hash, expires_at FROM company_invites WHERE company_id = $1 AND lower(email) = $2", [boss.companyId, email]);

test("a company sends 20 invitations in any hour and 50 in any 24 hours", skip, async () => {
  const boss = await company();
  const { mails, deps } = box();
  const start = Date.now();
  const send = (time: number, many: number) => Promise.all(Array.from({ length: many }, () => invite(boss, address(), roomy(boss), deps, at(time))));
  const first = await send(start, 25);
  assert.equal(first.filter((r) => r.status === 201).length, 20);
  const refused = first.filter((r) => r.status === 429);
  assert.equal(refused.length, 5);
  assert.deepEqual(refused[0].error?.details, { retryAfterSec: 3600, retryAt: new Date(start + HOUR).toISOString(), reason: "INVITE_COMPANY" });
  assert.equal(mails.length, 20);
  assert.equal(await counted("owner", boss.companyId!), 20);
  assert.equal((await send(start + HOUR - 1000, 1))[0].status, 429);
  assert.equal((await send(start + 61 * MINUTE, 20)).filter((r) => r.status === 201).length, 20);
  assert.equal((await send(start + 122 * MINUTE, 10)).filter((r) => r.status === 201).length, 10);
  const [over] = await send(start + 122 * MINUTE, 1);
  assert.equal(over.status, 429);
  assert.equal(over.error?.details.retryAt, new Date(start + 24 * HOUR).toISOString());
  assert.equal(over.error?.details.reason, "INVITE_COMPANY");
  assert.equal((await send(start + 24 * HOUR, 1))[0].status, 201);
});

test("one address, invited twice at the same moment, has one row and one mail", skip, async () => {
  const boss = await company();
  const { mails, deps } = box();
  const email = address();
  const both = await Promise.all([invite(boss, email, deps), invite(boss, email.toUpperCase(), deps)]);
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 429]);
  assert.equal((await rowsFor(boss, email)).length, 1);
  assert.equal(mails.length, 1);
  assert.equal(await counted("owner", boss.companyId!), 1);
});

test("inviting again sends the same invitation, live or lapsed, and waits 60 seconds on both routes", skip, async () => {
  const boss = await company();
  const { mails, deps } = box();
  const email = address();
  const start = Date.now();
  assert.equal((await invite(boss, email, deps, at(start))).status, 201);
  const [row] = await rowsFor(boss, email);
  const resend = (time: number) => db!.call(boss, "POST", `/companies/me/invites/${String(row.id)}/resend`, undefined, { ...deps, ...at(time) });
  assert.equal((await resend(start + 30_000)).status, 429);
  const again = await invite(boss, email, deps, at(start + 30_000));
  assert.equal(again.status, 429);
  assert.equal(again.error?.details.retryAfterSec, 30);
  // A lapsed invitation is sent again, not doubled.
  assert.equal((await invite(boss, email, deps, at(start + 8 * 24 * HOUR))).status, 201);
  assert.deepEqual((await rowsFor(boss, email)).map((r) => String(r.id)), [String(row.id)]);
  assert.equal(mails.length, 2);
});

test("an address gets 3 invitations in 24 hours over all companies, and deleting one gives nothing back", skip, async () => {
  const { deps } = box();
  const email = address();
  const bosses = [await company(), await company(), await company()];
  for (const boss of bosses) {assert.equal((await invite(boss, email, deps)).status, 201);}
  const [row] = await rowsFor(bosses[0], email);
  assert.equal((await db!.call(bosses[0], "DELETE", `/companies/me/invites/${String(row.id)}`)).status, 204);
  const fourth = await invite(await company(), email, deps);
  assert.equal(fourth.status, 429);
  assert.equal(fourth.error?.details.reason, "MAIL_ADDRESS");
  assert.equal(await counted("address_hash", await hashOf(email)), 3);
});

test("an invitation mail that fails counts nothing and leaves the invitation as it was", skip, async () => {
  const boss = await company();
  const email = address();
  assert.equal((await invite(boss, email, broken)).status, 502);
  assert.equal((await rowsFor(boss, email)).length, 0);
  assert.equal(await counted("owner", boss.companyId!), 0);
  const start = Date.now();
  assert.equal((await invite(boss, email, box().deps, at(start))).status, 201);
  const [kept] = await rowsFor(boss, email);
  assert.equal((await invite(boss, email, broken, at(start + 2 * MINUTE))).status, 502);
  assert.deepEqual((await rowsFor(boss, email))[0], kept);
  assert.equal(await counted("owner", boss.companyId!), 1);
});

// Rows of mails sent earlier: `many` of them, `ago` before `time`.
const seed = async (many: number, mail: { kind: string; owner?: string; address?: string }, time: number, ago: number): Promise<void> => {
  await sql(
    "INSERT INTO mail_sends (id, kind, owner, address_hash, sent_at) SELECT gen_random_uuid(), $1, $2, $3, $4 FROM generate_series(1, $5)",
    [mail.kind, mail.owner ?? null, await hashOf(mail.address ?? address()), new Date(time - ago).toISOString(), many]);
};
const person = async (): Promise<Person> => db!.person("FREE");
const contactCode = (user: Person, email: string, extra: Partial<Deps>) => db!.call(user, "POST", "/me/contact/email/send", { email }, extra);
const companyCode = (user: Person, email: string, extra: Partial<Deps>) => db!.call(user, "POST", "/me/company-verification/email", { email }, extra);

/** The mail that fills the limit goes out, the next one is 429 until `opens`. */
const edge = async (send: (time: number) => Promise<{ status: number; error: { details: Record<string, unknown> } | undefined }>, time: number, opens: number, reason: string) => {
  assert.equal((await send(time)).status, 202);
  const next = await send(time + 2 * MINUTE);
  assert.equal(next.status, 429);
  assert.equal(next.error?.details.reason, reason);
  assert.equal(next.error?.details.retryAt, new Date(opens).toISOString());
  assert.equal((await send(opens)).status, 202);
};

test("a signed-in person gets 10 codes in any hour and 20 in any 24 hours, both kinds together", skip, async () => {
  const time = Date.now();
  for (const [many, ago, hours] of [[9, 50 * MINUTE, 1], [19, 23 * HOUR, 24]] as const) {
    const user = await person();
    await seed(many - 4, { kind: "CONTACT", owner: user.id }, time, ago);
    await seed(4, { kind: "COMPANY", owner: user.id }, time, ago);
    await edge((now) => contactCode(user, address(), { ...box().deps, ...at(now) }), time, time - ago + hours * HOUR, "MAIL_ACCOUNT");
  }
});

test("an address gets 10 codes in 24 hours from signed-in people, both kinds together", skip, async () => {
  const time = Date.now();
  const email = address();
  await seed(5, { kind: "CONTACT", address: email }, time, 23 * HOUR);
  await seed(4, { kind: "COMPANY", address: email }, time, 23 * HOUR);
  const user = await person();
  assert.equal((await companyCode(user, email, { ...box().deps, ...at(time) })).status, 202);
  const next = await contactCode(await person(), email, { ...box().deps, ...at(time) });
  assert.equal(next.status, 429);
  assert.equal(next.error?.details.reason, "MAIL_ADDRESS");
  assert.equal((await contactCode(await person(), email, { ...box().deps, ...at(time + HOUR) })).status, 202);
});

const signup = (email: string, ip: string, extra: Partial<Deps>) => db!.call({ id: randomUUID(), plan: "FREE" }, "POST", "/auth/email/signup",
  { email, displayName: "Owner", accountType: "EMPLOYER", agreeTerms: true }, extra, { headers: { "cf-connecting-ip": ip } });

test("a signup code: 10 in 24 hours to an address, 60 an hour and 200 a day from one IP", skip, async () => {
  const time = Date.now();
  const ip = () => `10.${randomInt(250)}.${randomInt(250)}.${randomInt(250)}`;
  const email = address();
  await seed(9, { kind: "SIGNUP", address: email }, time, 23 * HOUR);
  await edge((now) => signup(email, ip(), { ...box().deps, ...at(now) }), time, time + HOUR, "MAIL_ADDRESS");
  for (const [many, ago, hours] of [[59, 50 * MINUTE, 1], [199, 23 * HOUR, 24]] as const) {
    const from = ip();
    await seed(many, { kind: "SIGNUP", owner: await hashOf(from) }, time, ago);
    await edge((now) => signup(address(), from, { ...box().deps, ...at(now) }), time, time - ago + hours * HOUR, "MAIL_ACCOUNT");
  }
});

test("two code requests at the same moment send one mail, and a failed one counts nothing", skip, async () => {
  const user = await person();
  const email = address();
  const { mails, deps } = box();
  const both = await Promise.all([contactCode(user, email, deps), contactCode(user, email, deps)]);
  assert.deepEqual(both.map((r) => r.status).sort(), [202, 429]);
  assert.equal(mails.length, 1);
  const other = await person();
  assert.equal((await contactCode(other, address(), broken)).status, 500);
  assert.equal(await counted("owner", other.id), 0);
});

const reset = (email: string, extra: Partial<Deps>) => db!.call({ id: randomUUID(), plan: "FREE" }, "POST", "/auth/email/password-reset", { email }, extra);

test("a password reset counts and answers the same with and without an account: 5 an hour", skip, async () => {
  const known = address();
  await db!.employer("재설정 회사", known);
  const time = Date.now();
  const answers: Array<unknown> = [];
  for (const email of [known, address()]) {
    await seed(4, { kind: "RESET", address: email }, time, 50 * MINUTE);
    const fifth = await reset(email, { ...box().deps, ...at(time) });
    const sixth = await reset(email, { ...box().deps, ...at(time) });
    answers.push([fifth.status, fifth.data, sixth.status, sixth.error?.details]);
    assert.equal((await reset(email, { ...box().deps, ...at(time + 10 * MINUTE) })).status, 202);
  }
  assert.deepEqual(answers[0], answers[1]);
  assert.deepEqual(answers[0], [202, { accepted: true }, 429, { retryAfterSec: 600, retryAt: new Date(time + 10 * MINUTE).toISOString(), reason: "MAIL_ADDRESS" }]);
  const failing = address();
  await db!.employer("재설정 회사", failing);
  assert.equal((await reset(failing, broken)).status, 500);
  assert.equal(await counted("address_hash", await hashOf(failing)), 0);
});
