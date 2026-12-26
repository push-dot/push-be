// What a person gets when another write holds the row longer than 3 seconds, on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { sha256Hex } from "../src/http.ts";
import type { Mail } from "../src/mail/mailer.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";
import { livePg } from "./parity/pg.ts";
import type { LivePg } from "./parity/pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
let other: LivePg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_); other = await livePg(URL_);} });
after(async () => { await db?.close(); await other?.close(); });

const sent: Array<Mail> = [];
const mailer = { send: async (mail: Mail) => { sent.push(mail); } };

const domain = (): string => `${crypto.randomUUID().slice(0, 8)}.example`;

const call = (user: Person, method: string, path: string, body?: unknown) => db!.call(user, method, path, body, { mailer });

/** The answer to `request` while a second connection holds the row the whole time. */
const whileLocked = async <T>(table: "users" | "companies", id: string, request: () => Promise<T>): Promise<T> => {
  let answer: T | undefined;
  await other!.transaction!(async (q) => {
    await q(`SELECT 1 FROM ${table} WHERE id = $1::uuid FOR UPDATE`, [id]);
    answer = await request();
  });
  return answer!;
};

const rows = async (sql: string, params: Array<unknown>) => (await db!.pg.query(sql, params)).rows;

const busy = (answer: Awaited<ReturnType<typeof call>>): void => {
  assert.equal(answer.status, 429, JSON.stringify(answer.error));
  assert.equal(answer.error?.code, "RATE_LIMITED");
  assert.equal(answer.error?.details.retryAfterSec, 1);
};

test("an apply that cannot get the lock says try again and writes nothing", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("FREE");
  await db.pg.query("UPDATE users SET email = contact_email WHERE id = $1::uuid", [user.id]);
  const posting = await db.posting("잠김");

  busy(await whileLocked("users", user.id, () => call(user, "POST", `/postings/${posting}/apply`, { companyConsent: { agreed: true, version: "1.0" } })));

  assert.deepEqual(await rows("SELECT id FROM applications WHERE user_id = $1::uuid UNION ALL SELECT id FROM jobs WHERE user_id = $1::uuid UNION ALL SELECT id FROM ai_jobs WHERE user_id = $1::uuid", [user.id]), []);
});

const company = async () => {
  const at = domain();
  const admin = await db!.employer("잠김", `admin@${at}`);
  await db!.pg.query("UPDATE companies SET plan = 'ULTRA' WHERE id = $1::uuid", [admin.companyId]);
  const member = await db!.person("FREE");
  await db!.pg.query("INSERT INTO company_members (company_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'MEMBER')", [admin.companyId, member.id]);
  const companyId = String(admin.companyId);
  const roles = () => rows("SELECT user_id, role FROM company_members WHERE company_id = $1::uuid ORDER BY user_id", [companyId]);
  const invites = () => rows("SELECT token_hash, expires_at FROM company_invites WHERE company_id = $1::uuid", [companyId]);
  return { at, admin, companyId, member: member.id, roles, invites };
};

test("an invite that cannot get the lock says try again, stores nothing and sends no mail", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const { at, admin, companyId, invites } = await company();
  sent.length = 0;

  busy(await whileLocked("companies", companyId, () => call(admin, "POST", "/companies/me/invites", { email: `new@${at}` })));

  assert.deepEqual(await invites(), []);
  assert.equal(sent.length, 0);
});

test("a resend that cannot get the lock says try again, keeps the old link and sends no mail", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const { admin, companyId, invites } = await company();
  const inviteId = crypto.randomUUID();
  await db.pg.query("INSERT INTO company_invites (id, company_id, email, token_hash, expires_at) VALUES ($1::uuid, $2::uuid, 'x@y.example', 'old', now() + interval '6 days')",
    [inviteId, companyId]);
  const before = await invites();
  sent.length = 0;

  busy(await whileLocked("companies", companyId, () => call(admin, "POST", `/companies/me/invites/${inviteId}/resend`)));

  assert.deepEqual(await invites(), before);
  assert.equal(sent.length, 0);
});

for (const [name, method] of [["a member removal", "DELETE"], ["an admin transfer", "PATCH"]] as const) {
  test(`${name} that cannot get the lock says try again and changes nobody`, async (t) => {
    if (!db) {return t.skip(SKIP);}
    const { admin, companyId, member, roles } = await company();
    const before = await roles();

    busy(await whileLocked("companies", companyId, () => call(admin, method, `/companies/me/members/${member}`, method === "PATCH" ? { role: "ADMIN" } : undefined)));

    assert.deepEqual(await roles(), before);
  });
}

/** Past the 60 seconds an invitation waits before it goes out again. */
const sentEarlier = (companyId: string) =>
  db!.pg.query("UPDATE company_invites SET expires_at = expires_at - interval '2 minutes' WHERE company_id = $1::uuid", [companyId]);

test("each invite mail goes out once, after the link it carries is stored", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const { at, admin, companyId } = await company();
  const email = `new@${at}`;
  const stored: Array<number> = [];
  const checking = {
    send: async (mail: Mail) => {
      const token = /\/invites\/(\S+)/.exec(mail.text)?.[1] ?? "";
      stored.push((await rows("SELECT 1 FROM company_invites WHERE company_id = $1::uuid AND token_hash = $2", [companyId, await sha256Hex(token)])).length);
    },
  };
  const post = (path: string, body?: unknown) => db!.call(admin, "POST", "/companies/me/invites" + path, body, { mailer: checking });

  assert.equal((await post("", { email })).status, 201);
  const [{ id }] = await rows("SELECT id FROM company_invites WHERE company_id = $1::uuid", [companyId]);
  await sentEarlier(companyId);
  assert.equal((await post("", { email })).status, 201, "the same address again");
  await sentEarlier(companyId);
  assert.equal((await post(`/${String(id)}/resend`)).status, 200);

  assert.deepEqual(stored, [1, 1, 1]);
});

test("a repeated invite whose mail fails keeps the link sent before", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const { at, admin, companyId, invites } = await company();
  const invite = (send: () => Promise<void>) => db!.call(admin, "POST", "/companies/me/invites", { email: `new@${at}` }, { mailer: { send } });
  assert.equal((await invite(async () => {})).status, 201);
  await sentEarlier(companyId);
  const before = await invites();

  assert.equal((await invite(async () => { throw new Error("down"); })).status, 502);

  assert.deepEqual(await invites(), before);
});
