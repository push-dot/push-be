// Version diff and restore-as-new-version. Real Postgres (BILLING_PG_URL, migrated schema). Skips elsewhere.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import type { Query } from "../src/db.ts";
import { handle } from '../src/handler.ts';
import type { CoreEnv } from '../src/handler.ts';
import { resetLimits } from "../src/ratelimit.ts";
import { livePg } from './parity/pg.ts';
import type { LivePg } from './parity/pg.ts';

const URL_ = process.env.BILLING_PG_URL;
const env: CoreEnv = { APP_ENV: "production" };

let pg: LivePg | undefined;
before(async () => { if (URL_) {pg = await livePg(URL_);} });
after(async () => { await pg?.close(); });

const dbFor = (userId: string): Query => async (sql, params = []) => {
  if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
  if (sql.includes("idempotency_keys")) {return sql.includes("INSERT") ? { rows: [{ id: "idem" }], rowCount: 1 } : { rows: [], rowCount: 0 };}
  if (sql.includes("access_tokens")) {
    return { rows: [{
      id: userId, display_name: "이민아", locale: "ko", plan: "FREE", subscription_status: "NONE",
      stripe_customer_id: null, period_ends_at: null, created_at: "2026-11-01T00:00:00Z", token_expires_at: "2099-01-01T00:00:00Z",
      is_employer: false, company_id: null, company_role: null,
    }], rowCount: 1 };
  }
  return pg!.query(sql, params);
};

const call = async (userId: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  resetLimits();
  const headers = new Headers({ authorization: "Bearer versions-test", "idempotency-key": crypto.randomUUID() });
  if (body !== undefined) {headers.set("content-type", "application/json");}
  const res = await handle(new Request("https://core.example" + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    env, { query: dbFor(userId), now: () => new Date("2026-11-10T00:00:00Z") });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

const seedUser = async (): Promise<string> => {
  const user = crypto.randomUUID();
  await pg!.query("INSERT INTO users (id, provider, provider_subject, display_name, plan, created_at) VALUES ($1::uuid, 'test', $1::uuid::text, 'versions fixture', 'FREE', now())", [user]);
  return user;
};

const content = (texts: Array<string>) => ({
  type: "doc",
  content: texts.map((text, i) => ({ type: "paragraph", attrs: { blockId: `b${i + 1}` }, content: [{ type: "text", text }] })),
});
const blocks = (texts: Array<string>) => texts.map((text, i) => ({ id: `b${i + 1}`, text, evidenceRefs: [] }));

const makeDocument = async (user: string, title: string): Promise<string> => {
  const made = await call(user, "POST", "/api/v1/documents", { title, kind: "RESUME", template: "SIMPLE", language: "ko" });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  return String(made.body.data.id);
};

type VersionBody = { id: string; number: number; changeNote: string; content: unknown };

const latestVersion = async (doc: string): Promise<VersionBody> => {
  const row = (await pg!.query(
    "SELECT id, number, change_note, content FROM document_versions WHERE document_id = $1 ORDER BY number DESC LIMIT 1", [doc],
  )).rows[0];
  return { id: String(row.id), number: Number(row.number), changeNote: String(row.change_note), content: row.content };
};

const addVersion = async (user: string, doc: string, expectedRevision: number, texts: Array<string>, changeNote: string): Promise<VersionBody> => {
  const saved = await call(user, "POST", `/api/v1/documents/${doc}/versions`, {
    expectedRevision, content: content(texts), blocks: blocks(texts), changeNote,
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  return latestVersion(doc);
};

const versionRows = async (ids: Array<string>) => (await pg!.query(
  "SELECT id, document_id, user_id, number, content, blocks, change_note, quality, created_at FROM document_versions WHERE id IN ($1, $2) ORDER BY number",
  ids,
)).rows;

test("diff returns the line diff between two versions and validates against", async (t) => {
  if (!pg) {return t.skip("set BILLING_PG_URL to a migrated Postgres");}
  const user = await seedUser();
  const doc = await makeDocument(user, "diff");
  const v1 = await addVersion(user, doc, 1, ["a", "b", "c"], "v1");
  const v2 = await addVersion(user, doc, 2, ["a", "x", "c"], "v2");

  const diff = await call(user, "GET", `/api/v1/documents/${doc}/versions/${v2.id}/diff?against=${v1.id}`);
  assert.equal(diff.status, 200, JSON.stringify(diff.body));
  assert.deepEqual(diff.body.data, {
    from: v1.id, to: v2.id, fromNumber: 1, toNumber: 2, unified: " a\n-b\n+x\n c", added: 1, removed: 1,
  });

  const missing = await call(user, "GET", `/api/v1/documents/${doc}/versions/${v2.id}/diff`);
  assert.equal(missing.status, 400);
  assert.equal(missing.body.error.code, "VALIDATION_ERROR");
  assert.deepEqual(missing.body.error.details, { field: "against" });

  const otherDoc = await makeDocument(user, "other");
  const otherVersion = await addVersion(user, otherDoc, 1, ["z"], "other v1");
  const foreign = await call(user, "GET", `/api/v1/documents/${doc}/versions/${otherVersion.id}/diff?against=${v1.id}`);
  assert.equal(foreign.status, 404);
});

test("restore copies an old version into a new latest version and leaves old rows untouched", async (t) => {
  if (!pg) {return t.skip("set BILLING_PG_URL to a migrated Postgres");}
  const user = await seedUser();
  const doc = await makeDocument(user, "restore versions");
  const v1 = await addVersion(user, doc, 1, ["a", "b", "c"], "v1");
  const v2 = await addVersion(user, doc, 2, ["a", "x", "c"], "v2");
  const before = await versionRows([String(v1.id), String(v2.id)]);

  const restored = await call(user, "POST", `/api/v1/documents/${doc}/versions/${v1.id}/restore`, { expectedRevision: 3 });
  assert.equal(restored.status, 201, JSON.stringify(restored.body));
  const version = restored.body.data.version;
  assert.equal(version.number, 3);
  assert.equal(version.changeNote, "restored from v1");
  assert.deepEqual(version.content, content(["a", "b", "c"]));

  assert.equal(Number((await pg.query("SELECT count(*) AS n FROM document_versions WHERE document_id = $1", [doc])).rows[0].n), 3);
  const docRow = (await pg.query("SELECT latest_version_id, revision FROM documents WHERE id = $1", [doc])).rows[0];
  assert.equal(String(docRow.latest_version_id), String(version.id));
  assert.equal(Number(docRow.revision), 4);
  assert.deepEqual(await versionRows([String(v1.id), String(v2.id)]), before);
});

test("restore with a stale expectedRevision is 409 REVISION_CONFLICT and writes nothing", async (t) => {
  if (!pg) {return t.skip("set BILLING_PG_URL to a migrated Postgres");}
  const user = await seedUser();
  const doc = await makeDocument(user, "stale");
  const v1 = await addVersion(user, doc, 1, ["a"], "v1");
  await addVersion(user, doc, 2, ["a", "b"], "v2");
  const restored = await call(user, "POST", `/api/v1/documents/${doc}/versions/${v1.id}/restore`, { expectedRevision: 3 });
  assert.equal(restored.status, 201, JSON.stringify(restored.body));

  const stale = await call(user, "POST", `/api/v1/documents/${doc}/versions/${v1.id}/restore`, { expectedRevision: 3 });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, "REVISION_CONFLICT");
  assert.deepEqual(stale.body.error.details, { currentRevision: 4 });
  assert.equal(Number((await pg.query("SELECT count(*) AS n FROM document_versions WHERE document_id = $1", [doc])).rows[0].n), 3);
});

test("restore on an archived document is 409 INVALID_TRANSITION", async (t) => {
  if (!pg) {return t.skip("set BILLING_PG_URL to a migrated Postgres");}
  const user = await seedUser();
  const doc = await makeDocument(user, "archived");
  const archived = await call(user, "POST", `/api/v1/documents/${doc}/archive`, { expectedRevision: 1 });
  assert.equal(archived.status, 200, JSON.stringify(archived.body));

  const restored = await call(user, "POST", `/api/v1/documents/${doc}/versions/${crypto.randomUUID()}/restore`, { expectedRevision: 2 });
  assert.equal(restored.status, 409);
  assert.equal(restored.body.error.code, "INVALID_TRANSITION");
});