// push-bot entry on a migrated Postgres (BILLING_PG_URL): open seats, the waitlist, one-time invites and the review login.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { OPEN_SEATS } from "../src/bot-access.ts";
import { handle } from "../src/handler.ts";
import type { JsonObject } from "../src/json.ts";
import type { CoreEnv } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = URL_ ? false : "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
let seatsBefore = 0;
before(async () => {
  if (!URL_) {return;}
  db = await botsPg(URL_);
  seatsBefore = Number((await db.pg.query("SELECT taken FROM bot_open_seats WHERE id = 1")).rows[0]?.taken ?? 0);
});
after(async () => {
  await db?.pg.query("UPDATE bot_open_seats SET taken = $1 WHERE id = 1", [seatsBefore]);
  await db?.close();
});

// Rewinding the counter frees the seat numbers above it, which earlier tests' rows still hold.
const seatsTaken = async (taken: number): Promise<void> => {
  await db!.pg.query("DELETE FROM bot_access WHERE seat > $1", [taken]);
  await db!.pg.query("UPDATE bot_open_seats SET taken = $1 WHERE id = 1", [taken]);
};
const taken = async (): Promise<number> => Number((await db!.pg.query("SELECT taken FROM bot_open_seats WHERE id = 1")).rows[0]?.taken);
const phoneOf = async (user: Person): Promise<string> => String((await db!.pg.query("SELECT phone FROM users WHERE id = $1", [user.id])).rows[0]?.phone);

const join = (user: Person, env: Partial<CoreEnv> = {}) => db!.call(user, "POST", "/me/bot-access", undefined, {}, { env });
const access = (user: Person) => db!.call(user, "GET", "/me/bot-access");
const invite = (user: Person) => db!.call(user, "POST", "/me/bot-access/invites");
const redeem = (user: Person, code: string) => db!.call(user, "POST", "/me/bot-access/redeem", { code });

const isJsonObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const inviteLinks = async (user: Person): Promise<Array<JsonObject>> =>
  Object.values((await db!.call(user, "GET", "/me/bot-access/invites")).data).filter(isJsonObject);

const admitted = async (): Promise<Person> => {
  await seatsTaken(0);
  const user = await db!.person("FREE");
  assert.equal((await join(user)).data.status, "ADMITTED");
  return user;
};
const waitlisted = async (): Promise<Person> => {
  await seatsTaken(OPEN_SEATS);
  const user = await db!.person("FREE");
  assert.equal((await join(user)).data.status, "WAITLISTED");
  return user;
};

test("the last two open seats go to the next two phones, the third waits", { skip: SKIP }, async () => {
  await seatsTaken(OPEN_SEATS - 2);
  const [a, b, c] = [await db!.person("FREE"), await db!.person("FREE"), await db!.person("FREE")];
  const first = await join(a);
  assert.equal(first.status, 200);
  assert.deepEqual({ ...first.data, joinedAt: null, admittedAt: null }, {
    status: "ADMITTED", source: "OPEN", invitesLeft: 2, phoneVerified: true, joinedAt: null, admittedAt: null,
  });
  assert.equal((await join(b)).data.status, "ADMITTED");
  const third = await join(c);
  assert.equal(third.data.status, "WAITLISTED");
  assert.equal(third.data.invitesLeft, 0);
  assert.equal(await taken(), OPEN_SEATS);
  const seats = await db!.pg.query("SELECT seat FROM bot_access WHERE user_id = ANY($1::uuid[]) ORDER BY seat", [[a.id, b.id, c.id]]);
  assert.deepEqual(seats.rows.map((row) => row.seat), [OPEN_SEATS - 1, OPEN_SEATS, null]);
  assert.equal((await join(c)).data.status, "WAITLISTED", "joining again while full still waits");
});

test("thirty concurrent joins for ten seats admit exactly ten", { skip: SKIP }, async () => {
  await seatsTaken(OPEN_SEATS - 10);
  const people = await Promise.all(Array.from({ length: 30 }, () => db!.person("FREE")));
  const answers = await Promise.all(people.map((user) => join(user)));
  const statuses = answers.map((answer) => answer.data.status);
  assert.equal(statuses.filter((status) => status === "ADMITTED").length, 10);
  assert.equal(statuses.filter((status) => status === "WAITLISTED").length, 20);
  assert.equal(await taken(), OPEN_SEATS);
});

test("one account tapping join five times at once takes one seat", { skip: SKIP }, async () => {
  await seatsTaken(OPEN_SEATS - 5);
  const user = await db!.person("FREE");
  const answers = await Promise.all(Array.from({ length: 5 }, () => join(user)));
  assert.ok(answers.every((answer) => answer.data.status === "ADMITTED"));
  assert.equal(await taken(), OPEN_SEATS - 4);
});

test("no verified phone, no waitlist and no invite", { skip: SKIP }, async () => {
  const user = await db!.person("FREE");
  await db!.pg.query("UPDATE users SET phone = NULL WHERE id = $1", [user.id]);
  const state = await access(user);
  assert.equal(state.data.status, "NONE");
  assert.equal(state.data.phoneVerified, false);
  const joined = await join(user);
  assert.equal(joined.status, 403);
  assert.equal(joined.error?.code, "PHONE_REQUIRED");
  assert.equal((await redeem(user, "ABCDEFGH")).error?.code, "PHONE_REQUIRED");
  assert.equal((await db!.pg.query("SELECT 1 FROM bot_access WHERE user_id = $1", [user.id])).rowCount, 0);
});

test("a country outside Korea redeems an unknown code without a phone", { skip: SKIP }, async () => {
  const user = await db!.person("FREE");
  await db!.pg.query("UPDATE users SET phone = NULL, country = 'US' WHERE id = $1", [user.id]);
  const answer = await redeem(user, "ZZZZZZZZ");
  assert.equal(answer.status, 404);
  assert.equal(answer.error?.code, "NOT_FOUND");
  assert.notEqual(answer.error?.code, "PHONE_REQUIRED");
});

test("a staff phone enters with every open seat taken", { skip: SKIP }, async () => {
  await seatsTaken(OPEN_SEATS);
  const user = await db!.person("FREE");
  const phone = await phoneOf(user);
  const answer = await join(user, { BOT_STAFF_PHONES: `+821000000000, ${phone}` });
  assert.equal(answer.data.status, "ADMITTED");
  assert.equal(answer.data.source, "STAFF");
  assert.equal(answer.data.invitesLeft, 2);
  assert.equal(await taken(), OPEN_SEATS);
});

test("a PRO or ULTRA account enters with every open seat taken and takes none", { skip: SKIP }, async () => {
  await seatsTaken(OPEN_SEATS);
  for (const plan of ["PRO", "ULTRA"]) {
    const user = await db!.person(plan);
    const answer = await join(user);
    assert.equal(answer.data.status, "ADMITTED", plan);
    assert.equal(answer.data.source, "PAID", plan);
    assert.equal(answer.data.invitesLeft, 2, plan);
    assert.equal((await db!.pg.query("SELECT seat FROM bot_access WHERE user_id = $1", [user.id])).rows[0]?.seat, null);
  }
  assert.equal(await taken(), OPEN_SEATS);
});

test("a free account still waits when the seats are gone", { skip: SKIP }, async () => {
  await waitlisted();
});

test("a paid account without a verified phone is still refused", { skip: SKIP }, async () => {
  const user = await db!.person("PRO");
  await db!.pg.query("UPDATE users SET phone = NULL WHERE id = $1", [user.id]);
  assert.equal((await join(user)).error?.code, "PHONE_REQUIRED");
});

test("a waitlisted account that later pays is admitted as PAID", { skip: SKIP }, async () => {
  const user = await waitlisted();
  const answer = await join({ ...user, plan: "PRO" });
  assert.equal(answer.data.status, "ADMITTED");
  assert.equal(answer.data.source, "PAID");
});

test("an expired plan (back to FREE) waits, and a paid admission survives the plan ending", { skip: SKIP }, async () => {
  await seatsTaken(OPEN_SEATS);
  const lapsed = await db!.person("FREE");
  assert.equal((await join(lapsed)).data.status, "WAITLISTED");
  const user = await db!.person("PRO");
  assert.equal((await join(user)).data.source, "PAID");
  const after = { ...user, plan: "FREE" };
  assert.equal((await access(after)).data.status, "ADMITTED");
  assert.equal((await join(after)).data.source, "PAID");
});

test("BOT_ACCESS_OPEN=true admits a free account without a seat; any other value does not", { skip: SKIP }, async () => {
  await seatsTaken(OPEN_SEATS);
  const user = await db!.person("FREE");
  assert.equal((await join(user, { BOT_ACCESS_OPEN: "false" })).data.status, "WAITLISTED");
  const answer = await join(user, { BOT_ACCESS_OPEN: "true" });
  assert.equal(answer.data.status, "ADMITTED");
  assert.equal(answer.data.source, "PUBLIC");
  assert.equal(await taken(), OPEN_SEATS);
  const noPhone = await db!.person("FREE");
  await db!.pg.query("UPDATE users SET phone = NULL WHERE id = $1", [noPhone.id]);
  assert.equal((await join(noPhone, { BOT_ACCESS_OPEN: "true" })).error?.code, "PHONE_REQUIRED");
});

test("a paid or flagged account redeeming is admitted without spending the invite", { skip: SKIP }, async () => {
  const inviter = await admitted();
  const code = String((await invite(inviter)).data.code);
  await seatsTaken(OPEN_SEATS);
  const payer = await db!.person("PRO");
  const paid = await db!.call(payer, "POST", "/me/bot-access/redeem", { code });
  assert.equal(paid.data.source, "PAID");
  assert.equal(paid.data.invitesLeft, 2);
  const guest = await db!.person("FREE");
  const open = await db!.call(guest, "POST", "/me/bot-access/redeem", { code }, {}, { env: { BOT_ACCESS_OPEN: "true" } });
  assert.equal(open.data.source, "PUBLIC");
  assert.equal((await db!.pg.query("SELECT count(*)::int AS n FROM bot_invite_uses WHERE code = $1", [code])).rows[0]?.n, 0);
  assert.equal(await taken(), OPEN_SEATS);
  const free = await db!.person("FREE");
  assert.equal((await redeem(free, code)).data.source, "INVITE", "a free account still spends the invite");
});

test("reading the state admits a waitlisted account that now pays or finds the switch on, never a stranger", { skip: SKIP }, async () => {
  const user = await waitlisted();
  assert.equal((await access(user)).data.status, "WAITLISTED");
  const paid = await access({ ...user, plan: "ULTRA" });
  assert.deepEqual([paid.data.status, paid.data.source], ["ADMITTED", "PAID"]);
  const other = await waitlisted();
  const open = await db!.call(other, "GET", "/me/bot-access", undefined, {}, { env: { BOT_ACCESS_OPEN: "true" } });
  assert.deepEqual([open.data.status, open.data.source], ["ADMITTED", "PUBLIC"]);
  const stranger = await db!.person("PRO");
  assert.equal((await access(stranger)).data.status, "NONE");
  assert.equal((await db!.pg.query("SELECT 1 FROM bot_access WHERE user_id = $1", [stranger.id])).rowCount, 0);
});

test("an admitted account gets one reusable invite with two uses", { skip: SKIP }, async () => {
  const user = await admitted();
  const made = await invite(user);
  assert.equal(made.status, 201);
  assert.match(String(made.data.code), /^[0-9A-Z]{8}$/);
  assert.equal(made.data.url, `pushbot://invite/${String(made.data.code)}`);
  const web = { env: { BOT_INVITE_WEB_ORIGIN: "https://web.example/" } };
  const link = `https://web.example/invite/${String(made.data.code)}`;
  assert.equal((await db!.call(user, "POST", "/me/bot-access/invites", undefined, {}, web)).data.url, link);
  assert.ok(JSON.stringify((await db!.call(user, "GET", "/me/bot-access/invites", undefined, {}, web)).data).includes(`"${link}"`));
  assert.equal(made.data.usedAt, null);
  assert.equal(made.data.remaining, 2);
  assert.equal(made.data.total, 2);
  const again = await invite(user);
  assert.equal(again.status, 200);
  assert.equal(again.data.code, made.data.code);
  assert.equal((await db!.pg.query("SELECT count(*)::int AS n FROM bot_invites WHERE inviter_id = $1", [user.id])).rows[0]?.n, 1);
  const list = await db!.call(user, "GET", "/me/bot-access/invites");
  assert.equal(Object.values(list.data).length, 1);
  assert.equal((await access(user)).data.invitesLeft, 2);
});

test("reading my invites makes the one link, and a waitlisted account gets none", { skip: SKIP }, async () => {
  const user = await admitted();
  assert.equal((await db!.pg.query("SELECT count(*)::int AS n FROM bot_invites WHERE inviter_id = $1", [user.id])).rows[0]?.n, 0);
  const [link] = await inviteLinks(user);
  assert.deepEqual([link?.remaining, link?.total], [2, 2]);
  const [again] = await inviteLinks(user);
  assert.equal(again?.code, link?.code);
  const waiting = await waitlisted();
  assert.deepEqual((await db!.call(waiting, "GET", "/me/bot-access/invites")).data, []);
});

test("five concurrent invite requests make one link", { skip: SKIP }, async () => {
  const user = await admitted();
  const answers = await Promise.all(Array.from({ length: 5 }, () => invite(user)));
  assert.ok(answers.every((answer) => answer.status === 200 || answer.status === 201));
  assert.equal(new Set(answers.map((answer) => answer.data.code)).size, 1);
  assert.equal((await db!.pg.query("SELECT count(*)::int AS n FROM bot_invites WHERE inviter_id = $1", [user.id])).rows[0]?.n, 1);
});

test("a waitlisted account cannot invite", { skip: SKIP }, async () => {
  const user = await waitlisted();
  const answer = await invite(user);
  assert.equal(answer.status, 403);
  assert.equal(answer.error?.code, "BOT_ACCESS_REQUIRED");
});

test("one invite admits two waitlisted accounts, then INVITE_EXHAUSTED", { skip: SKIP }, async () => {
  const host = await admitted();
  const code = String((await invite(host)).data.code);
  const first = await waitlisted();
  const entered = await redeem(first, code.toLowerCase());
  assert.equal(entered.status, 200);
  assert.equal(entered.data.status, "ADMITTED");
  assert.equal(entered.data.source, "INVITE");
  assert.equal(entered.data.invitesLeft, 2);
  assert.equal((await invite(first)).status, 201, "an invited account gets its own link");

  const [afterFirst] = await inviteLinks(host);
  assert.deepEqual([afterFirst?.remaining, afterFirst?.total], [1, 2]);
  assert.notEqual(afterFirst?.usedAt, null);

  const second = await waitlisted();
  assert.equal((await redeem(second, code)).data.status, "ADMITTED");
  const [afterSecond] = await inviteLinks(host);
  assert.deepEqual([afterSecond?.remaining, afterSecond?.total], [0, 2]);

  const late = await waitlisted();
  const reused = await redeem(late, code);
  assert.equal(reused.status, 409);
  assert.equal(reused.error?.code, "INVITE_EXHAUSTED");
  assert.equal((await access(late)).data.status, "WAITLISTED");
  assert.equal((await db!.pg.query("SELECT count(*)::int AS n FROM bot_invite_uses WHERE code = $1", [code])).rows[0]?.n, 2);
});

test("an invite link works for a phone that never joined, and unknown codes are 404", { skip: SKIP }, async () => {
  const host = await admitted();
  const code = String((await invite(host)).data.code);
  await seatsTaken(OPEN_SEATS);
  const guest = await db!.person("FREE");
  assert.equal((await redeem(guest, "ZZZZZZZZ")).status, 404);
  assert.equal((await access(guest)).data.status, "WAITLISTED", "a failed code still leaves the phone on the waitlist");
  assert.equal((await redeem(guest, code)).data.status, "ADMITTED");
  const bad = await redeem(guest, "not a code");
  assert.equal(bad.status, 400);
});

test("an admitted account redeeming spends nothing", { skip: SKIP }, async () => {
  const host = await admitted();
  const code = String((await invite(host)).data.code);
  const member = await admitted();
  assert.equal((await redeem(member, code)).data.source, "OPEN");
  assert.equal((await db!.pg.query("SELECT count(*)::int AS n FROM bot_invite_uses WHERE code = $1", [code])).rows[0]?.n, 0);
});

test("five waitlisted accounts racing for a two-use invite admit two", { skip: SKIP }, async () => {
  const host = await admitted();
  const code = String((await invite(host)).data.code);
  const guests = await Promise.all(Array.from({ length: 5 }, () => db!.person("FREE")));
  await seatsTaken(OPEN_SEATS);
  await Promise.all(guests.map((guest) => join(guest)));
  const answers = await Promise.all(guests.map((guest) => redeem(guest, code)));
  assert.equal(answers.filter((answer) => answer.data.status === "ADMITTED").length, 2);
  assert.equal(answers.filter((answer) => answer.error?.code === "INVITE_EXHAUSTED").length, 3);
});

test("an account gets five redeem tries an hour", { skip: SKIP }, async () => {
  const host = await admitted();
  const code = String((await invite(host)).data.code);
  const guest = await waitlisted();
  const tryCode = (value: string) => db!.call(guest, "POST", "/me/bot-access/redeem", { code: value }, {}, { realLimits: true });
  for (let i = 0; i < 5; i += 1) {assert.equal((await tryCode("ZZZZZZZZ")).status, 404);}
  const blocked = await tryCode(code);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.error?.code, "RATE_LIMITED");
  assert.equal((await access(guest)).data.status, "WAITLISTED");
});

test("employer accounts are refused", { skip: SKIP }, async () => {
  const boss = await db!.employer("봇회사", `boss-${crypto.randomUUID()}@push.app`);
  const answer = await db!.call(boss, "GET", "/me/bot-access");
  assert.equal(answer.status, 403);
  assert.equal(answer.error?.code, "FORBIDDEN");
});

const REVIEW_PHONE = `+8210${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;
const REVIEW: CoreEnv = { APP_ENV: "production", BOT_REVIEW_PHONE: REVIEW_PHONE, BOT_REVIEW_CODE: "246810" };

// The send and try limits per address stay in the database, so each run takes its own.
const PHONE_IP = `10.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 256)}.7`;

// One instant for every request: the review phone's tries are counted per clock hour.
const PHONE_NOW = new Date();

const phoneCall = async (path: string, body: unknown, env: CoreEnv, sent: Array<string> = []) => {
  resetLimits();
  const res = await handle(new Request(`https://core.example/api/v1/auth/phone/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": PHONE_IP },
    body: JSON.stringify(body),
  }), env, { query: db!.pg.query, transaction: db!.pg.transaction, now: () => PHONE_NOW, sms: { send: async (_phone, code) => { sent.push(code); } } });
  const json: { data?: { created?: boolean; user?: { id?: string } }; error?: { code?: string } } = await res.json();
  return { status: res.status, json };
};

test("the review phone logs in with the fixed code in production only, and no other phone does", { skip: SKIP }, async () => {
  const other = `+8210${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;
  try {
    const sent: Array<string> = [];
    assert.equal((await phoneCall("send", { phone: REVIEW_PHONE }, REVIEW, sent)).status, 202);
    assert.deepEqual(sent, [], "no SMS goes to the review phone");

    const elsewhere = await phoneCall("verify", { phone: other, code: "246810" }, REVIEW);
    assert.equal(elsewhere.status, 400);
    assert.equal(elsewhere.json.error?.code, "PHONE_CODE_INVALID");
    assert.equal((await phoneCall("verify", { phone: REVIEW_PHONE, code: "135790" }, REVIEW)).json.error?.code, "PHONE_CODE_INVALID");
    const staging = await phoneCall("verify", { phone: REVIEW_PHONE, code: "246810" }, { ...REVIEW, APP_ENV: "development" });
    assert.equal(staging.json.error?.code, "PHONE_CODE_INVALID");

    const login = await phoneCall("verify", { phone: REVIEW_PHONE, code: "246810" }, REVIEW);
    assert.equal(login.status, 200);
    assert.equal(login.json.data?.created, true);
    const again = await phoneCall("verify", { phone: REVIEW_PHONE, code: "246810" }, REVIEW);
    assert.equal(again.json.data?.created, false);

    await seatsTaken(OPEN_SEATS);
    const reviewer = { id: String(login.json.data?.user?.id), plan: "FREE" };
    const entered = await db!.call(reviewer, "POST", "/me/bot-access", undefined, {}, { env: REVIEW });
    assert.equal(entered.data.status, "ADMITTED");
    assert.equal(entered.data.source, "STAFF");
  } finally {
    await db!.pg.query("DELETE FROM users WHERE phone = ANY($1::text[])", [[REVIEW_PHONE, other]]);
    await db!.pg.query("DELETE FROM user_identities WHERE provider = 'phone' AND provider_subject = ANY($1::text[])", [[REVIEW_PHONE, other]]);
  }
});

test("the review phone gets the same five tries as a texted code, the right code included", { skip: SKIP }, async () => {
  const phone = `+8210${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;
  const env: CoreEnv = { ...REVIEW, BOT_REVIEW_PHONE: phone };
  try {
    for (let i = 0; i < 5; i += 1) {
      assert.equal((await phoneCall("verify", { phone, code: String(100_000 + i) }, env)).json.error?.code, "PHONE_CODE_INVALID");
    }
    const blocked = await phoneCall("verify", { phone, code: "246810" }, env);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.json.error?.code, "RATE_LIMITED");
    assert.equal((await db!.pg.query("SELECT 1 FROM users WHERE phone = $1", [phone])).rowCount, 0);
  } finally {
    await db!.pg.query("DELETE FROM users WHERE phone = $1", [phone]);
  }
});
