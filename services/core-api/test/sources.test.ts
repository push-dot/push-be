import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { BAD_FORMS } from "../test-support/bad-forms.ts";
import { MemoryBucket } from "../test-support/memory-bucket.ts";
import { recorder, USER as RECORDER_USER } from "../test-support/recorder.ts";

import { handle } from '../src/handler.ts';
import type { CoreEnv, Deps } from '../src/handler.ts';
import type { Row } from "../src/db.ts";
import type { JsonObject } from "../src/json.ts";
import { resetLimits } from "../src/ratelimit.ts";

const readJson = async <T>(res: Response): Promise<T> => {
  const body: T = await res.json();
  return body;
};

const USER = "12345678-1234-5678-1234-567812345678";
const KEY = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const NOW = new Date("2026-10-22T00:00:00Z");
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);

type Call = { sql: string; params: Array<unknown> };

const bare: CoreEnv = { APP_ENV: "production", AI_ORIGIN: "https://ai.example", AI_SHARED_SECRET: "shared" };
const env: CoreEnv = { ...bare, FILES: new MemoryBucket() };

const authRow = {
  id: USER, display_name: "Ada", locale: "ko", plan: "FREE",
  created_at: "2026-01-02T03:04:05Z", token_expires_at: "2099-01-01T00:00:00Z",
};

type PdfAnswer = { readable: boolean; scannedPage: boolean; residentNumber: boolean; kinds?: Array<string>; holdsFiles?: boolean; text: string | null; notRead: string | null };
const READABLE_PDF: PdfAnswer = { readable: true, scannedPage: false, residentNumber: false, text: null, notRead: null };
// What the AI service returns for a scan when the picture reader returns nothing: the check, unchanged.
const READER_SILENT: PdfAnswer = { readable: false, scannedPage: true, residentNumber: false, kinds: [], holdsFiles: false, text: null, notRead: null };
/** The AI service's answer about a PDF; null: it does not answer. */
const pdfCheck = (answer: PdfAnswer | null, asked: Array<Request> = []): typeof fetch => async (input, init) => {
  asked.push(new Request(input, init));
  return answer ? Response.json({ data: answer }) : new Response("bad gateway", { status: 502 });
};

const deps = (seen: Array<Call>): Deps => ({
  now: () => NOW,
  fetch: pdfCheck(READABLE_PDF),
  query: async (sql, params = []) => {
    seen.push({ sql, params });
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem" }], rowCount: 1 };}
    if (sql.includes("count(*)")) {return { rows: [{ n: 0 }], rowCount: 1 };}
    if (sql.includes("INSERT INTO ai_jobs")) {return { rows: [{ id: String(params[0]), queue: String(params[2]) }], rowCount: 1 };}
    return { rows: [], rowCount: 1 };
  },
});

const OTHER = "99999999-9999-4999-8999-999999999999";

const depsFor = (userId: string, seen: Array<Call>): Deps => {
  const base = deps(seen);
  return {
    ...base,
    query: async (sql, params = []) => (sql.includes("access_tokens")
      ? { rows: [{ ...authRow, id: userId }], rowCount: 1 }
      : base.query(sql, params)),
  };
};

const insertedKeys = (seen: Array<Call>): Array<unknown> =>
  seen.flatMap((call) => (call.sql.includes("INSERT INTO sources") ? [call.params[9]] : []));

const upload = (file: File | null, kind: string | null = "RESUME") => {
  const form = new FormData();
  if ((kind !== null && kind !== undefined)) {form.set("kind", kind);}
  if (file) {form.set("file", file);}
  return new Request("https://core.example/api/v1/sources", {
    method: "POST",
    headers: { authorization: "Bearer t", "idempotency-key": KEY },
    body: form,
  });
};

test("a source upload whose body is no readable form is a 400", async () => {
  for (const [name, type, body] of BAD_FORMS) {
    resetLimits();
    const request = new Request("https://core.example/api/v1/sources", {
      method: "POST", headers: { authorization: "Bearer t", "idempotency-key": KEY, "content-type": type }, body,
    });
    const res = await handle(request, env, deps([]));
    assert.equal(res.status, 400, name);
    assert.match(await res.text(), /VALIDATION_ERROR/, name);
  }
});

test("source upload stores the bytes in R2, the key in postgres and enqueues an ingest job", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const bytes = new TextEncoder().encode("hello resume");
  const res = await handle(upload(new File([bytes], "cv.txt", { type: "text/plain" })), env, deps(seen));
  assert.equal(res.status, 201);
  const body = await readJson<{ data: JsonObject }>(res);
  const sha = createHash("sha256").update(bytes).digest("hex");
  assert.deepEqual(Object.keys(body.data), ["id", "fileName", "mimeType", "size", "sha256", "status", "textQuality", "originalRemovedReason", "maskedKinds", "jobId"]);
  assert.equal(body.data.textQuality, "UNREADABLE", "12 characters are too few to read");
  assert.equal(body.data.originalRemovedReason, null);
  assert.equal(body.data.fileName, "cv.txt");
  assert.equal(body.data.mimeType, "text/plain");
  assert.equal(body.data.size, bytes.length);
  assert.equal(body.data.sha256, sha);
  assert.equal(body.data.status, "STORED");
  const insert = seen.find((call) => call.sql.includes("INSERT INTO sources"));
  assert.ok(insert);
  assert.equal(insert.params[0], body.data.id);
  assert.equal(insert.params[6], `db://sources/${body.data.id}`);
  assert.equal(insert.params[9], `sources/${USER}/sha256/${sha}`);
  assert.equal(insert.params[10], "RESUME");
  assert.match(insert.sql, /doc_kind/);
  assert.doesNotMatch(insert.sql, /\bcontent\b/);
  const job = seen.find((call) => call.sql.includes("INSERT INTO ai_jobs"));
  assert.ok(job);
  assert.equal(job.params[0], body.data.jobId);
  assert.equal(job.params[1], "ingest");
  assert.equal(job.params[2], "q:ingest");
  assert.deepEqual(JSON.parse(String(job.params[7])), { sourceId: body.data.id });
  assert.equal(seen.some((call) => call.sql.includes("INSERT INTO credit_reservations")), false);
});

test("one user's identical uploads share one content-hash object", async () => {
  const seen: Array<Call> = [];
  const bucket = new MemoryBucket();
  const bytes = new TextEncoder().encode("same resume");
  for (const name of ["first.txt", "second.txt"]) {
    resetLimits();
    const res = await handle(upload(new File([bytes], name, { type: "text/plain" })), { ...env, FILES: bucket }, deps(seen));
    assert.equal(res.status, 201);
  }
  const key = `sources/${USER}/sha256/${createHash("sha256").update(bytes).digest("hex")}`;
  assert.deepEqual(insertedKeys(seen), [key, key]);
  assert.deepEqual([...bucket.objects.keys()], [key]);
});

test("a text file and its name are stored without a registration number", async () => {
  const seen: Array<Call> = [];
  const bucket = new MemoryBucket();
  resetLimits();
  const res = await handle(upload(new File(["생년 900101-1234567"], "이력서 900101-1234567.txt", { type: "text/plain" })), { ...env, FILES: bucket }, deps(seen));
  assert.equal(res.status, 201);
  const [key] = insertedKeys(seen);
  assert.equal(key, `sources/${USER}/sha256/${createHash("sha256").update("생년 900101-1******").digest("hex")}`);
  assert.doesNotMatch(JSON.stringify(seen), /900101-1234567/);
});

test("another user's identical upload gets a different object key", async () => {
  const seen: Array<Call> = [];
  const bytes = new TextEncoder().encode("same resume");
  resetLimits();
  assert.equal((await handle(upload(new File([bytes], "cv.txt", { type: "text/plain" })), env, deps(seen))).status, 201);
  resetLimits();
  assert.equal((await handle(upload(new File([bytes], "cv.txt", { type: "text/plain" })), env, depsFor(OTHER, seen))).status, 201);
  const sha = createHash("sha256").update(bytes).digest("hex");
  assert.deepEqual(insertedKeys(seen), [`sources/${USER}/sha256/${sha}`, `sources/${OTHER}/sha256/${sha}`]);
});

test("different bytes get different object keys", async () => {
  const seen: Array<Call> = [];
  for (const text of ["first resume", "second resume"]) {
    resetLimits();
    assert.equal((await handle(upload(new File([text], "cv.txt", { type: "text/plain" })), env, deps(seen))).status, 201);
  }
  const [first, second] = insertedKeys(seen);
  assert.notEqual(first, second);
});

test("source upload retries without doc_kind when the column is missing", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const missing = Object.assign(new Error('column "doc_kind" of relation "sources" does not exist'), { code: "42703" });
  const res = await handle(upload(new File(["hello"], "cv.txt", { type: "text/plain" }), "PORTFOLIO"), env, {
    now: () => NOW,
    query: async (sql, params = []) => {
      seen.push({ sql, params });
      if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
      if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
      if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem" }], rowCount: 1 };}
      if (sql.includes("INSERT INTO sources") && sql.includes("doc_kind")) {throw missing;}
      if (sql.includes("INSERT INTO ai_jobs")) {return { rows: [{ id: String(params[0]), queue: String(params[2]) }], rowCount: 1 };}
      return { rows: [], rowCount: 1 };
    },
  });
  assert.equal(res.status, 201);
  const inserts = seen.filter((call) => call.sql.includes("INSERT INTO sources"));
  assert.equal(inserts.length, 2);
  assert.equal(inserts[0].params[10], "PORTFOLIO");
  assert.equal(inserts[1].sql.includes("doc_kind"), false);
  assert.equal(inserts[1].params.length, 10);
});

test("source upload keeps the python validation errors", async () => {
  resetLimits();
  const noKind = await handle(upload(new File(["x"], "a.txt", { type: "text/plain" }), null), env, deps([]));
  assert.equal(noKind.status, 400);
  assert.deepEqual((await readJson<{ error: { details: unknown } }>(noKind)).error.details, { field: "kind" });
  resetLimits();
  const noFile = await handle(upload(null), env, deps([]));
  assert.deepEqual((await readJson<{ error: { details: unknown } }>(noFile)).error.details, { field: "file" });
  resetLimits();
  const image = await handle(upload(new File([PNG], "a.png", { type: "image/png" })), env, deps([]));
  const err = (await readJson<{ error: { code: string; message: string } }>(image)).error;
  assert.equal(image.status, 400);
  assert.equal(err.message, "unsupported file type image/png");
  resetLimits();
  const big = await handle(upload(new File([new Uint8Array((20 << 20) + 1)], "big.pdf", { type: "application/pdf" })), env, deps([]));
  assert.equal(big.status, 413);
  assert.equal((await readJson<{ error: { code: string } }>(big)).error.code, "PAYLOAD_TOO_LARGE");
});

const patchSource = (id: string, body: unknown): Request => {
  return new Request(`https://core.example/api/v1/sources/${id}`, {
    method: "PATCH",
    headers: { authorization: "Bearer t", "content-type": "application/json", "idempotency-key": "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee" },
    body: JSON.stringify(body),
  });
};

{
const NOW = new Date("2026-10-21T00:00:00Z");
const ENV = { APP_ENV: "production" };
const E1 = "e0000000-0000-4000-8000-000000000001";
const E2 = "e0000000-0000-4000-8000-000000000002";
const E3 = "e0000000-0000-4000-8000-000000000003";
const E4 = "e0000000-0000-4000-8000-000000000004";

const path = "/api/v1/sources";
const limit = 20 << 20;
  test(`an upload to ${path} declaring more than the limit is refused with 413`, async () => {
    const { handle } = await import("../src/handler.ts");
    const { calls, query } = recorder();
    const request = new Request("https://core.example" + path, {
      method: "POST",
      headers: {
        authorization: "Bearer t", "idempotency-key": "00000000-0000-4000-8000-000000000001",
        "content-type": "multipart/form-data; boundary=x", "content-length": String(limit + (1 << 20)),
      },
      body: "--x--",
    });
    const res = await handle(request, ENV, { query, now: () => NOW });
    assert.equal(res.status, 413);
    assert.equal(calls.some((c) => c.sql.includes("INSERT INTO upload_images") || c.sql.includes("INSERT INTO sources")), false);
  });

test("deleting a source is one statement that unpins the profile resume instead of cascading the profile away", async () => {
  const { handle } = await import("../src/handler.ts");
  const SRC = "55555555-5555-4555-8555-555555555555";
  const { calls, query } = recorder((sql) => (sql.includes("DELETE FROM sources") ? [{ found: 1, used: 0, deleted: 1 }] : null));
  const res = await handle(new Request(`https://core.example/api/v1/sources/${SRC}`, { method: "DELETE", headers: { authorization: "Bearer t" } }),
    ENV, { query, now: () => NOW });
  assert.equal(res.status, 204);
  const writes = calls.filter((c) => !c.sql.includes("rate_limits") && !c.sql.includes("access_tokens"));
  assert.equal(writes.length, 1);
  assert.match(writes[0].sql, /UPDATE profiles SET resume_source_id = NULL/);
});

test("the source library reads one bounded page from each side and merges them", async () => {
  const { handle } = await import("../src/handler.ts");
  const { calls, query } = recorder((sql, params): Array<Row> | null => {
    const limit = Number(params.at(-1));
    if (sql.includes("FROM sources")) {return [{ id: E1, file_name: "a", mime_type: "text/plain", size: 1, created_at: "2026-10-03T00:00:00Z", doc_kind: "PORTFOLIO" }].slice(0, limit);}
    if (sql.includes("FROM documents")) {
      const docs: Array<Row> = [{ id: E2, title: "d", created_at: "2026-10-04T00:00:00Z", kind: "HUB_PROFILE" }, { id: E3, title: "e", created_at: "2026-10-01T00:00:00Z" }];
      return docs.slice(0, limit);
    }
    return null;
  });
  const res = await handle(new Request("https://core.example/api/v1/sources?limit=2", { headers: { authorization: "Bearer t" } }), ENV, { query, now: () => NOW });
  const body = await readJson<{ data: Array<{ id: string; kind: string | null; textQuality: string }>; page: { hasMore: boolean } }>(res);
  assert.deepEqual(body.data.map((item) => item.id), [E2, E1]);
  assert.deepEqual(body.data.map((item) => item.kind), ["HUB_PROFILE", "PORTFOLIO"]);
  assert.deepEqual(body.data.map((item) => item.textQuality), ["READABLE", "UNKNOWN"]);
  assert.equal(body.page.hasMore, true);
  for (const c of calls.filter((x) => x.sql.includes("FROM sources") || x.sql.includes("FROM documents"))) {assert.match(c.sql, /LIMIT \$2$/);}
});

test("the source library hides markdown files", async () => {
  const { handle } = await import("../src/handler.ts");
  const { query } = recorder((sql) => {
    if (sql.includes("FROM sources")) {return [
      { id: E1, file_name: "05_final_resume.md", mime_type: "text/markdown", size: 1, created_at: "2026-10-05T00:00:00Z" },
      { id: E2, file_name: "김서준_모아페이_백엔드.pdf", mime_type: "application/pdf", size: 2, created_at: "2026-10-04T00:00:00Z" },
      { id: E4, file_name: "notes.txt", mime_type: "text/markdown", size: 4, created_at: "2026-10-02T00:00:00Z" },
    ];}
    if (sql.includes("FROM documents")) {return [
      { id: E3, title: "notes.md", created_at: "2026-10-06T00:00:00Z" },
    ];}
    return null;
  });
  const res = await handle(new Request("https://core.example/api/v1/sources?limit=10", { headers: { authorization: "Bearer t" } }), ENV, { query, now: () => NOW });
  const body = await readJson<{ data: Array<{ fileName: string }> }>(res);
  assert.equal(res.status, 200);
  assert.deepEqual(body.data.map((item) => item.fileName), ["notes.md", "김서준_모아페이_백엔드.pdf"]);
});

test("the source library keeps a Push document with no mime type and drops a markdown source", async () => {
  const { handle } = await import("../src/handler.ts");
  const { query } = recorder((sql) => {
    if (sql.includes("FROM sources")) {return [
      { id: E1, file_name: "05_final_resume.md", mime_type: "text/plain", size: 1, created_at: "2026-10-05T00:00:00Z" },
      { id: E2, file_name: null, mime_type: null, size: 2, created_at: "2026-10-04T00:00:00Z" },
    ];}
    if (sql.includes("FROM documents")) {return [
      { id: E3, title: "Push 이력서", created_at: "2026-10-06T00:00:00Z" },
    ];}
    return null;
  });
  const res = await handle(new Request("https://core.example/api/v1/sources?limit=10", { headers: { authorization: "Bearer t" } }), ENV, { query, now: () => NOW });
  const body = await readJson<{ data: Array<{ id: string }> }>(res);
  assert.equal(res.status, 200);
  assert.deepEqual(body.data.map((item) => item.id), [E3, E2]);
});


test("AI library rows carry the application's company and posting title from one joined query; uploads carry null", async () => {
  const { handle } = await import("../src/handler.ts");
  const { calls, query } = recorder((sql): Array<Row> | null => {
    if (sql.includes("FROM sources")) {return [{ id: E1, file_name: "cv.pdf", mime_type: "application/pdf", size: 2, created_at: "2026-10-04T00:00:00Z" }];}
    if (sql.includes("FROM documents")) {return [
      { id: E2, title: "이력서", created_at: "2026-10-06T00:00:00Z", kind: "RESUME", company: "모아페이", posting_title: "백엔드 엔지니어 (Kotlin·Spring)" },
      { id: E3, title: "자소서", created_at: "2026-10-05T00:00:00Z", kind: "COVER_LETTER" },
    ];}
    return null;
  });
  const res = await handle(new Request("https://core.example/api/v1/sources?limit=10", { headers: { authorization: "Bearer t" } }), ENV, { query, now: () => NOW });
  const body = await readJson<{ data: Array<{ id: string; company: string | null; postingTitle: string | null }> }>(res);
  assert.deepEqual(body.data.map((i) => [i.id, i.company, i.postingTitle]),
    [[E2, "모아페이", "백엔드 엔지니어 (Kotlin·Spring)"], [E3, null, null], [E1, null, null]]);
  const docs = calls.filter((c) => c.sql.includes("FROM documents"));
  assert.equal(docs.length, 1);
  assert.match(docs[0].sql, /FROM documents d LEFT JOIN applications a ON a\.id = d\.application_id WHERE d\.user_id = \$1 AND d\.status <> 'ARCHIVED' ORDER BY d\.created_at DESC, d\.id DESC LIMIT \$2$/);
});

test("renaming a source trims the name, updates only the caller's upload and returns the library item", async () => {
  resetLimits();
  const { handle } = await import("../src/handler.ts");
  const { calls, query } = recorder((sql) => sql.startsWith("UPDATE sources SET file_name") ? [
    { id: E1, file_name: "김서준_이력서.pdf", mime_type: "application/pdf", size: 9, page_count: 2, origin: "UPLOAD", created_at: "2026-10-04T00:00:00Z", doc_kind: "RESUME" },
  ] : null);
  const res = await handle(patchSource(E1, { fileName: "  김서준_이력서.pdf  " }), ENV, { query, now: () => NOW });
  assert.equal(res.status, 200);
  assert.deepEqual((await readJson<{ data: unknown }>(res)).data, {
    id: E1, fileName: "김서준_이력서.pdf", mimeType: "application/pdf", size: 9, pageCount: 2,
    textQuality: "UNKNOWN", originalRemovedReason: null, maskedKinds: [], createdAt: "2026-10-04T00:00:00Z",
    origin: "UPLOAD", kind: "RESUME", company: null, postingTitle: null,
  });
  const update = calls.find((c) => c.sql.startsWith("UPDATE sources SET file_name"))!;
  assert.match(update.sql, /WHERE id = \$1::uuid AND user_id = \$2 RETURNING/);
  assert.deepEqual(update.params, [E1, RECORDER_USER, "김서준_이력서.pdf"]);
});

test("get source returns the stored text quality", async () => {
  resetLimits();
  const { handle } = await import("../src/handler.ts");
  const { query } = recorder((sql) => sql.includes("FROM sources WHERE id") ? [{
    id: E1, file_name: "cv.pdf", mime_type: "application/pdf", size: 9, sha256: "abc",
    status: "STORED", created_at: "2026-10-04T00:00:00Z", text_quality: "READABLE",
  }] : null);
  const res = await handle(new Request(`https://core.example/api/v1/sources/${E1}`, {
    headers: { authorization: "Bearer t" },
  }), ENV, { query, now: () => NOW });
  assert.equal(res.status, 200);
  const body = await readJson<{ data: { textQuality: string } }>(res);
  assert.equal(body.data.textQuality, "READABLE");
});

test("renaming is 404 for an id that is not the caller's upload, including an AI document", async () => {
  resetLimits();
  const { handle } = await import("../src/handler.ts");
  const { calls, query } = recorder();
  const res = await handle(patchSource(E2, { fileName: "x.pdf" }), ENV, { query, now: () => NOW });
  assert.equal(res.status, 404);
  assert.equal(((await readJson<{ error: { code: string } }>(res))).error.code, "NOT_FOUND");
  assert.equal(calls.some((c) => c.sql.includes("documents")), false);
});

test("renaming rejects a missing, blank, non-string or over-200-character name and writes nothing", async () => {
  const { handle } = await import("../src/handler.ts");
  for (const body of [{}, { fileName: "   " }, { fileName: 7 }, { fileName: "a".repeat(201) }]) {
    resetLimits();
    const { calls, query } = recorder();
    const res = await handle(patchSource(E1, body), ENV, { query, now: () => NOW });
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 30));
    const err = (await readJson<{ error: { code: string; details: unknown } }>(res)).error;
    assert.equal(err.code, "VALIDATION_ERROR");
    assert.deepEqual(err.details, { field: "fileName" });
    assert.equal(calls.some((c) => c.sql.startsWith("UPDATE sources")), false);
  }
});
}

test("source content downloads as an attachment with nosniff and no-store", async () => {
  resetLimits();
  const base = deps([]);
  const bucket = new MemoryBucket();
  await bucket.put("sources/u/html", new TextEncoder().encode("<script>1</script>"));
  const query: Deps["query"] = async (sql, params) => sql.includes("FROM sources WHERE id")
    ? { rows: [{ file_name: "page.html", object_key: "sources/u/html" }], rowCount: 1 }
    : base.query(sql, params);
  const res = await handle(new Request("https://core.example/api/v1/sources/f1000000-0000-4000-8000-000000000001/content", {
    headers: { authorization: "Bearer t" },
  }), { ...env, FILES: bucket }, { ...base, query });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/octet-stream");
  assert.equal(res.headers.get("content-disposition"),
    "attachment; filename=\"page.html\"; filename*=UTF-8''page.html");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("cache-control"), "private, no-store");
});

const KIND_URL = "https://core.example/api/v1/sources?kind=RESUME";

const rawUpload = (bytes: Uint8Array<ArrayBuffer> | string, headers: Record<string, string>, url = KIND_URL) =>
  new Request(url, {
    method: "POST",
    headers: { authorization: "Bearer t", "idempotency-key": KEY, ...headers },
    body: bytes,
  });

const stored = (seen: Array<Call>) => seen.find((call) => call.sql.includes("INSERT INTO sources"));

test("a raw body upload stores the same row and answers the same shape as multipart", async () => {
  resetLimits();
  const bytes = new TextEncoder().encode("hello resume");
  const seenRaw: Array<Call> = [];
  const raw = await handle(rawUpload(bytes, { "content-type": "text/plain", "x-file-name": "cv.txt" }), env, deps(seenRaw));
  resetLimits();
  const seenForm: Array<Call> = [];
  const form = await handle(upload(new File([bytes], "cv.txt", { type: "text/plain" })), env, deps(seenForm));
  assert.equal(raw.status, 201);
  const [a, b] = [await readJson<{ data: JsonObject }>(raw), await readJson<{ data: JsonObject }>(form)];
  assert.deepEqual(Object.keys(a.data), Object.keys(b.data));
  const { id: _a, jobId: _j, ...restA } = a.data;
  const { id: _b, jobId: _k, ...restB } = b.data;
  assert.deepEqual(restA, restB);
  const [rowA, rowB] = [stored(seenRaw), stored(seenForm)];
  assert.ok(rowA && rowB);
  assert.deepEqual(rowA.params.slice(1, 6), rowB.params.slice(1, 6));
  assert.match(String(rowA.params[9]), /^sources\//);
  assert.equal(rowA.params[10], "RESUME");
});

test("a CP949 text upload is normalized to UTF-8 before storage", async () => {
  resetLimits();
  const bucket = new MemoryBucket();
  const cp949 = new Uint8Array([0xc0, 0xcc, 0xb7, 0xc2, 0xbc, 0xad, 0x20, 0xc5, 0xd7, 0xbd, 0xba, 0xc6, 0xae]);
  const expected = new TextEncoder().encode("이력서 테스트");
  const seen: Array<Call> = [];
  const res = await handle(
    upload(new File([cp949], "이력서.txt", { type: "text/plain" })),
    { ...env, FILES: bucket },
    deps(seen),
  );
  assert.equal(res.status, 201);
  const body = await readJson<{ data: JsonObject }>(res);
  assert.equal(body.data.mimeType, "text/plain");
  assert.equal(body.data.size, expected.length);
  assert.equal(body.data.sha256, createHash("sha256").update(expected).digest("hex"));
  const insert = stored(seen);
  assert.ok(insert);
  assert.equal(insert.params[4], expected.length);
  const object = bucket.objects.get(String(insert.params[9]));
  assert.ok(object);
  assert.deepEqual(object.bytes, expected);
});

test("an HTML file spoofing a .pdf name is rejected, and NUL binary is not text", async () => {
  const cases: Array<[string, string, Uint8Array<ArrayBuffer>]> = [
    ["fake.pdf", "application/octet-stream", new TextEncoder().encode("<!DOCTYPE html><html><body>fake</body></html>")],
    ["fake.txt", "text/plain", new Uint8Array([0x68, 0x69, 0x00, 0x21])],
  ];
  for (const [name, type, bytes] of cases) {
    resetLimits();
    const seen: Array<Call> = [];
    const res = await handle(upload(new File([bytes], name, { type })), env, deps(seen));
    assert.equal(res.status, 400, name);
    assert.equal(stored(seen), undefined, name);
  }
});

test("a raw upload decodes a percent-encoded NFC Korean file name, with or without the UTF-8'' prefix", async () => {
  const name = "이력서 최종.pdf".normalize("NFC");
  for (const header of [encodeURIComponent(name), "UTF-8''" + encodeURIComponent(name)]) {
    resetLimits();
    const res = await handle(rawUpload("%PDF-1.4 small", { "content-type": "application/pdf", "x-file-name": header }), env, deps([]));
    assert.equal(res.status, 201);
    assert.equal((await readJson<{ data: JsonObject }>(res)).data.fileName, name);
  }
});

test("a raw upload rejects a missing or malformed X-File-Name, a missing kind and an unsupported type", async () => {
  const cases: Array<[Request, string]> = [
    [rawUpload("x", { "content-type": "text/plain" }), "X-File-Name"],
    [rawUpload("x", { "content-type": "text/plain", "x-file-name": "%E0%A4%A" }), "X-File-Name"],
    [rawUpload("x", { "content-type": "text/plain", "x-file-name": "%FF" }), "X-File-Name"],
    [rawUpload("x", { "content-type": "text/plain", "x-file-name": "%0A" }), "X-File-Name"],
    [rawUpload("x", { "content-type": "text/plain", "x-file-name": "caf\u00e9.txt" }), "X-File-Name"],
    [rawUpload("x", { "content-type": "text/plain", "x-file-name": "a.txt" }, "https://core.example/api/v1/sources"), "kind"],
    [rawUpload(PNG, { "content-type": "image/png", "x-file-name": "a.png" }), "file"],
  ];
  for (const [request, field] of cases) {
    resetLimits();
    const seen: Array<Call> = [];
    const res = await handle(request, env, deps(seen));
    assert.equal(res.status, 400);
    assert.deepEqual((await readJson<{ error: { details: unknown } }>(res)).error.details, { field });
    assert.equal(stored(seen), undefined);
  }
});

test("a raw upload accepts exactly 20 MiB and refuses one byte more with the same 413", async () => {
  const limit = 20 << 20;
  resetLimits();
  const seen: Array<Call> = [];
  const pdf = new Uint8Array(limit);
  pdf.set(new TextEncoder().encode("%PDF-1.7"));
  const ok = await handle(rawUpload(pdf, { "content-type": "application/pdf", "x-file-name": "a.pdf" }), env, deps(seen));
  assert.equal(ok.status, 201);
  assert.equal(Number((await readJson<{ data: JsonObject }>(ok)).data.size), limit);
  resetLimits();
  const seenBig: Array<Call> = [];
  const big = await handle(rawUpload(new Uint8Array(limit + 1), { "content-type": "application/pdf", "x-file-name": "a.pdf" }), env, deps(seenBig));
  assert.equal(big.status, 413);
  assert.equal((await readJson<{ error: { code: string } }>(big)).error.code, "PAYLOAD_TOO_LARGE");
  assert.equal(stored(seenBig), undefined);
});

test("a raw upload with no content-length stops reading once past the limit", async () => {
  resetLimits();
  let pulled = 0;
  const chunk = new Uint8Array(1 << 20);
  const body = new ReadableStream<Uint8Array>({
    pull: (controller) => {
      pulled += 1;
      if (pulled > 200) {controller.close();} else {controller.enqueue(chunk);}
    },
  });
  const request = new Request(KIND_URL, {
    method: "POST",
    headers: { authorization: "Bearer t", "idempotency-key": KEY, "content-type": "application/pdf", "x-file-name": "a.pdf" },
    body,
    duplex: "half",
  } as RequestInit);
  const res = await handle(request, env, deps([]));
  assert.equal(res.status, 413);
  assert.ok(pulled < 40);
});

const keyedStore = () => {
  const seen: Array<Call> = [];
  let hash: string | null = null;
  const base = deps(seen);
  const query: Deps["query"] = async (sql, params = []) => {
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {
      seen.push({ sql, params });
      if (hash !== null) {return { rows: [], rowCount: 0 };}
      hash = String(params[4]);
      return { rows: [{ id: "idem" }], rowCount: 1 };
    }
    if (sql.includes("idempotency_keys") && sql.includes("SELECT")) {
      return { rows: [{ id: "idem", request_hash: hash, response_status: 201, response_body: '{"data":{"replayed":true}}', response_headers: {}, created_at: NOW.toISOString() }], rowCount: 1 };
    }
    return base.query(sql, params);
  };
  return { seen, deps: { ...base, query } };
};

test("a raw upload replays on the same key only when body, file name, kind and type all match", async () => {
  const headers = { "content-type": "text/plain", "x-file-name": "a.txt" };
  const variants: Array<[string, () => Request]> = [
    ["same", () => rawUpload("hello", headers)],
    ["file name", () => rawUpload("hello", { ...headers, "x-file-name": "b.txt" })],
    ["kind", () => rawUpload("hello", headers, "https://core.example/api/v1/sources?kind=PORTFOLIO")],
    ["content type", () => rawUpload("hello", { ...headers, "content-type": "text/markdown" })],
    ["body", () => rawUpload("hellp", headers)],
  ];
  for (const [label, again] of variants) {
    resetLimits();
    const store = keyedStore();
    assert.equal((await handle(rawUpload("hello", headers), env, store.deps)).status, 201);
    const res = await handle(again(), env, store.deps);
    if (label === "same") {
      assert.equal(res.status, 201, label);
      assert.deepEqual(await readJson(res), { data: { replayed: true } });
    } else {
      assert.equal(res.status, 409, label);
      assert.equal((await readJson<{ error: { code: string } }>(res)).error.code, "IDEMPOTENCY_CONFLICT");
    }
  }
});

test("a raw upload ignores MIME parameters and case, like multipart", async () => {
  for (const type of ["Text/Plain; charset=UTF-8", "text/plain;charset=utf-8"]) {
    resetLimits();
    const raw = await handle(rawUpload("x", { "content-type": type, "x-file-name": "a.txt" }), env, deps([]));
    assert.equal(raw.status, 201);
    assert.equal((await readJson<{ data: JsonObject }>(raw)).data.mimeType, "text/plain");
  }
  resetLimits();
  const form = await handle(upload(new File(["x"], "a.txt", { type: "Text/Plain; charset=UTF-8" })), env, deps([]));
  assert.equal(form.status, 201);
  assert.equal((await readJson<{ data: JsonObject }>(form)).data.mimeType, "text/plain");
});

const sendNamed = (name: string) => handle(rawUpload("x", { "content-type": "text/plain", "x-file-name": encodeURIComponent(name) }), env, deps([]));

test("a raw upload file name is capped at 200 characters after decoding", async () => {
  resetLimits();
  assert.equal((await sendNamed("가".repeat(200))).status, 201);
  resetLimits();
  const res = await sendNamed("가".repeat(201));
  assert.equal(res.status, 400);
  assert.deepEqual((await readJson<{ error: { details: unknown } }>(res)).error.details, { field: "X-File-Name" });
});

test("a raw upload replays across file name encodings and MIME parameters of the same request", async () => {
  const name = encodeURIComponent("이력서.txt");
  resetLimits();
  const store = keyedStore();
  assert.equal((await handle(rawUpload("hello", { "content-type": "text/plain", "x-file-name": name }), env, store.deps)).status, 201);
  const res = await handle(rawUpload("hello", { "content-type": "Text/Plain; charset=utf-8", "x-file-name": "UTF-8''" + name }), env, store.deps);
  assert.equal(res.status, 201);
  assert.deepEqual(await readJson(res), { data: { replayed: true } });
});

test("an upload puts the bytes in R2 and the row keeps only the key", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const bucket = new MemoryBucket();
  const bytes = new TextEncoder().encode("hello resume");
  const res = await handle(upload(new File([bytes], "cv.txt", { type: "text/plain" })), { ...env, FILES: bucket }, deps(seen));
  assert.equal(res.status, 201);
  const key = `sources/${USER}/sha256/${createHash("sha256").update(bytes).digest("hex")}`;
  assert.deepEqual([...bucket.objects.keys()], [key]);
  assert.equal(bucket.objects.get(key)?.contentType, "text/plain");
  assert.deepEqual(bucket.objects.get(key)?.bytes, bytes);
  const insert = seen.find((call) => call.sql.includes("INSERT INTO sources"));
  assert.equal(insert?.params[9], key);
});

test("without the FILES bucket an upload is 503 NOT_CONFIGURED and writes no row", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(upload(new File(["hello"], "cv.txt", { type: "text/plain" })), bare, deps(seen));
  assert.equal(res.status, 503);
  assert.equal((await readJson<{ error: { code: string } }>(res)).error.code, "NOT_CONFIGURED");
  assert.equal(seen.some((call) => call.sql.includes("INSERT INTO sources")), false);
});

test("a failed insert queues the object for the reference-checked purge instead of deleting it", async () => {
  resetLimits();
  const bucket = new MemoryBucket();
  const seen: Array<Call> = [];
  const base = deps(seen);
  const failing: Deps = { ...base, query: async (sql, params) => {
    if (sql.includes("INSERT INTO sources")) {throw new Error("db down");}
    return base.query(sql, params);
  } };
  const bytes = new TextEncoder().encode("x");
  const res = await handle(upload(new File([bytes], "cv.txt", { type: "text/plain" })), { ...env, FILES: bucket }, failing);
  assert.equal(res.status, 500);
  const key = `sources/${USER}/sha256/${createHash("sha256").update(bytes).digest("hex")}`;
  assert.deepEqual(bucket.deleted, []);
  assert.equal(bucket.objects.has(key), true);
  const queued = seen.find((call) => call.sql.includes("INSERT INTO file_purges"));
  assert.ok(queued);
  assert.deepEqual(queued.params, [key]);
});

const contentRequest = (id: string): Request => new Request(`https://core.example/api/v1/sources/${id}/content`, { headers: { authorization: "Bearer t" } });

const contentDeps = (row: Row): Deps => {
  const base = deps([]);
  return { ...base, query: async (sql, params) => (sql.startsWith("SELECT file_name, object_key") ? { rows: [row], rowCount: 1 } : base.query(sql, params)) };
};

test("source content reads an R2 object when the row has a key", async () => {
  resetLimits();
  const bucket = new MemoryBucket();
  await bucket.put("sources/u/1", new TextEncoder().encode("from r2"));
  const res = await handle(contentRequest(KEY), { ...env, FILES: bucket }, contentDeps({ mime_type: "text/plain", object_key: "sources/u/1" }));
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "from r2");
});

test("source content is 404 for a row without a key: postgres keeps no bytes", async () => {
  resetLimits();
  const res = await handle(contentRequest(KEY), { ...env, FILES: new MemoryBucket() }, contentDeps({ mime_type: "text/plain", object_key: null }));
  assert.equal(res.status, 404);
});

test("source content is 404 when the object is gone and 503 when no bucket is bound", async () => {
  resetLimits();
  const row = { mime_type: "text/plain", object_key: "sources/u/missing" };
  assert.equal((await handle(contentRequest(KEY), { ...env, FILES: new MemoryBucket() }, contentDeps(row))).status, 404);
  resetLimits();
  assert.equal((await handle(contentRequest(KEY), bare, contentDeps(row))).status, 503);
});

test("a source's type comes from its bytes: a PDF sent as octet-stream is stored as a PDF", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(rawUpload(new TextEncoder().encode("%PDF-1.7 cv"), { "content-type": "application/octet-stream", "x-file-name": "cv" }), env, deps(seen));
  assert.equal(res.status, 201);
  assert.equal((await readJson<{ data: JsonObject }>(res)).data.mimeType, "application/pdf");
  assert.equal(stored(seen)?.params[3], "application/pdf");
});

const PDF_BYTES = new TextEncoder().encode("%PDF-1.7 a made-up scan");
const SCAN_TEXT = "경력증명서\n\n백엔드 개발자로 결제 서버를 다섯 해 동안 운영했어요.";
// A made-up number: 1 January 1990.
const NUMBER = "900101-1234567";
const SCAN = { kind: "RESUME", textSource: "DEVICE", text: SCAN_TEXT, fileName: "경력증명서.pdf", pageCount: "2", residentNumberFound: "false" };

type Uploaded = { status: number; body: { data?: JsonObject; error?: { code: string; details: JsonObject } }; seen: Array<Call>; bucket: MemoryBucket; asked: Array<Request> };

const send = async (request: Request, check: PdfAnswer | null = READABLE_PDF): Promise<Uploaded> => {
  resetLimits();
  const [seen, bucket, asked] = [new Array<Call>(), new MemoryBucket(), new Array<Request>()];
  const res = await handle(request, { ...env, FILES: bucket }, { ...deps(seen), fetch: pdfCheck(check, asked) });
  return { status: res.status, body: await readJson(res), seen, bucket, asked };
};

const scan = (fields: Record<string, string | undefined> = {}, file: Uint8Array<ArrayBuffer> | null = PDF_BYTES): Request => {
  const form = new FormData();
  for (const [name, value] of Object.entries({ ...SCAN, ...fields })) {if (value !== undefined) {form.set(name, value);}}
  if (file) {form.set("file", new File([file], "scan.pdf", { type: "application/pdf" }));}
  return new Request("https://core.example/api/v1/sources", { method: "POST", headers: { authorization: "Bearer t", "idempotency-key": KEY }, body: form });
};

const nothingStored = (out: Uploaded): void => {
  assert.equal(stored(out.seen), undefined);
  assert.equal(out.bucket.objects.size, 0);
  assert.equal(out.seen.some((call) => call.sql.includes("INSERT INTO ai_jobs")), false);
};

const pdfUpload = (): Request => rawUpload(PDF_BYTES, { "content-type": "application/pdf", "x-file-name": "cv.pdf" });

test("a PDF without readable text is refused and nothing is stored", async () => {
  const out = await send(pdfUpload(), { ...READABLE_PDF, readable: false, scannedPage: true });
  assert.equal(out.status, 422);
  assert.equal(out.body.error?.code, "UNREADABLE_SOURCE");
  assert.deepEqual(out.body.error?.details, { field: "file", textQuality: "UNREADABLE", reason: "SCANNED_PAGE" });
  nothingStored(out);
});

test("a PDF with a scanned page is refused; the check goes only to the AI service of Push", async () => {
  const out = await send(pdfUpload(), { ...READABLE_PDF, scannedPage: true });
  assert.equal(out.status, 422);
  assert.deepEqual(out.asked.map((request) => request.url), ["https://ai.example/internal/pdf/check"]);
  assert.equal(out.asked[0]?.headers.get("x-push-ai-secret"), "shared");
});

test("a PDF that cannot be checked is 503 and nothing is stored", async () => {
  const out = await send(pdfUpload(), null);
  assert.equal(out.status, 503);
  assert.equal(out.body.error?.code, "TEMPORARILY_UNAVAILABLE");
  nothingStored(out);
});

test("a phone scan is accepted with the date empty, with a reader answer, and when the reader did not answer", async () => {
  const masked = `${SCAN_TEXT}\n900101-1******`;
  const states: Array<[string, string, PdfAnswer]> = [
    ["empty", "", READABLE_PDF],
    ["answers", "2020-01-01", READABLE_PDF],
    ["silent", "2020-01-01", READER_SILENT],
  ];
  for (const [name, from, answer] of states) {
    for (const request of [scan(), scan({ residentNumberFound: "true", text: masked })]) {
      resetLimits();
      const [seen, bucket] = [new Array<Call>(), new MemoryBucket()];
      const res = await handle(request, { ...env, FILES: bucket, PICTURE_READER_FROM: from }, { ...deps(seen), fetch: pdfCheck(answer) });
      assert.equal(res.status, 201, name);
    }
  }
});

test("a phone scan without a number and no answer from the AI service is 503 and nothing is stored", async () => {
  const out = await send(scan(), null);
  assert.equal(out.status, 503);
  assert.equal(out.body.error?.code, "TEMPORARILY_UNAVAILABLE");
  nothingStored(out);
});

test("a scan the phone read is stored with its text and is readable at once", async () => {
  const out = await send(scan());
  assert.equal(out.status, 201);
  assert.equal(out.body.data?.textQuality, "READABLE");
  assert.equal(out.body.data?.originalRemovedReason, null);
  assert.equal(out.body.data?.mimeType, "application/pdf");
  assert.equal(out.body.data?.fileName, "경력증명서.pdf");
  assert.deepEqual(stored(out.seen)?.params.slice(10), ["RESUME", "READABLE", SCAN_TEXT, 2, null, "[]"]);
  assert.deepEqual([...out.bucket.objects.values()].map((item) => item.bytes), [PDF_BYTES]);
});

test("a number found by the phone, in the text or in the PDF leaves only the masked text", async () => {
  const masked = `${SCAN_TEXT}\n900101-1******`;
  const cases: Array<[Request, PdfAnswer, string]> = [
    // A file sent along is not kept.
    [scan({ residentNumberFound: "true", text: masked }), READABLE_PDF, masked],
    [scan({ residentNumberFound: "true", text: masked }, null), READABLE_PDF, masked],
    [scan({ text: `${SCAN_TEXT}\n${NUMBER}` }), READABLE_PDF, masked],
    [scan(), { ...READABLE_PDF, residentNumber: true, text: "x" }, SCAN_TEXT],
  ];
  for (const [request, check, text] of cases) {
    const out = await send(request, check);
    assert.equal(out.status, 201);
    assert.equal(out.body.data?.mimeType, "text/plain");
    assert.equal(out.body.data?.fileName, "경력증명서.txt");
    assert.equal(out.body.data?.textQuality, "READABLE");
    assert.equal(out.body.data?.originalRemovedReason, "RESIDENT_NUMBER");
    assert.deepEqual(stored(out.seen)?.params.slice(10), ["RESUME", "READABLE", null, null, "RESIDENT_NUMBER", '["RESIDENT_NUMBER"]']);
    assert.deepEqual([...out.bucket.objects.values()].map((item) => new TextDecoder().decode(item.bytes)), [text]);
  }
});

test("text of a scan that says nothing is refused and nothing is stored", async () => {
  for (const text of ["짧은 글", "\uFFFD".repeat(40), "\u0001".repeat(40)]) {
    const out = await send(scan({ text }));
    assert.equal(out.status, 422);
    assert.equal(out.body.error?.code, "UNREADABLE_SOURCE");
    assert.deepEqual(out.body.error?.details, { field: "text", textQuality: "UNREADABLE" });
    nothingStored(out);
  }
});

test("a scan upload names the field that is missing or wrong", async () => {
  const cases: Array<[string, Request]> = [
    ["textSource", scan({ textSource: "SERVER" })],
    ["text", scan({ text: undefined })],
    ["text", scan({ text: "가".repeat(100_001) })],
    ["fileName", scan({ fileName: undefined })],
    ["fileName", scan({ fileName: "가".repeat(201) })],
    ["pageCount", scan({ pageCount: "21" })],
    ["pageCount", scan({ pageCount: "1.5" })],
    ["residentNumberFound", scan({ residentNumberFound: "yes" })],
    ["file", scan({}, null)],
    ["file", scan({}, new TextEncoder().encode("no pdf"))],
  ];
  for (const [field, request] of cases) {
    const out = await send(request);
    assert.equal(out.status, 400, field);
    assert.equal(out.body.error?.code, "VALIDATION_ERROR");
    assert.equal(out.body.error?.details.field, field);
    nothingStored(out);
  }
});

test("the longest text of a scan fits next to a file at the size limit", async () => {
  const pdf = new Uint8Array(20 << 20);
  pdf.set(PDF_BYTES);
  assert.equal((await send(scan({ text: "가".repeat(100_000) }, pdf))).status, 201);
});

const DOCX_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const PLAIN = "경력 소개와 프로젝트 설명을 적은 글입니다";

const namedRaw = (name: string, type: string, body: string) => new Request("https://core.example/api/v1/sources?kind=RESUME", {
  method: "POST",
  headers: { authorization: "Bearer t", "idempotency-key": KEY, "content-type": type, "x-file-name": name },
  body,
});

test("a text file that calls itself PDF or Word is refused and nothing is stored", async () => {
  const claims: Array<[string, string]> = [["cv.pdf", "text/plain"], ["CV.PDF", "text/plain"], ["cv.docx", "text/markdown"], ["cv.doc", "text/plain"], ["cv", "application/pdf"], ["cv", "application/msword"], ["cv", DOCX_TYPE]];
  for (const [name, type] of claims) {
    for (const request of [upload(new File([PLAIN], name, { type })), namedRaw(name, type, PLAIN)]) {
      resetLimits();
      const seen: Array<Call> = [];
      const bucket = new MemoryBucket();
      const res = await handle(request, { ...env, FILES: bucket }, deps(seen));
      assert.equal(res.status, 422, `${name} ${type}`);
      const { error } = await readJson<{ error: { code: string; details: { field: string } } }>(res);
      assert.deepEqual([error.code, error.details.field], ["UNREADABLE_SOURCE", "file"]);
      assert.deepEqual(insertedKeys(seen), []);
      assert.equal(bucket.objects.size, 0);
    }
  }
});

test("a text file and a PDF with a text name are still accepted", async () => {
  const kept: Array<[string, string, string]> = [["cv.txt", "", PLAIN], ["cv.md", "", PLAIN], ["cv.txt", "text/plain", "%PDF-1.4 small"], ["cv.pdf.txt", "text/plain", PLAIN]];
  for (const [name, type, body] of kept) {
    for (const request of [upload(new File([body], name, { type })), namedRaw(name, type, body)]) {
      resetLimits();
      assert.equal((await handle(request, { ...env, FILES: new MemoryBucket() }, deps([]))).status, 201, `${name} ${type}`);
    }
  }
});
