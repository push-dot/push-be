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
  assert.equal(made.data.sourceUrl, null);
});

test("an application answers its job's http(s) link as sourceUrl on create, get, list and import; anything else answers null", { skip: URL_ ? false : SKIP }, async () => {
  const user = await db!.person("FREE");
  const link = "https://example.com/jobs/1";
  const job = async (sourceUrl: string | null): Promise<string> => {
    const id = crypto.randomUUID();
    await db!.pg.query("INSERT INTO jobs (id, user_id, company, title, source_kind, source_url, source_text, created_at, updated_at) VALUES ($1, $2, 'Linked', 'Role', 'TEXT', $3, 'text', now(), now())", [id, user.id, sourceUrl]);
    return id;
  };

  const made = await db!.call(user, "POST", "/applications", { jobId: await job(link) });
  assert.equal(made.status, 201);
  assert.equal(made.data.sourceUrl, link);
  assert.equal((await db!.call(user, "GET", `/applications/${made.data.id}`)).data.sourceUrl, link);
  const listed = await db!.call(user, "GET", "/applications");
  assert.ok(Array.isArray(listed.data));
  assert.equal(listed.data.find((item) => item.id === made.data.id)?.sourceUrl, link);

  const imported = await db!.call(user, "POST", "/applications/import", { jobId: await job(link), stage: "APPLIED", appliedAt: "2026-09-01T10:00:00Z", confirmed: true });
  assert.equal(imported.data.sourceUrl, link);

  // A stored link a client must not open (a scheme other than http/https, or credentials) is hidden.
  for (const bad of ["javascript:alert(1)", "ftp://example.com/a", "https://user:pass@example.com/a"]) {
    const row = await db!.call(user, "POST", "/applications", { jobId: await job(bad) });
    assert.equal(row.data.sourceUrl, null, bad);
    assert.equal((await db!.call(user, "GET", `/applications/${row.data.id}`)).data.sourceUrl, null, bad);
  }

  // Applying to a posting makes a TEXT job with no link.
  const applied = await db!.call(user, "POST", `/postings/${await db!.posting("공고회사")}/apply`, { documentIds: [], sourceIds: [] });
  assert.equal(applied.data.sourceUrl, null);
});
