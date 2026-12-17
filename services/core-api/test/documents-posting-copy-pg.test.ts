import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import type { Row } from "../src/db.ts";
import { botsPg } from '../test-support/bots-pg.ts';
import type { BotsPg, Person } from '../test-support/bots-pg.ts';

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);
const asRow = (value: unknown): Row => (isRow(value) ? value : {});
const asArray = (value: unknown): Array<unknown> => (Array.isArray(value) ? value : []);

const content = (text: string) => ({
  type: "doc",
  content: [{ type: "paragraph", attrs: { blockId: "block-1" }, content: [{ type: "text", text }] }],
});
const blocks = (text: string) => [{ id: "block-1", text, evidenceRefs: [] }];
const hunk = (from: string, to: string) => [
  { line: 1, sign: "-", text: from },
  { line: 1, sign: "+", text: to },
];

const makeDoc = async (user: Person, title = "이력서"): Promise<string> => {
  const made = await db!.call(user, "POST", "/documents", { title, kind: "RESUME", template: "SIMPLE", language: "ko" });
  assert.equal(made.status, 201, JSON.stringify(made.error));
  const id = String(made.data.id);
  const saved = await db!.call(user, "POST", `/documents/${id}/versions`, {
    expectedRevision: 1, content: content("3년"), blocks: blocks("3년"),
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.error));
  return id;
};

const docRow = async (id: string) => (await db!.pg.query("SELECT * FROM documents WHERE id = $1", [id])).rows[0];
const versionRow = async (id: unknown) => (await db!.pg.query("SELECT * FROM document_versions WHERE id = $1", [String(id)])).rows[0];

const edit = async (user: Person, id: string, body: Row) =>
  db!.call(user, "POST", `/documents/${id}/edits`, body);

const fork = async (user: Person, baseId: string, postingId: string, from = "3년", to = "4년"): Promise<Row> => {
  const res = await edit(user, baseId, { hunks: hunk(from, to), postingId });
  assert.equal(res.status, 200, JSON.stringify(res.error));
  return asRow(res.data.document);
};

const copyCount = async (baseId: string): Promise<number> => {
  const result = await db!.pg.query("SELECT count(*)::int AS n FROM documents WHERE base_document_id = $1", [baseId]);
  return Number(result.rows[0]?.n);
};

test("an edit for a posting forks a linked copy and leaves the base and its versions unchanged", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const postingId = await db.posting("모아페이");
  const baseId = await makeDoc(user);
  const baseBefore = await docRow(baseId);

  const res = await edit(user, baseId, { hunks: hunk("3년", "4년"), postingId });

  assert.equal(res.status, 200, JSON.stringify(res.error));
  const copy = asRow(res.data.document);
  const copyId = String(copy.id);
  assert.notEqual(copyId, baseId);
  assert.equal(copy.baseDocumentId, baseId);
  assert.equal(copy.postingId, postingId);
  assert.equal(copy.jobId, null);
  const baseAfter = await docRow(baseId);
  assert.equal(baseAfter.latest_version_id, baseBefore.latest_version_id);
  assert.equal(baseAfter.revision, baseBefore.revision);
  assert.deepEqual((await versionRow(baseBefore.latest_version_id)).content, content("3년"));
  const stored = await docRow(copyId);
  assert.equal(stored.base_document_id, baseId);
  assert.equal(stored.posting_id, postingId);
  assert.equal(stored.job_id, null);
  assert.deepEqual((await versionRow(stored.latest_version_id)).content, content("4년"));
});

test("later edits for the same posting use the one copy, whether addressed by the base or the copy", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const postingId = await db.posting("모아페이");
  const baseId = await makeDoc(user);

  const first = await edit(user, baseId, { hunks: hunk("3년", "4년"), postingId });
  assert.equal(first.status, 200, JSON.stringify(first.error));
  const copyId = String(asRow(first.data.document).id);
  const second = await edit(user, copyId, { hunks: hunk("4년", "5년"), postingId });
  assert.equal(second.status, 200, JSON.stringify(second.error));
  assert.equal(String(asRow(second.data.document).id), copyId);
  const third = await edit(user, baseId, { hunks: hunk("5년", "6년"), postingId });
  assert.equal(third.status, 200, JSON.stringify(third.error));
  assert.equal(String(asRow(third.data.document).id), copyId);

  assert.equal(await copyCount(baseId), 1);
  assert.deepEqual((await versionRow((await docRow(copyId)).latest_version_id)).content, content("6년"));
});

test("an edit with no posting still edits the base in place", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const baseId = await makeDoc(user);
  const before = await docRow(baseId);

  const res = await edit(user, baseId, { hunks: hunk("3년", "4년") });

  assert.equal(res.status, 200, JSON.stringify(res.error));
  const doc = asRow(res.data.document);
  assert.equal(String(doc.id), baseId);
  assert.equal(doc.baseDocumentId, null);
  assert.equal(doc.postingId, null);
  assert.equal(doc.jobId, null);
  const after = await docRow(baseId);
  assert.equal(Number(after.revision), Number(before.revision) + 1);
  assert.notEqual(after.latest_version_id, before.latest_version_id);
  assert.deepEqual((await versionRow(after.latest_version_id)).content, content("4년"));
  assert.equal(await copyCount(baseId), 0);
});

test("a job of another user is 404, both targets are 400, and an owned job forks a job copy", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const [me, other] = [await db.person("PRO"), await db.person("PRO")];
  const baseId = await makeDoc(me);
  const otherJob = crypto.randomUUID();
  await db.pg.query(
    "INSERT INTO jobs (id, user_id, company, title, source_kind, source_text) VALUES ($1, $2, '남의 회사', '남의 잡', 'TEXT', 't')",
    [otherJob, other.id]);

  const foreign = await edit(me, baseId, { hunks: hunk("3년", "4년"), jobId: otherJob });
  assert.equal(foreign.status, 404);

  const postingId = await db.posting("모아페이");
  const both = await edit(me, baseId, { hunks: hunk("3년", "4년"), postingId, jobId: otherJob });
  assert.equal(both.status, 400);
  assert.equal(both.error?.code, "VALIDATION_ERROR");
  assert.equal(both.error?.details.field, "postingId");

  const myJob = crypto.randomUUID();
  await db.pg.query(
    "INSERT INTO jobs (id, user_id, company, title, source_kind, source_text) VALUES ($1, $2, '내 회사', '내 잡', 'TEXT', 't')",
    [myJob, me.id]);
  const res = await edit(me, baseId, { hunks: hunk("3년", "4년"), jobId: myJob });
  assert.equal(res.status, 200, JSON.stringify(res.error));
  const copy = asRow(res.data.document);
  assert.equal(copy.jobId, myJob);
  assert.equal(copy.postingId, null);
  assert.equal(copy.baseDocumentId, baseId);
  const stored = await docRow(String(copy.id));
  assert.equal(stored.job_id, myJob);
  assert.equal(stored.posting_id, null);
});

test("an archived copy does not block a new copy for the same posting", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const postingId = await db.posting("모아페이");
  const baseId = await makeDoc(user);
  const first = await fork(user, baseId, postingId);
  const firstId = String(first.id);

  const archived = await db.call(user, "POST", `/documents/${firstId}/archive`, { expectedRevision: Number(first.revision) });
  assert.equal(archived.status, 200, JSON.stringify(archived.error));
  const second = await fork(user, baseId, postingId);

  assert.notEqual(String(second.id), firstId);
  assert.equal(second.baseDocumentId, baseId);
  assert.equal(second.postingId, postingId);
  assert.equal((await docRow(firstId)).status, "ARCHIVED");
  const live = await db.pg.query(
    "SELECT count(*)::int AS n FROM documents WHERE base_document_id = $1 AND status <> 'ARCHIVED'", [baseId]);
  assert.equal(Number(live.rows[0]?.n), 1);
});

test("restoring an archived copy over a live copy is a 409 on both restore routes", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const routes = {
    documents: {
      archive: (id: string) => db!.call(user, "POST", `/documents/${id}/archive`, { expectedRevision: 2 }),
      restore: (id: string) => db!.call(user, "POST", `/documents/${id}/restore`, { expectedRevision: 3 }),
    },
    materials: {
      archive: (id: string) => db!.call(user, "DELETE", `/materials/document/${id}`),
      restore: (id: string) => db!.call(user, "POST", `/materials/document/${id}/restore`),
    },
  };
  const user = await db.person("PRO");
  for (const [name, route] of Object.entries(routes)) {
    const postingId = await db.posting("모아페이");
    const baseId = await makeDoc(user);
    const first = await fork(user, baseId, postingId);
    const firstId = String(first.id);
    assert.equal((await route.archive(firstId)).status, name === "documents" ? 200 : 204, name);
    const second = await fork(user, baseId, postingId);

    const restored = await route.restore(firstId);

    assert.equal(restored.status, 409, `${name}: ${JSON.stringify(restored.error)}`);
    assert.equal(restored.error?.code, "REVISION_CONFLICT", name);
    assert.equal((await docRow(firstId)).status, "ARCHIVED", name);
    assert.equal((await docRow(String(second.id))).status, "DRAFT", name);
  }
});

test("the materials list shows a copy's base and posting title", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const postingId = await db.posting("모아페이");
  const baseId = await makeDoc(user, "모아페이 이력서");
  const made = await edit(user, baseId, { hunks: hunk("3년", "4년"), postingId });
  assert.equal(made.status, 200, JSON.stringify(made.error));
  const copyId = String(asRow(made.data.document).id);

  const res = await db.call(user, "GET", "/materials?tab=doc&limit=100");

  assert.equal(res.status, 200, JSON.stringify(res.error));
  const sections = asArray(res.data.sections).map(asRow);
  const docs = sections.find((section) => section.section === "doc");
  const items = asArray(docs?.items).map(asRow);
  const copy = items.find((item) => item.id === copyId);
  assert.ok(copy, "the copy is listed");
  assert.equal(copy.baseDocumentId, baseId);
  assert.equal(copy.postingTitle, "Backend");
  const base = items.find((item) => item.id === baseId);
  assert.ok(base, "the base is listed");
  assert.equal(base.baseDocumentId, null);
  assert.equal(base.postingTitle, null);
});