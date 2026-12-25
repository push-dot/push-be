// Two requests at the same moment on applications and documents, on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { hashJson } from "../src/http.ts";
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

const rows = async (sql: string, params: Array<unknown>) => (await db!.pg.query(sql, params)).rows;

test("two applies at once for one posting make one application", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("FREE");
  await db.pg.query("UPDATE users SET email = contact_email WHERE id = $1::uuid", [user.id]);
  const posting = await db.posting("두 번");
  const apply = () => db!.call(user, "POST", `/postings/${posting}/apply`, { companyConsent: { agreed: true, version: "1.0" } }, { transaction: patient(db!.pg) });

  const answers = await whileHeld(other!, (q) => q("SELECT 1 FROM job_postings WHERE id = $1::uuid FOR UPDATE", [posting]), [apply, apply]);

  assert.deepEqual(answers.map((answer) => answer.status), [201, 201]);
  assert.equal(answers[0].data.id, answers[1].data.id);
  assert.equal((await rows("SELECT id FROM applications WHERE user_id = $1::uuid", [user.id])).length, 1);
});

const application = async (user: Person): Promise<string> => {
  const [job, id] = [crypto.randomUUID(), crypto.randomUUID()];
  await db!.pg.query("INSERT INTO jobs (id, user_id, company, title, source_kind, source_text) VALUES ($1::uuid, $2::uuid, 'c', 't', 'TEXT', '')", [job, user.id]);
  await db!.pg.query("INSERT INTO applications (id, user_id, job_id, company, title, stage) VALUES ($1::uuid, $2::uuid, $3::uuid, 'c', 't', 'PREPARING')", [id, user.id, job]);
  return id;
};

const approved = async (user: Person, kind: string, target: string, hash: string, applicationId: string | null = null): Promise<string> => {
  const id = crypto.randomUUID();
  await db!.pg.query(
    "INSERT INTO approvals (id, user_id, kind, target_id, application_id, payload_hash, status) VALUES ($1::uuid, $2::uuid, $3, $4::uuid, $5::uuid, $6, 'APPROVED')",
    [id, user.id, kind, target, applicationId, hash]);
  return id;
};

const statusOf = async (approvalId: string): Promise<string> => String((await rows("SELECT status FROM approvals WHERE id = $1::uuid", [approvalId]))[0].status);

test("an edit of the application during a submit refuses the submit and keeps its approval", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("FREE");
  const id = await application(user);
  const draft = crypto.randomUUID();
  await db.pg.query(
    "INSERT INTO submission_drafts (id, user_id, application_id, application_revision, mode, document_version_ids, confirmed_submitted, payload_hash) VALUES ($1::uuid, $2::uuid, $3::uuid, 1, 'MANUAL_RECORD', '[]', true, 'h')",
    [draft, user.id, id]);
  const approval = await approved(user, "APPLICATION_SUBMIT", draft, "h", id);

  const [answer] = await whileHeld(other!, (q) => q("UPDATE applications SET revision = revision + 1, notes = 'edited' WHERE id = $1::uuid", [id]),
    [() => db!.call(user, "POST", `/applications/${id}/submissions`, { expectedRevision: 1, draftId: draft, approvalId: approval })]);

  assert.equal(answer.status, 409);
  assert.equal(await statusOf(approval), "APPROVED");
  assert.deepEqual(await rows("SELECT 1 FROM submissions WHERE application_id = $1::uuid", [id]), []);
});

test("an edit of the document during a finalize refuses the finalize and keeps its approval", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("FREE");
  const [doc, version] = [crypto.randomUUID(), crypto.randomUUID()];
  const content = { type: "doc", content: [] };
  await db.pg.query("INSERT INTO documents (id, user_id, title, kind, template, language, latest_version_id) VALUES ($1::uuid, $2::uuid, 't', 'RESUME', 'SIMPLE', 'ko', $3::uuid)", [doc, user.id, version]);
  await db.pg.query("INSERT INTO document_versions (id, user_id, document_id, number, content, blocks) VALUES ($1::uuid, $2::uuid, $3::uuid, 1, $4::jsonb, '[]')",
    [version, user.id, doc, JSON.stringify(content)]);
  const approval = await approved(user, "DOCUMENT_FINALIZE", version, await hashJson({ kind: "DOCUMENT_FINALIZE", versionId: version, content, blocks: [] }));

  const [answer] = await whileHeld(other!, (q) => q("UPDATE documents SET revision = revision + 1, title = 'edited' WHERE id = $1::uuid", [doc]),
    [() => db!.call(user, "POST", `/documents/${doc}/finalize`, { expectedRevision: 1, versionId: version, approvalId: approval })]);

  assert.equal(answer.status, 409);
  assert.equal(await statusOf(approval), "APPROVED");
});

test("a request that ends while the lock is held is reported at once, with its answer", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("FREE");

  await assert.rejects(
    whileHeld(other!, (q) => q("SELECT 1 FROM users WHERE id = $1::uuid FOR UPDATE", [user.id]),
      [() => db!.call(user, "POST", `/postings/${crypto.randomUUID()}/apply`, {})]),
    /request 1 ended while the lock was held: .*404/);
});
