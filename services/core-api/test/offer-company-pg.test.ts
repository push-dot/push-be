// A sent offer belongs to the company it was sent for: its sender acts on it while a member of that company. Real Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";

import type { Row } from "../src/db.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = URL_ ? false : "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const rows = (value: unknown): Array<Row> => (Array.isArray(value) ? value.filter((item): item is Row => typeof item === "object" && item !== null) : []);
const idsOf = (value: unknown): Array<string> => rows(value).map((row) => String(row.id)).sort();
const sorted = (...ids: Array<string>): Array<string> => [...ids].sort();
const field = (value: unknown, key: string): string => String((typeof value === "object" && value !== null ? Object.entries(value).find(([name]) => name === key)?.[1] : undefined) ?? "");

const ask = (user: Person, method: string, path: string, body?: unknown) => db!.call(user, method, path, body);

const company = async (name: string): Promise<{ id: string; admin: Person }> => {
  const admin = await db!.employer(name, `boss@${crypto.randomUUID()}.example`);
  return { id: String(admin.companyId), admin };
};

const join = async (userId: string, companyId: string, role = "MEMBER") => {
  await db!.pg.query("INSERT INTO company_members (company_id, user_id, role) VALUES ($1::uuid, $2::uuid, $3)", [companyId, userId, role]);
};

/** An employer account that is a member of this company and of no other. */
const recruiter = async (companyId: string, role = "MEMBER"): Promise<Person> => {
  const user = await db!.employer("own", `r@${crypto.randomUUID()}.example`);
  await db!.pg.query("DELETE FROM company_members WHERE user_id = $1", [user.id]);
  await join(user.id, companyId, role);
  return { ...user, companyId };
};

const candidate = async (): Promise<Person> => {
  const user = await db!.person("FREE");
  await db!.pg.query("INSERT INTO profiles (user_id, headline, open_to_offers, contact) VALUES ($1, 'Backend', true, 'call me')", [user.id]);
  return user;
};

const postingOf = async (companyId: string): Promise<string> => {
  const id = crypto.randomUUID();
  await db!.pg.query(
    `INSERT INTO job_postings (id, company_id, company, title, job_category, career_min, location, employment_type, description, status)
     VALUES ($1::uuid, $2::uuid, 'c', 'Backend', 'dev', 0, 'Seoul', 'full_time', 'd', 'OPEN')`,
    [id, companyId]);
  return id;
};

const send = (sender: Person, to: Person, postingId?: string) => ask(sender, "POST", `/profiles/${to.id}/offer`, { message: "join us", postingId });

const sent = async (sender: Person, to: Person, postingId?: string): Promise<string> => {
  const res = await send(sender, to, postingId);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return String(res.data.id);
};

const accept = async (receiver: Person, offer: string) => assert.equal((await ask(receiver, "POST", `/me/offers/${offer}/accept`, {})).status, 200);
const say = (user: Person, offer: string) => ask(user, "POST", `/me/offers/${offer}/messages`, { body: "hello" });

const listed = async (user: Person, query: string) => {
  const res = await ask(user, "GET", `/me/offers?${query}`);
  assert.equal(res.status, 200);
  return { ids: idsOf(res.body.data), total: Number(field(res.body.page, "total")) };
};

const notices = async (user: Person) => {
  const list = await ask(user, "GET", "/me/notifications");
  const unread = await ask(user, "GET", "/me/notifications/unread");
  return {
    offers: rows(list.body.data).map((row) => String(field(row.target, "id"))).sort(),
    unread: Number(unread.data.count),
  };
};

const noticeRows = async (user: Person): Promise<number> =>
  Number((await db!.pg.query("SELECT count(*)::int AS n FROM notifications WHERE user_id = $1", [user.id])).rows[0]?.n);

/** Every answer the sender gets about one offer, as status codes. */
const actions = async (user: Person, offer: string) => ({
  get: (await ask(user, "GET", `/me/offers/${offer}`)).status,
  messages: (await ask(user, "GET", `/me/offers/${offer}/messages`)).status,
  post: (await say(user, offer)).status,
  archive: (await ask(user, "POST", `/me/offers/${offer}/archive`)).status,
  unarchive: (await ask(user, "POST", `/me/offers/${offer}/unarchive`)).status,
  report: (await ask(user, "POST", `/me/offers/${offer}/report`, { reason: "spam" })).status,
});
const CLOSED = { get: 404, messages: 404, post: 404, archive: 404, unarchive: 404, report: 404 };

/** What the sender sees of the person they offered. */
const profileOf = async (user: Person, target: Person) => {
  const detail = await ask(user, "GET", `/profiles/${target.id}`);
  const explore = await ask(user, "GET", "/profiles?explore=offers");
  return {
    offered: detail.data.offered,
    contact: detail.data.contact,
    explore: rows(explore.body.data).some((row) => row.userId === target.id),
  };
};

/** A member with an accepted offer with a posting, an accepted one without (archived) and one still open. */
const scene = async () => {
  const first = await company("First");
  const member = await recruiter(first.id);
  const [withPosting, plain, open] = [await candidate(), await candidate(), await candidate()];
  const a = await sent(member, withPosting, await postingOf(first.id));
  const b = await sent(member, plain);
  const c = await sent(member, open);
  await accept(withPosting, a);
  await accept(plain, b);
  assert.equal((await say(withPosting, a)).status, 201);
  assert.equal((await ask(member, "POST", `/me/offers/${b}/archive`)).status, 200);
  return { first, member, withPosting, plain, open, a, b, c };
};

const remove = async (admin: Person, member: Person) => assert.equal((await ask(admin, "DELETE", `/companies/me/members/${member.id}`)).status, 204);

test("the sender of an offer reads and writes it while in the company it was sent for", { skip }, async () => {
  const s = await scene();
  assert.deepEqual(await listed(s.member, "box=sent"), { ids: sorted(s.a, s.c), total: 2 });
  assert.deepEqual(await listed(s.member, "box=sent&archived=1"), { ids: [s.b], total: 1 });
  assert.deepEqual(await profileOf(s.member, s.withPosting), { offered: true, contact: "call me", explore: true });
  assert.deepEqual(await notices(s.member), { offers: sorted(s.a, s.a, s.b), unread: 3 });
  assert.equal((await ask(s.member, "GET", `/me/offers/${s.a}`)).data.canSend, true);

  await remove(s.first.admin, s.member);
  assert.deepEqual(await listed(s.member, "box=sent"), { ids: [], total: 0 });
  assert.deepEqual(await listed(s.member, "box=sent&archived=1"), { ids: [], total: 0 });
  assert.deepEqual(await actions(s.member, s.a), CLOSED);
  assert.deepEqual(await actions(s.member, s.b), CLOSED);
  assert.deepEqual(await profileOf(s.member, s.withPosting), { offered: false, contact: null, explore: false });
  assert.deepEqual(await notices(s.member), { offers: [], unread: 0 });
});

test("the receiver keeps an offer whose sender left the company, without a new notice to that sender", { skip }, async () => {
  const s = await scene();
  await remove(s.first.admin, s.member);
  const before = await noticeRows(s.member);

  assert.deepEqual(await listed(s.withPosting, "box=received"), { ids: [s.a], total: 1 });
  const got = await ask(s.withPosting, "GET", `/me/offers/${s.a}`);
  assert.equal(got.status, 200);
  assert.equal(got.data.canSend, false);
  assert.equal(field(got.data.sender, "companyName"), "First");
  assert.equal(rows((await ask(s.withPosting, "GET", `/me/offers/${s.a}/messages`)).body.data).length, 1);
  const refused = await say(s.withPosting, s.a);
  assert.equal(refused.status, 409);
  assert.equal(refused.error?.code, "CONFLICT");
  await accept(s.open, s.c);
  assert.equal(await noticeRows(s.member), before);
});

test("in a second company the old offers stay with the first one, and each company sends a candidate one offer", { skip }, async () => {
  const s = await scene();
  await remove(s.first.admin, s.member);
  const second = await company("Second");
  await join(s.member.id, second.id);

  assert.deepEqual(await listed(s.member, "box=sent"), { ids: [], total: 0 });
  assert.equal((await ask(s.member, "GET", `/me/offers/${s.a}`)).status, 404);
  const old = await ask(s.withPosting, "GET", `/me/offers/${s.a}`);
  assert.equal(field(old.data.sender, "companyName"), "First");
  assert.equal(old.data.canSend, false);

  const again = await sent(s.member, s.withPosting);
  assert.equal(field((await ask(s.withPosting, "GET", `/me/offers/${again}`)).data.sender, "companyName"), "Second");
  assert.equal((await send(s.member, s.withPosting)).status, 409);
  assert.deepEqual(await listed(s.member, "box=sent"), { ids: [again], total: 1 });
});

test("back in the first company the sender has the offers again", { skip }, async () => {
  const s = await scene();
  await remove(s.first.admin, s.member);
  await join(s.member.id, s.first.id);

  assert.deepEqual(await listed(s.member, "box=sent"), { ids: sorted(s.a, s.c), total: 2 });
  assert.deepEqual(await listed(s.member, "box=sent&archived=1"), { ids: [s.b], total: 1 });
  assert.equal((await say(s.member, s.a)).status, 201);
  assert.deepEqual(await profileOf(s.member, s.withPosting), { offered: true, contact: "call me", explore: true });
  assert.equal((await notices(s.member)).unread, 3);
});

test("an admin who becomes a member keeps their own offers", { skip }, async () => {
  const first = await company("First");
  const other = await recruiter(first.id);
  const to = await candidate();
  const offer = await sent(first.admin, to);
  assert.equal((await ask(first.admin, "PATCH", `/companies/me/members/${other.id}`, { role: "ADMIN" })).status, 204);
  assert.deepEqual(await listed(first.admin, "box=sent"), { ids: [offer], total: 1 });
  assert.equal((await ask(other, "GET", `/me/offers/${offer}`)).status, 404);
});

test("an offer of a personal account without a company stays theirs, also after they join one", { skip }, async () => {
  const sender = await db!.person("FREE");
  const domain = `co-${crypto.randomUUID()}.example`;
  await db!.pg.query(
    "INSERT INTO personal_company_verifications (user_id, email, email_domain, verified_at, expires_at) VALUES ($1, $2, $3, now(), now() + interval '1 year')",
    [sender.id, `a@${domain}`, domain]);
  const to = await candidate();
  const offer = await sent(sender, to);
  await accept(to, offer);
  assert.equal((await say(sender, offer)).status, 201);

  await join(sender.id, (await company("Later")).id);
  assert.deepEqual(await listed(sender, "box=sent"), { ids: [offer], total: 1 });
  assert.equal((await say(sender, offer)).status, 201);
  assert.equal(field((await ask(to, "GET", `/me/offers/${offer}`)).data.sender, "kind"), "PERSON");
});

test("an employer offer without a company on it is closed for its sender", { skip }, async () => {
  const first = await company("First");
  const to = await candidate();
  const offer = await sent(first.admin, to);
  await db!.pg.query("UPDATE offers SET company_id = NULL WHERE id = $1", [offer]);
  assert.deepEqual(await listed(first.admin, "box=sent"), { ids: [], total: 0 });
  assert.equal((await ask(first.admin, "GET", `/me/offers/${offer}`)).status, 404);
  assert.equal((await ask(to, "GET", `/me/offers/${offer}`)).status, 200);
});

test("the migration takes the company from the posting, else from a membership as old as the offer", { skip }, async () => {
  const migration = await readFile(new URL("../../../db/migrations/0200_offer_company.sql", import.meta.url), "utf8");
  // One statement at a time, as the transaction of the tests takes them.
  const statements = migration.replaceAll(/^\s*--.*$/gm, "").split(";").filter((statement) => statement.trim() !== "");
  const [posted, joined] = [await company("Posted"), await company("Joined")];
  const [older, younger] = [await recruiter(joined.id), await recruiter(joined.id)];
  await db!.pg.query("UPDATE company_members SET created_at = now() - interval '1 day' WHERE user_id = $1", [older.id]);
  await db!.pg.query("UPDATE company_members SET created_at = now() + interval '1 day' WHERE user_id = $1", [younger.id]);
  const posting = await postingOf(posted.id);
  const to = await candidate();
  const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const insert = "INSERT INTO offers (id, sender_id, profile_user_id, message, posting_id) VALUES ($1, $2, $3, 'm', $4)";
  await db!.pg.query(insert, [ids[0], older.id, (await candidate()).id, posting]);
  await db!.pg.query(insert, [ids[1], older.id, to.id, null]);
  await db!.pg.query(insert, [ids[2], younger.id, to.id, null]);

  // Rolled back: the statements reach every offer of the database other test files share.
  const rolledBack = new Error("rolled back");
  let filled = new Map<string, Row[string]>();
  await assert.rejects(() => db!.pg.transaction!(async (query) => {
    for (const statement of statements) {await query(statement);}
    const read = await query("SELECT id, company_id FROM offers WHERE id = ANY($1::uuid[])", [ids]);
    filled = new Map(read.rows.map((row) => [String(row.id), row.company_id]));
    throw rolledBack;
  }), rolledBack);
  assert.deepEqual(ids.map((id) => filled.get(id)), [posted.id, joined.id, null]);
});
