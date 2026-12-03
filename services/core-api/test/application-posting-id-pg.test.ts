// postingId is the posting an application came from (jobs.source_posting_id), not the jobs row id in jobId.
// Real Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

test("an applied posting answers its posting id on apply, get, list and import; a pasted job answers null", { skip: URL_ ? false : SKIP }, async () => {
  const user = await db!.person("FREE");
  const posting = await db!.posting("공고회사");
  const applied = await db!.call(user, "POST", `/postings/${posting}/apply`, { documentIds: [], sourceIds: [] });
  assert.equal(applied.status, 201);
  assert.equal(applied.data.postingId, posting);
  assert.notEqual(applied.data.jobId, posting);

  const got = await db!.call(user, "GET", `/applications/${applied.data.id}`);
  assert.equal(got.data.postingId, posting);
  const listed = await db!.call(user, "GET", "/applications");
  assert.ok(Array.isArray(listed.data));
  const row = listed.data.find((item) => item.id === applied.data.id);
  assert.equal(row?.postingId, posting);

  const imported = await db!.call(user, "POST", "/applications/import", { jobId: applied.data.jobId, stage: "INTERVIEW", appliedAt: "2026-09-01T10:00:00Z", confirmed: true });
  assert.equal(imported.status, 201);
  assert.equal(imported.data.postingId, posting);

  const jobId = crypto.randomUUID();
  await db!.pg.query("INSERT INTO jobs (id, user_id, company, title, source_kind, source_text, created_at, updated_at) VALUES ($1, $2, 'Pasted', 'Role', 'TEXT', 'text', now(), now())", [jobId, user.id]);
  const made = await db!.call(user, "POST", "/applications", { jobId });
  assert.equal(made.status, 201);
  assert.equal(made.data.postingId, null);
});
