// While a company is being deleted its postings are closed and its unanswered offers are gone, and the way back
// restores both without a write. Real Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import type { Query, Row } from "../src/db.ts";
import type { Deps } from "../src/handler.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const sql = async (text: string, params: Array<unknown> = []): Promise<Array<Row>> => (await db!.pg.query(text, params)).rows;
const ask = (user: Person, method: string, path: string, body?: unknown, deps: Partial<Deps> = {}) => db!.call(user, method, path, body, deps);

const mark = async (companyId: string, q: Query = db!.pg.query): Promise<void> => {
  await q("UPDATE companies SET deletion_requested_at = now() WHERE id = $1", [companyId]);
};
const clear = async (companyId: string): Promise<void> => {
  await db!.pg.query("UPDATE companies SET deletion_requested_at = NULL WHERE id = $1", [companyId]);
};

const posting = async (companyId: string, tag: string, sample = false): Promise<string> => {
  const id = crypto.randomUUID();
  await sql(
    `INSERT INTO job_postings (id, company_id, company, title, job_category, career_min, location, employment_type, description, status, skills, deadline, is_sample)
     VALUES ($1::uuid, $2::uuid, $3, $3, 'dev', 0, $3, 'full_time', 'd', 'OPEN', jsonb_build_array($3::text), (now() AT TIME ZONE 'Asia/Seoul')::date + 2, $4)`,
    [id, companyId, tag, sample]);
  return id;
};

const recruiter = async (companyId: string): Promise<Person> => {
  const user = await db!.employer(`own-${crypto.randomUUID()}`, `r@${crypto.randomUUID()}.example`);
  await sql("DELETE FROM company_members WHERE user_id = $1", [user.id]);
  await sql("INSERT INTO company_members (company_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'MEMBER')", [companyId, user.id]);
  return { ...user, companyId };
};

const candidate = async (): Promise<Person> => {
  const user = await db!.person("FREE");
  await sql("INSERT INTO profiles (user_id, headline, open_to_offers) VALUES ($1, 'Backend', true)", [user.id]);
  return user;
};

type World = {
  companyId: string; admin: Person; me: Person; one: string; two: string; other: string; sample: string;
  application: string; sent: string; accepted: string;
};

const world = async (): Promise<World> => {
  const tag = crypto.randomUUID().slice(0, 8);
  const admin = await db!.employer(`leaving-${tag}`, `boss@${tag}.example`);
  const companyId = String(admin.companyId);
  const otherAdmin = await db!.employer(`staying-${tag}`, `boss@${tag}.other.example`);
  const sampleCompany = crypto.randomUUID();
  await sql("INSERT INTO companies (id, name) VALUES ($1::uuid, $2)", [sampleCompany, `sample-${tag}`]);
  const one = await posting(companyId, `gone1-${tag}`);
  const two = await posting(companyId, `gone2-${tag}`);
  const other = await posting(String(otherAdmin.companyId), `stays-${tag}`);
  const sample = await posting(sampleCompany, `sample-${tag}`, true);
  const me = await candidate();
  for (const id of [one, two, other, sample]) {
    assert.equal((await ask(me, "GET", `/postings/${id}`)).status, 200);
  }
  for (const id of [two, other]) {assert.equal((await ask(me, "POST", `/postings/${id}/bookmark`)).status, 204);}
  const applied = await ask(me, "POST", `/postings/${one}/apply`, {});
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
  const offer = async (sender: Person, postingId: string): Promise<string> => {
    const res = await ask(sender, "POST", `/profiles/${me.id}/offer`, { message: "join us", postingId });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return String(res.data.id);
  };
  const sent = await offer(admin, two);
  const accepted = await offer(await recruiter(companyId), one);
  assert.equal((await ask(me, "POST", `/me/offers/${accepted}/accept`, {})).status, 200);
  return { companyId, admin, me, one, two, other, sample, application: String(applied.data.id), sent, accepted };
};

const read = async (w: World, path: string): Promise<string> => {
  const res = await ask(w.me, "GET", path);
  assert.equal(res.status, 200, `${path} ${JSON.stringify(res.body)}`);
  return JSON.stringify(res.body);
};

/** Every list a posting shows in, and whether this one is in it. */
const shownIn = async (w: World, id: string): Promise<Record<string, boolean>> => {
  const tag = String((await sql("SELECT title FROM job_postings WHERE id = $1", [id]))[0].title);
  return {
    list: (await read(w, "/postings?limit=50")).includes(id),
    search: (await read(w, `/postings?q=${tag}`)).includes(id),
    facets: (await read(w, "/postings/facets")).includes(tag),
    locations: (await read(w, "/postings/locations")).includes(tag),
    skills: (await read(w, `/skills?q=${tag}`)).includes(tag),
    bookmarks: (await read(w, "/me/bookmarks")).includes(id),
    views: (await read(w, "/me/posting-views")).includes(id),
    detail: (await ask(w.me, "GET", `/postings/${id}`)).status === 200,
  };
};

const all = (value: boolean, keys: ReadonlyArray<string>): Record<string, boolean> => Object.fromEntries(keys.map((key) => [key, value]));
const LISTS = ["list", "search", "facets", "locations", "skills", "views", "detail"];

const offersSeen = async (w: World) => {
  const list = await read(w, "/me/offers?box=received");
  const notices = await read(w, "/me/notifications");
  return {
    sent: list.includes(w.sent), accepted: list.includes(w.accepted),
    total: Number(/"total":(\d+)/.exec(list)?.[1]),
    sentNotice: notices.includes(w.sent),
    unread: Number(/"count":(\d+)/.exec(await read(w, "/me/notifications/unread"))?.[1]),
  };
};

const written = async (w: World) => ({
  postings: await sql("SELECT to_jsonb(p) AS row FROM job_postings p WHERE id = ANY($1::uuid[]) ORDER BY id", [[w.one, w.two, w.other, w.sample]]),
  offers: await sql("SELECT to_jsonb(o) AS row FROM offers o WHERE profile_user_id = $1 ORDER BY id", [w.me.id]),
  counts: await sql("SELECT (SELECT count(*) FROM notifications) AS notices, (SELECT count(*) FROM notification_dedupes) AS claims, (SELECT count(*) FROM outbox) AS queued"),
});

test("the mark closes the company's postings and hides its unanswered offer, and the way back restores all without a write", skip, async () => {
  const w = await world();
  const before_ = await offersSeen(w);
  assert.deepEqual({ sent: before_.sent, accepted: before_.accepted, sentNotice: before_.sentNotice }, { sent: true, accepted: true, sentNotice: true });
  assert.deepEqual(await shownIn(w, w.two), all(true, [...LISTS, "bookmarks"]));
  assert.match(await read(w, "/materials?kind=posting"), /"closed":false/);
  const rows = await written(w);

  await mark(w.companyId);

  assert.deepEqual(await shownIn(w, w.two), all(false, [...LISTS, "bookmarks"]));
  assert.deepEqual(await shownIn(w, w.one), all(false, [...LISTS, "bookmarks"]));
  for (const id of [w.other, w.sample]) {
    const seen = await shownIn(w, id);
    assert.deepEqual(LISTS.filter((key) => !seen[key]), []);
  }
  assert.equal((await ask(w.me, "POST", `/postings/${w.two}/apply`, {})).status, 404);
  assert.equal((await ask(w.me, "POST", `/postings/${w.two}/bookmark`)).status, 404);
  assert.match(await read(w, "/applications"), new RegExp(w.application));
  await read(w, `/applications/${w.application}`);
  await read(w, `/applications/${w.application}/sent`);
  const material = await read(w, "/materials?kind=posting");
  assert.equal(material.match(/"closed":true/g)?.length, 1, material);
  assert.deepEqual(await offersSeen(w), {
    sent: false, accepted: true, total: before_.total - 1, sentNotice: false, unread: before_.unread - 1,
  });
  for (const [method, path] of [["GET", ""], ["POST", "/accept"], ["POST", "/decline"]] as const) {
    assert.equal((await ask(w.me, method, `/me/offers/${w.sent}${path}`, method === "POST" ? {} : undefined)).status, 404, path);
  }
  assert.equal((await ask(w.me, "GET", `/me/offers/${w.accepted}`)).status, 200);

  await clear(w.companyId);

  assert.deepEqual(await written(w), rows);
  assert.deepEqual(await offersSeen(w), before_);
  assert.deepEqual(await shownIn(w, w.two), all(true, [...LISTS, "bookmarks"]));
});

/** `action` runs once, just before the first statement that holds `marker`, on whichever connection sends it. */
const before_statement = (user: Person, marker: string, action: () => Promise<void>): Partial<Deps> => {
  let done = false;
  const hooked = (q: Query): Query => async (text, params) => {
    if (!done && text.includes(marker)) {
      done = true;
      await action();
    }
    return q(text, params);
  };
  return { query: hooked(db!.queryAs(user)), transaction: (work) => db!.pg.transaction!((q) => work(hooked(q))) };
};

/** As above, after the statement: its transaction is still open. */
const after_statement = (user: Person, marker: string, action: () => Promise<void>): Partial<Deps> => {
  const hooked = (q: Query): Query => async (text, params) => {
    const result = await q(text, params);
    if (text.includes(marker)) {await action();}
    return result;
  };
  return { query: hooked(db!.queryAs(user)), transaction: (work) => db!.pg.transaction!((q) => work(hooked(q))) };
};

const applications = async (user: Person): Promise<number> =>
  Number((await sql("SELECT count(*)::int AS n FROM applications WHERE user_id = $1", [user.id]))[0].n);

test("applying while the mark is set: stored and visible, or refused with nothing stored", skip, async () => {
  const w = await world();
  const late = await candidate();
  const refused = await ask(late, "POST", `/postings/${w.two}/apply`, {}, before_statement(late, "WITH job AS", () => mark(w.companyId)));
  assert.equal(refused.status, 404, JSON.stringify(refused.body));
  assert.equal(await applications(late), 0);
  await clear(w.companyId);

  const first = await candidate();
  const stored = await ask(first, "POST", `/postings/${w.two}/apply`, {}, after_statement(first, "WITH job AS", () => mark(w.companyId)));
  assert.equal(stored.status, 201, JSON.stringify(stored.body));
  assert.equal((await ask(first, "GET", `/applications/${String(stored.data.id)}`)).status, 200);
  await clear(w.companyId);

  const during = await candidate();
  await db!.pg.transaction!(async (q) => {
    await mark(w.companyId, q);
    const res = await ask(during, "POST", `/postings/${w.two}/apply`, {});
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return { rows: [], rowCount: 0 };
  });
  assert.equal(await applications(during), 1);
});

const offerStatus = async (id: string): Promise<string> => String((await sql("SELECT status FROM offers WHERE id = $1", [id]))[0].status);

test("accepting while the mark is set: accepted, or the answer of an offer that does not exist", skip, async () => {
  const late = await world();
  const refused = await ask(late.me, "POST", `/me/offers/${late.sent}/accept`, {},
    before_statement(late.me, "UPDATE offers SET status = $2", () => mark(late.companyId)));
  assert.equal(refused.status, 404, JSON.stringify(refused.body));
  assert.equal(await offerStatus(late.sent), "SENT");

  const first = await world();
  const stored = await ask(first.me, "POST", `/me/offers/${first.sent}/accept`, {},
    after_statement(first.me, "UPDATE offers SET status = $2", () => mark(first.companyId)));
  assert.equal(stored.status, 200, JSON.stringify(stored.body));
  assert.equal(await offerStatus(first.sent), "ACCEPTED");

  const during = await world();
  await db!.pg.transaction!(async (q) => {
    await mark(during.companyId, q);
    assert.equal((await ask(during.me, "POST", `/me/offers/${during.sent}/accept`, {})).status, 200);
    return { rows: [], rowCount: 0 };
  });
  assert.equal(await offerStatus(during.sent), "ACCEPTED");
});

test("a new offer of a marked company is refused, with nothing stored and no notice", skip, async () => {
  const w = await world();
  const someone = await candidate();
  await mark(w.companyId);
  const res = await ask(w.admin, "POST", `/profiles/${someone.id}/offer`, { message: "join us" });
  assert.equal(res.status, 401, JSON.stringify(res.body));
  const left = await sql(
    "SELECT (SELECT count(*)::int FROM offers WHERE profile_user_id = $1) AS offers, (SELECT count(*)::int FROM notifications WHERE user_id = $1) AS notices",
    [someone.id]);
  assert.deepEqual(left, [{ offers: 0, notices: 0 }]);
});
