// A change stored while the AI provider is blocked is answered as stored, and its indexing waits in the queue. Real routes on a migrated
// Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const blocked = (user: Person) => {
  const queryAs = db!.queryAs(user);
  return { query: async (sql: string, params?: Array<unknown>) =>
    (sql.includes("FROM provider_blocks") ? { rows: [{ cause: "CREDIT" }], rowCount: 1 } : queryAs(sql, params)) };
};

// Queued ingest jobs, and what was reserved for them.
const waiting = async (user: Person): Promise<[number, number]> => {
  const [row] = (await db!.pg.query(
    "SELECT count(*)::int AS n, (SELECT count(*)::int FROM billing_ledger WHERE user_id = $1) AS reserved FROM ai_jobs WHERE user_id = $1 AND type = 'ingest' AND status = 'QUEUED'",
    [user.id])).rows;
  return [Number(row.n), Number(row.reserved)];
};

const send = async (user: Person, method: string, path: string, body: unknown, status: number, queues = 1) => {
  const [queuedBefore] = await waiting(user);
  const res = await db!.call(user, method, path, body, blocked(user));
  assert.equal(res.status, status, `${method} ${path}: ${res.status} ${JSON.stringify(res.error)}`);
  assert.deepEqual(await waiting(user), [queuedBefore + queues, 0], `${method} ${path}`);
  return res.data;
};

test("evidence and a saved job are answered as stored", skip, async () => {
  const user = await db!.person("FREE");
  await send(user, "POST", "/career-evidence", { kind: "PROJECT", title: "t", sourceText: "s" }, 201);
  const job = { company: "c", title: "t", sourceKind: "TEXT", sourceText: "s", language: "ko" };
  const { id } = await send(user, "POST", "/jobs", job, 201);
  await send(user, "PATCH", `/jobs/${id}`, { expectedRevision: 1, title: "t2" }, 200);
});

test("a document version and a restored document are answered as stored", skip, async () => {
  const user = await db!.person("FREE");
  const made = await db!.call(user, "POST", "/documents", { title: "t", kind: "RESUME", template: "SIMPLE", language: "ko" });
  assert.equal(made.status, 201, JSON.stringify(made.error));
  const id = String(made.data.id);
  await send(user, "POST", `/documents/${id}/versions`, { expectedRevision: 1, content: { type: "doc", content: [] } }, 201);
  await send(user, "POST", `/documents/${id}/archive`, { expectedRevision: 2 }, 200, 0);
  await send(user, "POST", `/documents/${id}/restore`, { expectedRevision: 3 }, 200);
});

test("a restored material file and the AI transfer consent are answered as stored", skip, async () => {
  const user = await db!.person("FREE");
  const file = randomUUID();
  await db!.pg.query(
    "INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, object_key, text_quality) VALUES ($1,$2,'r.pdf','application/pdf',1,'h','db://sources/test',$3,'UNREADABLE')",
    [file, user.id, `sources/${file}`]);
  await send(user, "DELETE", `/materials/file/${file}`, undefined, 204, 0);
  await send(user, "POST", `/materials/file/${file}/restore`, undefined, 200);
  await db!.pg.query("DELETE FROM user_consents WHERE user_id = $1", [user.id]);
  await send(user, "PUT", "/me/consents", { aiTransfer: true, aiTransferVersion: "2.0" }, 200);
});

test("a saved posting is answered as stored", skip, async () => {
  const boss = await db!.employer("저장 회사", `boss-${randomUUID()}@save.test`);
  await send(boss, "POST", "/postings", { title: "t", jobCategory: "dev", employmentType: "full_time", location: "서울", description: "d",
    careerMin: 0, careerMax: 3, status: "DRAFT", skills: [], requirements: [], preferred: [] }, 201);
});
