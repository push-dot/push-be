import assert from "node:assert/strict";
import { test } from "node:test";

import { handle } from '../src/handler.ts';
import type { CoreEnv, Deps } from '../src/handler.ts';
import { resetLimits } from "../src/ratelimit.ts";
import { readJson, parseJson } from "../test-support/recorder.ts";
import { MemoryBucket } from "../test-support/memory-bucket.ts";
import { BAD_FORMS } from "../test-support/bad-forms.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const COMPANY = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const POSTING = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const CONV = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const NOW = new Date("2026-10-18T00:00:00Z");
const KEY = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

const env = (extra: Partial<CoreEnv> = {}): CoreEnv => ({
  APP_ENV: "production",
  MANAGED_AI: "1",
  AI_ORIGIN: "http://ai.example",
  ...extra,
});

const deps = (query: Deps["query"]): Deps => ({ query, now: () => NOW });

const authRow = {
  id: USER,
  display_name: "Ada",
  locale: "ko",
  plan: "FREE",
  created_at: "2026-01-02T03:04:05Z",
  token_expires_at: "2099-01-01T00:00:00Z",
};

const headers = (extra: Record<string, string> = {}) => ({
  authorization: "Bearer secret-token",
  "idempotency-key": KEY,
  ...extra,
});

const post = (path: string, body: BodyInit, extra: Record<string, string> = {}) =>
  new Request("https://core.example" + path, { method: "POST", headers: headers(extra), body });

test("personal create without audience still inserts a user conversation", async () => {
  resetLimits();
  const sqls: Array<string> = [];
  const res = await handle(post("/api/v1/conversations", JSON.stringify({ title: "hello" }), {
    "content-type": "application/json",
  }), env(), deps(async (sql) => {
    sqls.push(sql);
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem" }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("UPDATE")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("user_consents")) {return { rows: [{ reference_data: true }], rowCount: 1 };}
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(res.status, 201);
  const body = await readJson<{ data: { title: string; applicationId: null } }>(res);
  assert.equal(body.data.title, "hello");
  assert.equal(body.data.applicationId, null);
  const insert = sqls.find((sql) => sql.includes("INSERT INTO conversations"));
  assert.equal(insert?.includes("company_id"), false);
  assert.equal(insert?.includes("posting_id"), false);
});

test("personal create without reference consent is 403 and does not insert", async () => {
  resetLimits();
  const sqls: Array<string> = [];
  const res = await handle(post("/api/v1/conversations", JSON.stringify({ title: "hello" }), {
    "content-type": "application/json",
    "idempotency-key": "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeee11",
  }), env(), deps(async (sql) => {
    sqls.push(sql);
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem-consent" }], rowCount: 1 };}
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(res.status, 403);
  assert.equal((await readJson<{ error: { code: string } }>(res)).error.code, "CONSENT_REQUIRED");
  assert.equal(sqls.some((sql) => sql.includes("INSERT INTO conversations")), false);
});

test("without the AI transfer agreement a personal and a company message are both 403", async () => {
  resetLimits();
  const personal = await handle(post("/api/v1/conversations/" + CONV + "/messages", JSON.stringify({
    text: "안녕",
    accessMode: "AUTO",
  }), {
    "content-type": "application/json",
    "idempotency-key": "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeee12",
  }), env(), deps(async (sql) => {
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem-personal" }], rowCount: 1 };}
    if (sql.includes("FROM conversations")) {return { rows: [{ company_id: null, plan: null, verified_at: null }], rowCount: 1 };}
    if (sql.includes("chat_jobs")) {return { rows: [{ id: "job-personal" }], rowCount: 1 };}
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(personal.status, 403);
  assert.equal((await readJson<{ error: { code: string } }>(personal)).error.code, "CONSENT_REQUIRED");

  resetLimits();
  let queued = false;
  const employer = await handle(post("/api/v1/conversations/" + CONV + "/messages", JSON.stringify({
    text: "공고",
    accessMode: "AUTO",
  }), {
    "content-type": "application/json",
    "idempotency-key": "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeee13",
  }), env(), deps(async (sql) => {
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem-employer" }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("UPDATE")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("chat_jobs")) {
      queued = true;
      return { rows: [{ id: "job-employer" }], rowCount: 1 };
    }
    if (sql.includes("co.verified_at")) {
      return { rows: [{ company_id: COMPANY, plan: "PRO", verified_at: NOW.toISOString() }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(employer.status, 403);
  assert.equal((await readJson<{ error: { code: string } }>(employer)).error.code, "CONSENT_REQUIRED");
  assert.equal(queued, false);
});

test("employer create without a verified company is 403 BUSINESS_NOT_VERIFIED", async () => {
  resetLimits();
  const res = await handle(post("/api/v1/conversations", JSON.stringify({
    audience: "EMPLOYER",
    title: "공고",
  }), { "content-type": "application/json" }), env(), deps(async (sql) => {
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem" }], rowCount: 1 };}
    if (sql.includes("company_members")) {return { rows: [{ company_id: COMPANY, verified_at: null, plan: null }], rowCount: 1 };}
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(res.status, 403);
  assert.equal((await readJson<{ error: { code: string } }>(res)).error.code, "BUSINESS_NOT_VERIFIED");
});

test("verified employer create stores company_id and posting_id", async () => {
  resetLimits();
  let params: Array<unknown> = [];
  const res = await handle(post("/api/v1/conversations", JSON.stringify({
    audience: "EMPLOYER",
    title: "공고",
    postingId: POSTING,
  }), { "content-type": "application/json" }), env(), deps(async (sql, next) => {
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem" }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("UPDATE")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("FROM job_postings") || sql.includes("FROM applications")) {
      return { rows: [{ id: POSTING }], rowCount: 1 };
    }
    if (sql.includes("company_members")) {
      return { rows: [{ company_id: COMPANY, verified_at: NOW.toISOString(), plan: null, role: "MEMBER" }], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO conversations")) {
      params = next ?? [];
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(res.status, 201);
  assert.equal(params.includes(COMPANY), true);
  assert.equal(params.includes(POSTING), true);
});

test("a pdf upload whose body is no readable form is a 400", async () => {
  for (const [name, type, body] of BAD_FORMS) {
    resetLimits();
    const res = await handle(post("/api/v1/conversations/" + CONV + "/attachments", body, { "content-type": type }), env(), deps(async (sql) => {
      if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
      if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
      if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem-form" }], rowCount: 1 };}
      if (sql.includes("FROM conversations") || sql.includes("company_members")) {
        return { rows: [{ id: CONV, company_id: COMPANY, plan: "ULTRA", verified_at: NOW.toISOString() }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }));
    assert.equal(res.status, 400, name);
    assert.match(await res.text(), /VALIDATION_ERROR/, name);
  }
});

test("BASIC pdf upload is 403 PLAN_REQUIRED", async () => {
  resetLimits();
  const sqls: Array<string> = [];
  const form = new FormData();
  form.append("file", new File(["%PDF-1.4"], "resume.pdf", { type: "application/pdf" }));
  const res = await handle(post("/api/v1/conversations/" + CONV + "/attachments", form), env(), deps(async (sql) => {
    sqls.push(sql);
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem" }], rowCount: 1 };}
    if (sql.includes("FROM conversations") || sql.includes("company_members")) {
      return { rows: [{ id: CONV, company_id: COMPANY, plan: "BASIC", verified_at: NOW.toISOString() }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(res.status, 403);
  const body = await readJson<{ error: { code: string; details: { requiredPlan: string } } }>(res);
  assert.equal(body.error.code, "PLAN_REQUIRED");
  assert.equal(body.error.details.requiredPlan, "ULTRA");
  assert.equal(sqls.some((sql) => sql.includes("INSERT INTO conversation_attachments")), false);
});

test("a null company plan is not ULTRA for pdf upload", async () => {
  resetLimits();
  const form = new FormData();
  form.append("file", new File(["%PDF-1.4"], "resume.pdf", { type: "application/pdf" }));
  const res = await handle(post("/api/v1/conversations/" + CONV + "/attachments", form), env(), deps(async (sql) => {
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem-null" }], rowCount: 1 };}
    if (sql.includes("FROM conversations") || sql.includes("company_members")) {
      return { rows: [{ id: CONV, company_id: COMPANY, plan: null, verified_at: NOW.toISOString() }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(res.status, 403);
  assert.equal((await readJson<{ error: { details: { requiredPlan: string } } }>(res)).error.details.requiredPlan, "ULTRA");
});

test("without the FILES bucket an ULTRA pdf upload is 503 NOT_CONFIGURED and writes no row", async () => {
  resetLimits();
  let params: Array<unknown> | null = null;
  const bytes = new TextEncoder().encode("%PDF-1.4");
  const form = new FormData();
  form.append("file", new File([bytes], "resume.pdf", { type: "application/pdf" }));
  const res = await handle(post("/api/v1/conversations/" + CONV + "/attachments", form), env(), deps(async (sql, next) => {
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem-pdf" }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("UPDATE")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("INSERT INTO conversation_attachments")) {
      params = next ?? [];
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("FROM conversations") || sql.includes("company_members")) {
      return { rows: [{ id: CONV, company_id: COMPANY, plan: "ULTRA", verified_at: NOW.toISOString() }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(res.status, 503);
  assert.equal((await readJson<{ error: { code: string } }>(res)).error.code, "NOT_CONFIGURED");
  assert.equal(params, null);
});

test("an ULTRA pdf upload goes to R2 and the row keeps only its key and size", async () => {
  resetLimits();
  let params: Array<unknown> = [];
  const bucket = new MemoryBucket();
  const bytes = new TextEncoder().encode("%PDF-1.7 attached");
  const form = new FormData();
  form.append("file", new File([bytes], "cv.pdf", { type: "application/pdf" }));
  const res = await handle(post("/api/v1/conversations/" + CONV + "/attachments", form), env({ FILES: bucket }), deps(async (sql, next) => {
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem-pdf-r2" }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("UPDATE")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("INSERT INTO conversation_attachments")) {
      params = next ?? [];
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO ai_jobs")) {
      return { rows: [{ id: "job-ingest", queue: "q:ingest" }], rowCount: 1 };
    }
    if (sql.includes("FROM conversations") || sql.includes("company_members")) {
      return { rows: [{ id: CONV, company_id: COMPANY, plan: "ULTRA", verified_at: NOW.toISOString() }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(res.status, 201);
  const id = (await readJson<{ data: { id: string } }>(res)).data.id;
  const key = `attachments/${CONV}/${id}`;
  assert.deepEqual(params.slice(1, 5), [CONV, COMPANY, "cv.pdf", "application/pdf"]);
  assert.deepEqual(params.slice(5), [key, bytes.byteLength, authRow.id]);
  assert.deepEqual(bucket.objects.get(key)?.bytes, bytes);
  assert.equal(bucket.objects.get(key)?.contentType, "application/pdf");
});

test("an ULTRA pdf upload queues one ingest job with the attachment id", async () => {
  resetLimits();
  const bucket = new MemoryBucket();
  const bytes = new TextEncoder().encode("%PDF-1.7 attached");
  const form = new FormData();
  form.append("file", new File([bytes], "cv.pdf", { type: "application/pdf" }));
  const jobs: Array<Array<unknown>> = [];
  const deletes: Array<Array<unknown>> = [];
  const res = await handle(post("/api/v1/conversations/" + CONV + "/attachments", form), env({ FILES: bucket }), deps(async (sql, next) => {
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem-ingest" }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("UPDATE")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("AS used_bytes")) {return { rows: [{ plan: "ULTRA", used_bytes: 0 }], rowCount: 1 };}
    if (sql.includes("FROM conversations") || sql.includes("company_members")) {
      return { rows: [{ id: CONV, company_id: COMPANY, plan: "ULTRA", verified_at: NOW.toISOString() }], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO conversation_attachments")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("INSERT INTO ai_jobs")) {
      jobs.push(next ?? []);
      return { rows: [{ id: "job-ingest", queue: "q:ingest" }], rowCount: 1 };
    }
    if (sql.includes("DELETE FROM conversation_attachments")) {
      deletes.push(next ?? []);
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(res.status, 201);
  const id = (await readJson<{ data: { id: string } }>(res)).data.id;
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0][1], "ingest");
  assert.deepEqual(JSON.parse(String(jobs[0][7])), { attachmentId: id });
  assert.deepEqual(deletes, []);
});

test("a failed ingest queue leaves neither the attachment row nor the object", async (t) => {
  const logged = t.mock.method(console, "error", () => undefined);
  resetLimits();
  const bucket = new MemoryBucket();
  const bytes = new TextEncoder().encode("%PDF-1.7 attached");
  const form = new FormData();
  form.append("file", new File([bytes], "cv.pdf", { type: "application/pdf" }));
  let attachmentId = "";
  const deletes: Array<Array<unknown>> = [];
  const res = await handle(post("/api/v1/conversations/" + CONV + "/attachments", form), env({ FILES: bucket }), deps(async (sql, next) => {
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem-ingest-fail" }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("UPDATE")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("AS used_bytes")) {return { rows: [{ plan: "ULTRA", used_bytes: 0 }], rowCount: 1 };}
    if (sql.includes("FROM conversations") || sql.includes("company_members")) {
      return { rows: [{ id: CONV, company_id: COMPANY, plan: "ULTRA", verified_at: NOW.toISOString() }], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO conversation_attachments")) {
      attachmentId = String((next ?? [])[0]);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO ai_jobs")) {throw new Error("queue down");}
    if (sql.includes("DELETE FROM conversation_attachments")) {
      deletes.push(next ?? []);
      // The clean-up fails too: the object still goes, and the row is named in the log.
      throw new Error("db down");
    }
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(res.status, 500);
  const key = `attachments/${CONV}/${attachmentId}`;
  assert.notEqual(attachmentId, "");
  assert.deepEqual(deletes, [[attachmentId]]);
  assert.deepEqual(bucket.deleted, [key]);
  assert.equal(bucket.objects.has(key), false);
  assert.ok(logged.mock.calls.some((call) => String(call.arguments[0]).startsWith("attachment row of a failed upload not removed: Error")));
});

test("a message intent is stored on the chat job payload", async () => {
  resetLimits();
  let payload = "";
  const res = await handle(post("/api/v1/conversations/" + CONV + "/messages", JSON.stringify({
    text: "면접 준비",
    accessMode: "SUGGEST",
    intent: "interview",
    applicationId: POSTING,
  }), { "content-type": "application/json" }), env(), deps(async (sql, next) => {
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem-msg" }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("UPDATE")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("chat_jobs")) {
      payload = String(next?.[3]);
      return { rows: [{ id: "job-1" }], rowCount: 1 };
    }
    if (sql.includes("user_consents")) {return { rows: [{ reference_data: true }], rowCount: 1 };}
    if (sql.includes("co.verified_at")) {return { rows: [{ company_id: null, plan: null, verified_at: null }], rowCount: 1 };}
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(res.status, 202);
  const stored = parseJson<{ intent: string; applicationId: string }>(payload);
  assert.equal(stored.intent, "interview");
  assert.equal(stored.applicationId, POSTING);
});

test("archiving an employer conversation deletes its attachments", async () => {
  resetLimits();
  const sqls: Array<string> = [];
  const res = await handle(post("/api/v1/conversations/" + CONV + "/archive", JSON.stringify({
    expectedRevision: 1,
  }), { "content-type": "application/json" }), env(), deps(async (sql) => {
    sqls.push(sql);
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem-arc" }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("UPDATE")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("FROM conversations")) {
      return {
        rows: [{
          id: CONV, revision: 1, application_id: null, title: "공고", pinned: false,
          company_id: COMPANY, created_at: "2026-01-02T03:04:05Z",
        }],
        rowCount: 1,
      };
    }
    if (sql.startsWith("UPDATE conversations")) {
      return {
        rows: [{
          id: CONV, revision: 2, application_id: null, title: "공고", pinned: false,
          created_at: "2026-01-02T03:04:05Z", updated_at: NOW.toISOString(),
        }],
        rowCount: 1,
      };
    }
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(res.status, 200);
  assert.equal(sqls.some((sql) => sql.includes("DELETE FROM conversation_attachments") && sql.includes("conversation_id")), true);
});

const messageBody = (intent: string) => JSON.stringify({
  text: "면접 준비",
  accessMode: "SUGGEST",
  intent,
});

test("a company member posts on a conversation they did not create", async () => {
  resetLimits();
  const res = await handle(post("/api/v1/conversations/" + CONV + "/messages", messageBody("general"), {
    "content-type": "application/json",
    "idempotency-key": "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeee1",
  }), env(), deps(async (sql) => {
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("ai_transfer_at")) {return { rows: [{ reference_data: true }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem-team" }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("UPDATE")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("chat_jobs")) {
      if (!sql.includes("company_members")) {return { rows: [], rowCount: 0 };}
      return { rows: [{ id: "job-team" }], rowCount: 1 };
    }
    if (sql.includes("co.verified_at")) {
      return { rows: [{ company_id: COMPANY, plan: "PRO", verified_at: NOW.toISOString() }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(res.status, 202);
});

test("a company member archives a conversation they did not create", async () => {
  resetLimits();
  const sqls: Array<string> = [];
  const res = await handle(post("/api/v1/conversations/" + CONV + "/archive", JSON.stringify({
    expectedRevision: 1,
  }), {
    "content-type": "application/json",
    "idempotency-key": "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeee2",
  }), env(), deps(async (sql) => {
    sqls.push(sql);
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem-team-arc" }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("UPDATE")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("FROM conversations") && !sql.includes("company_members")) {return { rows: [], rowCount: 0 };}
    if (sql.startsWith("UPDATE conversations") && !sql.includes("company_members")) {return { rows: [], rowCount: 0 };}
    if (sql.includes("FROM conversations")) {
      return {
        rows: [{
          id: CONV, revision: 1, application_id: null, title: "공고", pinned: false,
          company_id: COMPANY, created_at: "2026-01-02T03:04:05Z",
        }],
        rowCount: 1,
      };
    }
    if (sql.startsWith("UPDATE conversations")) {
      return {
        rows: [{
          id: CONV, revision: 2, application_id: null, title: "공고", pinned: false,
          created_at: "2026-01-02T03:04:05Z", updated_at: NOW.toISOString(),
        }],
        rowCount: 1,
      };
    }
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(res.status, 200);
  assert.equal(sqls.some((sql) => sql.includes("DELETE FROM conversation_attachments")), true);
});

const deniedQuery = async (sql: string) => {
  if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
  if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
  if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem-out" }], rowCount: 1 };}
  return { rows: [], rowCount: 0 };
};

test("a non member cannot post or archive a company conversation", async () => {
  resetLimits();
  const posted = await handle(post("/api/v1/conversations/" + CONV + "/messages", messageBody("general"), {
    "content-type": "application/json",
    "idempotency-key": "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeee3",
  }), env(), deps(deniedQuery));
  assert.equal(posted.status, 404);
  assert.equal((await readJson<{ error: { code: string } }>(posted)).error.code, "NOT_FOUND");
  const archived = await handle(post("/api/v1/conversations/" + CONV + "/archive", JSON.stringify({
    expectedRevision: 1,
  }), {
    "content-type": "application/json",
    "idempotency-key": "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeee4",
  }), env(), deps(deniedQuery));
  assert.equal(archived.status, 404);
});

const interviewOnPlan = async (plan: string | null, key: string) => {
  let inserted = false;
  const res = await handle(post("/api/v1/conversations/" + CONV + "/messages", messageBody("interview"), {
    "content-type": "application/json",
    "idempotency-key": key,
  }), env(), deps(async (sql) => {
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("ai_transfer_at")) {return { rows: [{ reference_data: true }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: key }], rowCount: 1 };}
    if (sql.includes("chat_jobs")) {
      inserted = true;
      return { rows: [{ id: "job-locked" }], rowCount: 1 };
    }
    if (sql.includes("FROM conversations") || sql.includes("JOIN companies")) {
      return { rows: [{ id: CONV, company_id: COMPANY, plan, verified_at: NOW.toISOString() }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(res.status, 403);
  const body = await readJson<{ error: { code: string; details: { requiredPlan: string } } }>(res);
  assert.equal(body.error.code, "PLAN_REQUIRED");
  assert.equal(body.error.details.requiredPlan, "PRO");
  assert.equal(inserted, false);
};

test("interview without ai on a BASIC company plan is 403 before enqueue", async () => {
  resetLimits();
  await interviewOnPlan("BASIC", "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeee5");
});

test("interview without ai on a null company plan is 403 before enqueue", async () => {
  resetLimits();
  await interviewOnPlan(null, "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeee6");
});

test("interview without ai on a PRO company plan is queued", async () => {
  resetLimits();
  let inserted = false;
  const res = await handle(post("/api/v1/conversations/" + CONV + "/messages", messageBody("interview"), {
    "content-type": "application/json",
    "idempotency-key": "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeee10",
  }), env(), deps(async (sql) => {
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("ai_transfer_at")) {return { rows: [{ reference_data: true }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem-pro" }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("UPDATE")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("chat_jobs")) {
      inserted = true;
      return { rows: [{ id: "job-pro" }], rowCount: 1 };
    }
    if (sql.includes("FROM conversations") || sql.includes("JOIN companies")) {
      return { rows: [{ id: CONV, company_id: COMPANY, plan: "PRO", verified_at: NOW.toISOString() }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(res.status, 202);
  assert.equal(inserted, true);
});

test("a missing posting id is 404 and a posting from another company still creates", async () => {
  resetLimits();
  let inserted = false;
  const missing = await handle(post("/api/v1/conversations", JSON.stringify({
    audience: "EMPLOYER",
    title: "공고",
    postingId: POSTING,
  }), {
    "content-type": "application/json",
    "idempotency-key": "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeee7",
  }), env(), deps(async (sql) => {
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem-miss" }], rowCount: 1 };}
    if (sql.includes("company_members")) {
      return { rows: [{ company_id: COMPANY, verified_at: NOW.toISOString(), plan: "PRO", role: "MEMBER" }], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO conversations")) {
      inserted = true;
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(missing.status, 404);
  assert.equal((await readJson<{ error: { code: string } }>(missing)).error.code, "NOT_FOUND");
  assert.equal(inserted, false);

  let postingSql = "";
  let postingParams: Array<unknown> = [];
  const other = await handle(post("/api/v1/conversations", JSON.stringify({
    audience: "EMPLOYER",
    title: "참고 공고",
    postingId: POSTING,
  }), {
    "content-type": "application/json",
    "idempotency-key": "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeee8",
  }), env(), deps(async (sql, next) => {
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem-other" }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("UPDATE")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("FROM job_postings")) {
      postingSql = sql;
      postingParams = next ?? [];
      return { rows: [{ id: POSTING }], rowCount: 1 };
    }
    if (sql.includes("company_members")) {
      return { rows: [{ company_id: COMPANY, verified_at: NOW.toISOString(), plan: "PRO", role: "MEMBER" }], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO conversations")) {
      assert.equal((next ?? []).includes(POSTING), true);
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(other.status, 201);
  assert.match(postingSql, /status <> 'DRAFT' OR company_id = \$2/);
  assert.deepEqual(postingParams, [POSTING, COMPANY]);
});

test("another company's draft posting cannot be attached to an employer conversation", async () => {
  resetLimits();
  let inserted = false;
  const res = await handle(post("/api/v1/conversations", JSON.stringify({
    audience: "EMPLOYER",
    title: "참고 공고",
    postingId: POSTING,
  }), {
    "content-type": "application/json",
    "idempotency-key": "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeee9",
  }), env(), deps(async (sql) => {
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem-draft" }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("UPDATE")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("company_members")) {
      return { rows: [{ company_id: COMPANY, verified_at: NOW.toISOString(), plan: "PRO", role: "MEMBER" }], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO conversations")) {inserted = true;}
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(res.status, 404);
  assert.equal(inserted, false);
});

test("a missing application id on employer create is 404", async () => {
  resetLimits();
  let inserted = false;
  const res = await handle(post("/api/v1/conversations", JSON.stringify({
    audience: "EMPLOYER",
    title: "공고",
    applicationId: POSTING,
  }), {
    "content-type": "application/json",
    "idempotency-key": "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeee9",
  }), env(), deps(async (sql) => {
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem-app" }], rowCount: 1 };}
    if (sql.includes("company_members")) {
      return { rows: [{ company_id: COMPANY, verified_at: NOW.toISOString(), plan: "PRO", role: "MEMBER" }], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO conversations")) {
      inserted = true;
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(res.status, 404);
  assert.equal(inserted, false);
});

test("an employer conversation cannot link an application outside the company", async () => {
  resetLimits();
  let applicationSql: { sql: string; params: Array<unknown> } | null = null;
  let inserted = false;
  const res = await handle(post("/api/v1/conversations", JSON.stringify({
    audience: "EMPLOYER",
    title: "지원자",
    applicationId: POSTING,
  }), {
    "content-type": "application/json",
    "idempotency-key": "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeea",
  }), env(), deps(async (sql, next) => {
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem-scope" }], rowCount: 1 };}
    if (sql.includes("FROM applications")) {
      applicationSql = { sql, params: next ?? [] };
      const scoped = sql.includes("p.company_id = $2") && (next ?? [])[1] === COMPANY;
      return scoped ? { rows: [], rowCount: 0 } : { rows: [{ id: POSTING }], rowCount: 1 };
    }
    if (sql.includes("company_members")) {
      return { rows: [{ company_id: COMPANY, verified_at: NOW.toISOString(), plan: "PRO", role: "MEMBER" }], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO conversations")) {
      inserted = true;
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(res.status, 404);
  assert.equal(inserted, false);
  assert.ok(applicationSql);
});

test("delete removes the owner's conversation in one statement and hides another user's", async () => {
  resetLimits();
  const sqls: Array<string> = [];
  const res = await handle(new Request("https://core.example/api/v1/conversations/" + CONV, {
    method: "DELETE",
    headers: headers(),
  }), env(), deps(async (sql, params = []) => {
    sqls.push(sql);
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("SELECT user_id, company_id")) {
      return { rows: [{ user_id: USER, company_id: null }], rowCount: 1 };
    }
    if (sql.startsWith("WITH owned AS")) {
      assert.equal(params[0], CONV);
      assert.equal(params[1], USER);
      return { rows: [{ id: CONV }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(res.status, 204);
  const gone = sqls.find((sql) => sql.startsWith("WITH owned AS")) ?? "";
  assert.match(gone, /DELETE FROM chat_jobs/);
  assert.match(gone, /DELETE FROM messages/);
  assert.match(gone, /DELETE FROM conversations/);
  assert.match(gone, /user_id = \$2/);

  resetLimits();
  const missing = await handle(new Request("https://core.example/api/v1/conversations/" + CONV, {
    method: "DELETE",
    headers: headers(),
  }), env(), deps(async (sql) => {
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(missing.status, 404);
});

const deleteCall = (role: string | null, owner: string, sqls: Array<string>) => handle(new Request("https://core.example/api/v1/conversations/" + CONV, {
  method: "DELETE",
  headers: headers(),
}), env(), deps(async (sql) => {
  sqls.push(sql);
  if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
  if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
  if (sql.includes("SELECT user_id, company_id")) {
    return { rows: [{ user_id: owner, company_id: COMPANY }], rowCount: 1 };
  }
  if (sql.includes("SELECT role FROM company_members")) {
    return role ? { rows: [{ role }], rowCount: 1 } : { rows: [], rowCount: 0 };
  }
  if (sql.startsWith("WITH owned AS")) {return { rows: [{ id: CONV }], rowCount: 1 };}
  return { rows: [], rowCount: 0 };
}));

test("a company admin deletes a conversation they did not create", async () => {
  resetLimits();
  const sqls: Array<string> = [];
  const other = "99999999-9999-4999-8999-999999999999";
  const res = await deleteCall("ADMIN", other, sqls);
  assert.equal(res.status, 204);
  const gone = sqls.find((sql) => sql.startsWith("WITH owned AS")) ?? "";
  assert.match(gone, /company_id IS NOT NULL/);
  assert.equal(gone.includes("user_id = $2"), false);
});

test("the member who created a company conversation cannot delete it", async () => {
  resetLimits();
  const sqls: Array<string> = [];
  const res = await deleteCall("MEMBER", USER, sqls);
  assert.equal(res.status, 403);
  assert.equal((await readJson<{ error: { code: string } }>(res)).error.code, "FORBIDDEN");
  assert.equal(sqls.some((sql) => sql.startsWith("WITH owned AS")), false);
});

test("another company member cannot delete a company conversation", async () => {
  resetLimits();
  const sqls: Array<string> = [];
  const other = "99999999-9999-4999-8999-999999999999";
  const res = await deleteCall("MEMBER", other, sqls);
  assert.equal(res.status, 403);
  assert.equal((await readJson<{ error: { code: string } }>(res)).error.code, "FORBIDDEN");
  assert.equal(sqls.some((sql) => sql.startsWith("WITH owned AS")), false);
});

test("unarchive clears the flag and does not archive evidence", async () => {
  resetLimits();
  const sqls: Array<string> = [];
  const res = await handle(post("/api/v1/conversations/" + CONV + "/unarchive", JSON.stringify({
    expectedRevision: 1,
  }), { "content-type": "application/json", "idempotency-key": "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeec" }), env(), deps(async (sql) => {
    sqls.push(sql);
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem-un" }], rowCount: 1 };}
    if (sql.includes("FROM conversations")) {
      return { rows: [{ id: CONV, revision: 1, application_id: null, title: "t", pinned: false, company_id: COMPANY, created_at: "2026-01-02T03:04:05Z" }], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE conversations")) {
      return { rows: [{ id: CONV, revision: 2, application_id: null, title: "t", pinned: false, created_at: "2026-01-02T03:04:05Z", updated_at: NOW.toISOString() }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(res.status, 200);
  const update = sqls.find((sql) => sql.startsWith("UPDATE conversations")) ?? "";
  assert.match(update, /archived = false/);
  assert.equal(sqls.some((sql) => sql.includes("career_evidence") || sql.includes("conversation_attachments")), false);
});

test("archiving archives orphaned evidence in one statement", async () => {
  resetLimits();
  const sqls: Array<string> = [];
  const res = await handle(post("/api/v1/conversations/" + CONV + "/archive", JSON.stringify({
    expectedRevision: 1,
  }), { "content-type": "application/json", "idempotency-key": "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeeb" }), env(), deps(async (sql) => {
    sqls.push(sql);
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem-ev" }], rowCount: 1 };}
    if (sql.includes("FROM conversations")) {
      return { rows: [{ id: CONV, revision: 1, application_id: null, title: "t", pinned: false, company_id: null, created_at: "2026-01-02T03:04:05Z" }], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE conversations")) {
      return { rows: [{ id: CONV, revision: 2, application_id: null, title: "t", pinned: false, created_at: "2026-01-02T03:04:05Z", updated_at: NOW.toISOString() }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(res.status, 200);
  const evidence = sqls.filter((sql) => sql.includes("career_evidence"));
  assert.equal(evidence.length, 1);
  assert.match(evidence[0] ?? "", /^UPDATE career_evidence e SET archived = true/);
  assert.match(evidence[0] ?? "", /NOT IN/);
});

const withFetch = (query: Deps["query"]): Deps => ({ ...deps(query), fetch: (async () => new Response("{}")) });

test("a personal message checks consent before usage", async () => {
  resetLimits();
  const sqls: Array<string> = [];
  const res = await handle(post("/api/v1/conversations/" + CONV + "/messages", JSON.stringify({
    text: "hi",
    ai: { provider: "OPENAI", model: "gpt", effort: "LOW" },
  }), { "content-type": "application/json", "idempotency-key": "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeec" }), env(), withFetch(async (sql) => {
    sqls.push(sql);
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem-par" }], rowCount: 1 };}
    if (sql.includes("user_consents")) {return { rows: [{ reference_data: true }], rowCount: 1 };}
    if (sql.includes("co.verified_at")) {return { rows: [{ company_id: null, plan: null, verified_at: null }], rowCount: 1 };}
    if (sql.includes("chat_jobs")) {return { rows: [{ id: "job" }], rowCount: 1 };}
    if (sql.includes("FROM users")) {return { rows: [{ plan: "FREE" }], rowCount: 1 };}
    if (sql.includes("ai_usage")) {return { rows: [{ spent: 0 }], rowCount: 1 };}
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(res.status, 202);
  const consentAt = sqls.findIndex((sql) => sql.includes("user_consents"));
  const usageAt = sqls.findIndex((sql) => sql.includes("ai_usage"));
  assert.ok(consentAt >= 0 && usageAt > consentAt);
});

test("a personal user with no credits and no consent gets CONSENT_REQUIRED", async () => {
  resetLimits();
  const sqls: Array<string> = [];
  const res = await handle(post("/api/v1/conversations/" + CONV + "/messages", JSON.stringify({
    text: "hi",
    ai: { provider: "OPENAI", model: "gpt", effort: "LOW" },
  }), { "content-type": "application/json", "idempotency-key": "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeef" }), env(), deps(async (sql) => {
    sqls.push(sql);
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem-broke" }], rowCount: 1 };}
    if (sql.includes("co.verified_at")) {return { rows: [{ company_id: null, plan: "FREE", verified_at: null }], rowCount: 1 };}
    if (sql.includes("FROM users")) {return { rows: [{ plan: "FREE" }], rowCount: 1 };}
    if (sql.includes("ai_usage")) {return { rows: [{ spent: 1_800_000 }], rowCount: 1 };}
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(res.status, 403);
  assert.equal((await readJson<{ error: { code: string } }>(res)).error.code, "CONSENT_REQUIRED");
  assert.equal(sqls.some((sql) => sql.includes("ai_usage")), false);
});

test("an oversized pdf upload is 413 before the form is parsed", async () => {
  resetLimits();
  const sqls: Array<string> = [];
  const res = await handle(post("/api/v1/conversations/" + CONV + "/attachments", "x", {
    "content-type": "multipart/form-data; boundary=b",
    "content-length": String(21 * 1024 * 1024),
    "idempotency-key": "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeed",
  }), env(), deps(async (sql) => {
    sqls.push(sql);
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem-big" }], rowCount: 1 };}
    if (sql.includes("FROM conversations")) {return { rows: [{ id: CONV, company_id: COMPANY, plan: "ULTRA", verified_at: NOW.toISOString() }], rowCount: 1 };}
    return { rows: [], rowCount: 0 };
  }));
  assert.equal(res.status, 413);
  assert.equal(sqls.some((sql) => sql.includes("INSERT INTO conversation_attachments")), false);
});

const ultraConversation = (sqls: Array<string>, pool: { plan: string | null; used_bytes: number } = { plan: "ULTRA", used_bytes: 0 }) => deps(async (sql) => {
  sqls.push(sql);
  if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
  if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
  if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem-rules" }], rowCount: 1 };}
  if (sql.includes("AS used_bytes")) {return { rows: [pool], rowCount: 1 };}
  if (sql.includes("FROM conversations")) {return { rows: [{ id: CONV, company_id: COMPANY, plan: "ULTRA", verified_at: NOW.toISOString() }], rowCount: 1 };}
  if (sql.includes("INSERT INTO ai_jobs")) {
    return { rows: [{ id: "00000000-0000-4000-8000-0000000000e1", queue: "q:ingest" }], rowCount: 1 };
  }
  return { rows: [], rowCount: 0 };
});

test("a pdf attachment is judged by its bytes, not its declared type", async () => {
  resetLimits();
  const sqls: Array<string> = [];
  const form = new FormData();
  form.append("file", new File(["not a pdf"], "cv.pdf", { type: "application/pdf" }));
  const res = await handle(post("/api/v1/conversations/" + CONV + "/attachments", form), env(), ultraConversation(sqls));
  assert.equal(res.status, 400);
  assert.equal(sqls.some((sql) => sql.includes("INSERT INTO conversation_attachments")), false);
});

const attach = async (pool: { plan: string | null; used_bytes: number }) => {
  resetLimits();
  const sqls: Array<string> = [];
  const form = new FormData();
  form.append("file", new File(["%PDF-1.4"], "cv.pdf", { type: "application/octet-stream" }));
  const res = await handle(post("/api/v1/conversations/" + CONV + "/attachments", form), env({ FILES: new MemoryBucket() }), ultraConversation(sqls, pool));
  return { res, sqls };
};

test("attachments count against the company pool: 5 GiB on a paid plan, 200 MiB without one", async () => {
  const PDF = 8;
  for (const [plan, limit] of [["BASIC", 5 * 2 ** 30], ["ULTRA", 5 * 2 ** 30], [null, 200 << 20]] as const) {
    const fits = await attach({ plan, used_bytes: limit - PDF });
    assert.equal(fits.res.status, 201, String(plan));
    const pool = fits.sqls.find((sql) => sql.includes("AS used_bytes"));
    assert.match(pool ?? "", /FROM companies/);
    assert.doesNotMatch(pool ?? "", /code_attachments|upload_images|FROM sources/, "the company pool is attachments only");
    const over = await attach({ plan, used_bytes: limit - PDF + 1 });
    assert.equal(over.res.status, 413, String(plan));
    const body = await readJson<{ error: { code: string; details: unknown } }>(over.res);
    assert.equal(body.error.code, "STORAGE_QUOTA_EXCEEDED");
    assert.deepEqual(body.error.details, { limitBytes: limit, usedBytes: limit - PDF + 1 });
    assert.equal(over.sqls.some((sql) => sql.includes("INSERT INTO conversation_attachments")), false);
  }
});
