// A person reads the copy of their own application, and a company sees only what was sent to it.
// Real Postgres (BILLING_PG_URL): the rows are written by the apply route itself.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import type { Query } from "../src/db.ts";
import type { FilesBucket } from "../src/files.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { livePg } from "./parity/pg.ts";
import type { LivePg } from "./parity/pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const NOW = new Date("2026-11-10T00:00:00.000Z");

const stored = new Map<string, Uint8Array>();
const files: FilesBucket = {
  put: async (key, value) => { stored.set(key, value); return {}; },
  get: async (key) => {
    const bytes = stored.get(key);
    return bytes ? { arrayBuffer: async () => new Uint8Array(bytes).buffer } : null;
  },
  delete: async () => {},
  list: async () => ({ objects: [], truncated: false }),
};
const env: CoreEnv = { APP_ENV: "production", FILES: files };

let pg: LivePg | undefined;
before(async () => { if (URL_) {pg = await livePg(URL_);} });
after(async () => { await pg?.close(); });

type Person = { id: string; employer: boolean; companyId: string | null };
type Application = { id: string; jobId: string; revision: number; stage: string; sentToCompany: boolean };
type Sent = {
  copy: string; sentAt: string | null;
  documents: Array<{ id: string; title: string; kind: string | null; content: string }>;
  files: Array<{ id: string; fileName: string; mimeType: string; size: number; pageCount: number | null }>;
  profile: { headline: string; jobCategory: string | null; tenureYears: number | null; careers: Array<object>; skills: Array<string>; capturedAt: string | null } | null;
  contact: { displayName: string; email: string };
};
type Detail = { application: object; documents: Array<object> };
type One<T> = { data: T };
type Many<T> = { data: Array<T>; page?: { total?: number } };

const dbFor = (person: Person): Query => async (sql, params = []) => {
  if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
  if (sql.includes("idempotency_keys")) {return sql.includes("INSERT") ? { rows: [{ id: crypto.randomUUID() }], rowCount: 1 } : { rows: [], rowCount: 0 };}
  if (sql.includes("access_tokens")) {
    return { rows: [{
      id: person.id, display_name: "p", locale: "ko", plan: "FREE", subscription_status: "NONE",
      stripe_customer_id: null, period_ends_at: null, created_at: "2026-11-01T00:00:00Z",
      token_expires_at: "2099-01-01T00:00:00Z", is_employer: person.employer, email: `${person.id}@person.test`,
      company_id: person.companyId, company_role: person.employer ? "ADMIN" : null,
    }], rowCount: 1 };
  }
  return pg!.query(sql, params);
};

const send = async (person: Person, method: string, path: string, body?: unknown): Promise<Response> => {
  resetLimits();
  const headers = new Headers({ authorization: "Bearer sent-test" });
  if (method === "POST") {headers.set("idempotency-key", crypto.randomUUID());}
  if (body !== undefined) {headers.set("content-type", "application/json");}
  return handle(new Request("https://core.example" + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  }), env, { query: dbFor(person), now: () => NOW });
};

const call = async <T>(person: Person, method: string, path: string, body?: unknown): Promise<{ status: number; body: T; text: string }> => {
  const res = await send(person, method, path, body);
  const text = await res.text();
  const parsed: T = JSON.parse(text || "null");
  return { status: res.status, body: parsed, text };
};

const ok = async <T>(person: Person, method: string, path: string, body?: unknown): Promise<T> => {
  const res = await call<T>(person, method, path, body);
  assert.ok(res.status < 300, `${method} ${path}: ${res.status} ${res.text}`);
  return res.body;
};

const person = async (employer = false, companyId: string | null = null): Promise<Person> => {
  const id = crypto.randomUUID();
  await pg!.query(
    "INSERT INTO users (id, provider, provider_subject, display_name, email, is_employer, plan, phone, contact_email, contact_email_verified_at) VALUES ($1::uuid, 'test', $1::uuid::text, '김하늘', $2, $3, 'FREE', '+' || translate($1::uuid::text, '-abcdef', ''), $2, now())",
    [id, `${id}@person.test`, employer]);
  return { id, employer, companyId };
};

/** A company with one open posting, an applicant with a profile, a document and a file. */
const world = async () => {
  const company = crypto.randomUUID();
  await pg!.query("INSERT INTO companies (id, name, verified_at) VALUES ($1, 'sent co', now())", [company]);
  const boss = await person(true, company);
  await pg!.query("INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, 'ADMIN')", [company, boss.id]);
  const posting = crypto.randomUUID();
  await pg!.query(
    `INSERT INTO job_postings (id, company, title, job_category, career_min, location, employment_type, description, company_id, status)
     VALUES ($1, 'sent co', 'backend', 'dev', 1, 'Seoul', 'full_time', 'build', $2, 'OPEN')`, [posting, company]);
  const me = await person();
  await pg!.query(
    "INSERT INTO profiles (user_id, headline, job_category, tenure_years, careers, skills) VALUES ($1, '그때의 한 줄', 'dev', 4, $2::jsonb, $3::jsonb)",
    [me.id, JSON.stringify([{ company: "옛회사", role: "백엔드" }]), JSON.stringify(["Go"])]);
  const document = crypto.randomUUID();
  await pg!.query("INSERT INTO documents (id, user_id, title, kind, template) VALUES ($1, $2, '이력서', 'RESUME', 'basic')", [document, me.id]);
  await pg!.query("INSERT INTO document_versions (id, document_id, user_id, number, content) VALUES ($1, $2, $3, 1, $4)",
    [crypto.randomUUID(), document, me.id, JSON.stringify("보낼 때의 내용")]);
  const source = crypto.randomUUID();
  const key = `sources/${me.id}/${source}`;
  stored.set(key, new TextEncoder().encode("%PDF sent"));
  await pg!.query(
    "INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, object_key, text_quality, created_at) VALUES ($1, $2, '포트폴리오.pdf', 'application/pdf', 9, $3, $4, $4, 'READABLE', '2026-11-01T00:00:00Z')",
    [source, me.id, source, key]);
  return { company, boss, posting, me, document, source };
};

type World = Awaited<ReturnType<typeof world>>;

const apply = async (w: World): Promise<Application> => (await ok<One<Application>>(w.me, "POST", `/api/v1/postings/${w.posting}/apply`,
  { documentIds: [w.document], sourceIds: [w.source] })).data;

const status = async (who: Person, path: string): Promise<number> => (await send(who, "GET", path)).status;
// The request and trace ids differ between any two answers.
const fileHeaders = (res: Response) => [...res.headers].filter(([name]) => name !== "x-request-id" && name !== "x-trace-id");

const sentOf = async (w: World, id: string): Promise<Sent> => (await ok<One<Sent>>(w.me, "GET", `/api/v1/applications/${id}/sent`)).data;

const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };

test("the copy holds what was sent, and stays when the sources change and go", skip, async () => {
  const w = await world();
  const app = await apply(w);
  const before = await sentOf(w, app.id);
  assert.deepEqual(Object.keys(before), ["copy", "sentAt", "documents", "files", "profile", "contact"]);
  assert.equal(before.copy, "KEPT");
  assert.equal(before.sentAt, NOW.toISOString().replace(".000", ""));
  assert.deepEqual(before.documents.map((d) => [d.title, d.kind, d.content]), [["이력서", "RESUME", "보낼 때의 내용"]]);
  assert.deepEqual(before.files.map((f) => [f.fileName, f.mimeType, f.size, f.pageCount]), [["포트폴리오.pdf", "application/pdf", 9, null]]);
  const { capturedAt, ...profile } = before.profile!;
  assert.ok(capturedAt);
  assert.deepEqual(profile, { headline: "그때의 한 줄", jobCategory: "dev", tenureYears: 4, careers: [{ company: "옛회사", role: "백엔드" }], skills: ["Go"] });
  assert.deepEqual(before.contact, { displayName: "김하늘", email: `${w.me.id}@person.test` });

  await pg!.query("UPDATE document_versions SET content = $2 WHERE document_id = $1", [w.document, JSON.stringify("바뀐 내용")]);
  await pg!.query("UPDATE documents SET title = '새 제목', status = 'ARCHIVED' WHERE id = $1", [w.document]);
  await pg!.query("UPDATE profiles SET headline = '지금의 한 줄', tenure_years = 9 WHERE user_id = $1", [w.me.id]);
  await pg!.query("UPDATE users SET display_name = '새 이름' WHERE id = $1", [w.me.id]);
  const changed = await sentOf(w, app.id);
  assert.deepEqual([changed.documents, changed.files, changed.profile], [before.documents, before.files, before.profile]);
  assert.equal(changed.contact.displayName, "새 이름");

  await pg!.query("DELETE FROM documents WHERE id = $1", [w.document]);
  await pg!.query("DELETE FROM sources WHERE id = $1", [w.source]);
  const gone = await sentOf(w, app.id);
  assert.deepEqual(gone.documents, [{ ...before.documents[0], kind: null }]);
  assert.deepEqual(gone.files, before.files);
});

test("the file is served to the applicant with the headers the company gets", skip, async () => {
  const w = await world();
  const app = await apply(w);
  const file = (await sentOf(w, app.id)).files[0].id;
  const mine = await send(w.me, "GET", `/api/v1/applications/${app.id}/sent/files/${file}`);
  const theirs = await send(w.boss, "GET", `/api/v1/postings/${w.posting}/applicants/${app.id}/files/${file}`);
  assert.equal(mine.status, 200);
  assert.equal(await mine.text(), "%PDF sent");
  assert.equal(await theirs.text(), "%PDF sent");
  assert.deepEqual(fileHeaders(mine), fileHeaders(theirs));
});

test("another person's application and another application's file are not found", skip, async () => {
  const w = await world();
  const other = await world();
  const app = await apply(w);
  const otherApp = await apply(other);
  const otherFile = (await sentOf(other, otherApp.id)).files[0].id;
  const file = (await sentOf(w, app.id)).files[0].id;
  const likeGet = async (id: string) => {
    const own = await call<{ error: { code: string } }>(other.me, "GET", `/api/v1/applications/${id}`);
    const sent = await call<{ error: { code: string } }>(other.me, "GET", `/api/v1/applications/${id}/sent`);
    assert.deepEqual([sent.status, sent.body.error.code], [own.status, own.body.error.code], id);
    return sent.status;
  };
  assert.equal(await likeGet(app.id), 404);
  assert.equal(await likeGet(crypto.randomUUID()), 404);
  assert.notEqual(await likeGet("not-a-uuid"), 200);
  assert.equal(await status(other.me, `/api/v1/applications/${app.id}/sent/files/${file}`), 404);
  assert.equal(await status(w.me, `/api/v1/applications/${app.id}/sent/files/${otherFile}`), 404);
  assert.equal(await status(other.me, `/api/v1/applications/${otherApp.id}/sent/files/${file}`), 404);
  assert.equal(await status(w.me, `/api/v1/applications/${app.id}/sent/files/${crypto.randomUUID()}`), 404);
});

test("reading changes nothing and tells nothing the company added", skip, async () => {
  const w = await world();
  const app = await apply(w);
  await ok(w.boss, "PATCH", `/api/v1/postings/${w.posting}/applicants/${app.id}`, { stage: "SCREENING" });
  const row = async () => (await pg!.query("SELECT company_seen_at, revision, stage, updated_at FROM applications WHERE id = $1", [app.id])).rows[0];
  const before = await row();
  const sent = await sentOf(w, app.id);
  await send(w.me, "GET", `/api/v1/applications/${app.id}/sent/files/${sent.files[0].id}`);
  assert.deepEqual(await row(), before);
  assert.equal(before.company_seen_at, null);
  const names = JSON.stringify(sent);
  for (const word of ["aiReview", "interviewKit", "companySeenAt", "company_seen_at", "notes", "score", "isNew"]) {
    assert.equal(names.includes(word), false, word);
  }
});

test("it still reads after withdrawal, rejection, a closed and deleted posting, a deleted company and a block", skip, async () => {
  const withdrawn = await world();
  const app = await apply(withdrawn);
  const kept = await sentOf(withdrawn, app.id);
  const still = async () => assert.deepEqual(await sentOf(withdrawn, app.id), kept);
  await pg!.query("UPDATE applications SET stage = 'REJECTED' WHERE id = $1", [app.id]);
  await still();
  await pg!.query("UPDATE applications SET stage = 'WITHDRAWN' WHERE id = $1", [app.id]);
  await still();
  await pg!.query("INSERT INTO user_blocks (blocker_id, blocked_id) VALUES ($1, $2)", [withdrawn.me.id, withdrawn.boss.id]);
  await still();
  await pg!.query("UPDATE job_postings SET closed_at = now(), status = 'CLOSED' WHERE id = $1", [withdrawn.posting]);
  await still();
  await pg!.query("DELETE FROM job_postings WHERE id = $1", [withdrawn.posting]);
  await still();
  await pg!.query("DELETE FROM companies WHERE id = $1", [withdrawn.company]);
  await still();
});

test("a recorded, an imported and an old application keep no copy or only what they have", skip, async () => {
  const w = await world();
  const app = await apply(w);
  const record = (await ok<One<Application>>(w.me, "POST", "/api/v1/applications", { jobId: app.jobId })).data;
  const imported = (await ok<One<Application>>(w.me, "POST", "/api/v1/applications/import",
    { jobId: app.jobId, stage: "APPLIED", appliedAt: "2026-10-01T00:00:00Z", confirmed: true })).data;
  for (const [id, sentAt] of [[record.id, null], [imported.id, "2026-10-01T00:00:00Z"]] as const) {
    const sent = await sentOf(w, id);
    assert.deepEqual(sent, { copy: "NONE", sentAt, documents: [], files: [], profile: null, contact: sent.contact });
    assert.equal(sent.contact.email, `${w.me.id}@person.test`);
  }
  // Made before copies were kept.
  await pg!.query("DELETE FROM application_snapshots WHERE application_id = $1", [app.id]);
  await pg!.query("DELETE FROM application_files WHERE application_id = $1", [app.id]);
  await pg!.query("UPDATE applications SET applicant_snapshot = NULL WHERE id = $1", [app.id]);
  assert.equal((await sentOf(w, app.id)).copy, "NONE");
});

test("sentToCompany is true only for what went through apply while the posting is still there", skip, async () => {
  const w = await world();
  const app = await apply(w);
  assert.equal(app.sentToCompany, true);
  const record = (await ok<One<Application>>(w.me, "POST", "/api/v1/applications", { jobId: app.jobId })).data;
  const imported = (await ok<One<Application>>(w.me, "POST", "/api/v1/applications/import",
    { jobId: app.jobId, stage: "APPLIED", appliedAt: "2026-10-01T00:00:00Z", confirmed: true })).data;
  assert.deepEqual([record.sentToCompany, imported.sentToCompany], [false, false]);
  const one = async (id: string) => (await ok<One<Application>>(w.me, "GET", `/api/v1/applications/${id}`)).data;
  const listed = (await ok<Many<Application>>(w.me, "GET", "/api/v1/applications")).data;
  assert.deepEqual(new Map(listed.map((row) => [row.id, row.sentToCompany])), new Map([[app.id, true], [record.id, false], [imported.id, false]]));
  assert.equal((await one(app.id)).sentToCompany, true);
  const patched = (await ok<One<Application>>(w.me, "PATCH", `/api/v1/applications/${app.id}`,
    { expectedRevision: app.revision, notes: "메모" })).data;
  assert.equal(patched.sentToCompany, true);
  // Applying again answers with the application that was sent, not with a later record of the person's own.
  await pg!.query("UPDATE applications SET created_at = created_at + interval '1 hour' WHERE id = ANY($1::uuid[])", [[record.id, imported.id]]);
  const again = await apply(w);
  assert.deepEqual([again.id, again.sentToCompany], [app.id, true]);
  await pg!.query("DELETE FROM job_postings WHERE id = $1", [w.posting]);
  assert.equal((await one(app.id)).sentToCompany, false);
});

test("a company sees what was sent, never a person's own record on the same job", skip, async () => {
  const w = await world();
  const app = await apply(w);
  const detail = await ok<One<Detail>>(
    w.boss, "GET", `/api/v1/postings/${w.posting}/applicants/${app.id}`);
  const record = (await ok<One<Application>>(w.me, "POST", "/api/v1/applications", { jobId: app.jobId })).data;
  const imported = (await ok<One<Application>>(w.me, "POST", "/api/v1/applications/import",
    { jobId: app.jobId, stage: "APPLIED", appliedAt: "2026-10-01T00:00:00Z", confirmed: true })).data;

  // The company's answer has the fields it had: no kind, nothing about sentToCompany.
  assert.deepEqual(Object.keys(detail.data.application), ["id", "revision", "jobId", "company", "title", "stage", "appliedAt", "imported", "createdAt", "updatedAt"]);
  assert.deepEqual(Object.keys(detail.data.documents[0]), ["id", "title", "content"]);

  const list = await ok<Many<{ applicationId: string }>>(w.boss, "GET", `/api/v1/postings/${w.posting}/applicants`);
  assert.deepEqual(list.data.map((row) => row.applicationId), [app.id]);
  const counts = await ok<One<{ total: number; applied: number }>>(w.boss, "GET", `/api/v1/postings/${w.posting}/applicant-counts`);
  assert.deepEqual([counts.data.total, counts.data.applied], [1, 1]);
  const mine = await ok<Many<{ id: string; applicantCount: number; newApplicantCount: number }>>(w.boss, "GET", "/api/v1/companies/me/postings");
  assert.deepEqual([mine.data[0].applicantCount, mine.data[0].newApplicantCount], [1, 0]);
  const open = await ok<One<{ applicantCount: number }>>(w.boss, "GET", `/api/v1/postings/${w.posting}`);
  assert.equal(open.data.applicantCount, 1);
  const changed = await ok<One<{ applicantCount: number }>>(w.boss, "POST", `/api/v1/postings/${w.posting}/close`, { expectedRevision: 1 });
  assert.equal(changed.data.applicantCount, 1);
  for (const id of [record.id, imported.id]) {
    const path = `/api/v1/postings/${w.posting}/applicants/${id}`;
    assert.equal((await send(w.boss, "GET", path)).status, 404);
    assert.equal((await send(w.boss, "PATCH", path, { stage: "SCREENING" })).status, 404);
  }
  // A file row on a record of the person's own is not the company's either.
  const file = crypto.randomUUID();
  await pg!.query(
    "INSERT INTO application_files (id, application_id, file_name, mime_type, size, storage_key, object_key) SELECT $1, $2, 'x', 'application/pdf', 9, storage_key, object_key FROM application_files WHERE application_id = $3",
    [file, record.id, app.id]);
  assert.equal((await send(w.boss, "GET", `/api/v1/postings/${w.posting}/applicants/${record.id}/files/${file}`)).status, 404);
});

test("a company chat links only an application that was sent", skip, async () => {
  const w = await world();
  const sent = await apply(w);
  const record = (await ok<One<Application>>(w.me, "POST", "/api/v1/applications", { jobId: sent.jobId })).data;
  const link = async (applicationId: string): Promise<number> =>
    (await send(w.boss, "POST", "/api/v1/conversations", { audience: "EMPLOYER", title: "chat", applicationId })).status;
  assert.equal(await link(sent.id), 201);
  assert.equal(await link(record.id), 404);
});
