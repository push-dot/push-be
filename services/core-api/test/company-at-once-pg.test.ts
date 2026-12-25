// Two requests at the same moment on one company, on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import type { Query } from "../src/db.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";
import { patient, whileHeld } from "../test-support/held.ts";
import { livePg } from "./parity/pg.ts";
import type { LivePg } from "./parity/pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
let other: LivePg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_); other = await livePg(URL_);} });
after(async () => { await db?.close(); await other?.close(); });

const domain = (): string => `${crypto.randomUUID().slice(0, 8)}.example`;

const member = async (admin: Person): Promise<string> => {
  const { id } = await db!.person("FREE");
  await db!.pg.query("INSERT INTO company_members (company_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'MEMBER')", [admin.companyId, id]);
  return id;
};

const call = (admin: Person, method: string, path: string, body?: unknown) =>
  db!.call(admin, method, "/companies/me" + path, body, { mailer: { send: async () => {} }, transaction: patient(db!.pg) });

const admins = async (admin: Person): Promise<number> =>
  (await db!.pg.query("SELECT 1 FROM company_members WHERE company_id = $1::uuid AND role = 'ADMIN'", [admin.companyId])).rows.length;

const members = (admin: Person) => (q: Query) => q("SELECT 1 FROM company_members WHERE company_id = $1::uuid FOR UPDATE", [admin.companyId]);

test("two admin transfers at once leave one admin", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const admin = await db.employer("둘", `admin@${domain()}`);
  const [first, second] = [await member(admin), await member(admin)];

  const answers = await whileHeld(other!, members(admin),
    [first, second].map((id) => () => call(admin, "PATCH", `/members/${id}`, { role: "ADMIN" })));

  assert.deepEqual(answers.map((answer) => answer.status), [204, 403]);
  assert.equal(await admins(admin), 1);
});

test("removing the member who is being made admin leaves the company an admin", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const admin = await db.employer("빈", `admin@${domain()}`);
  const next = await member(admin);

  const answers = await whileHeld(other!, members(admin),
    [() => call(admin, "PATCH", `/members/${next}`, { role: "ADMIN" }), () => call(admin, "DELETE", `/members/${next}`)]);

  assert.deepEqual(answers.map((answer) => answer.status), [204, 403]);
  assert.equal(await admins(admin), 1);
});

test("two invites at once take no more seats than the plan has", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const at = domain();
  const admin = await db.employer("석", `admin@${at}`);
  await db.pg.query("UPDATE companies SET plan = 'PRO' WHERE id = $1::uuid", [admin.companyId]);
  await member(admin);

  const answers = await whileHeld(other!, (q) => q("SELECT 1 FROM companies WHERE id = $1::uuid FOR UPDATE", [admin.companyId]),
    ["a", "b"].map((name) => () => call(admin, "POST", "/invites", { email: `${name}@${at}` })));

  assert.deepEqual(answers.map((answer) => answer.status).sort((a, b) => a - b), [201, 403]);
  assert.equal((await db.pg.query("SELECT 1 FROM company_invites WHERE company_id = $1::uuid", [admin.companyId])).rows.length, 1);
});
