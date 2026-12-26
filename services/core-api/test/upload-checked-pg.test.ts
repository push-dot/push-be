// Nothing is stored that nobody has looked at: every upload path, with real sessions on a migrated Postgres
// (BILLING_PG_URL). The AI service is faked; the bucket records every put. The numbers are made up.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { handle } from "../src/handler.ts";
import { TERMS_VERSION } from "../src/terms-versions.ts";
import { isJsonObject } from "../src/json.ts";
import type { JsonObject } from "../src/json.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { MemoryBucket } from "../test-support/memory-bucket.ts";
import { liveApi } from "../test-support/live-api.ts";
import type { LiveApi } from "../test-support/live-api.ts";
import { CLEAN, checkResponse } from "../test-support/upload-check.ts";
import type { CheckAnswer } from "../test-support/upload-check.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };

const NUMBER = "900101-1234567";
const TEXT = "Backend engineer with five years of payment systems";
const MASKED = `${TEXT} 900101-1******`;
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

class RecordingBucket extends MemoryBucket {
  readonly puts: Array<string> = [];

  override put(key: string, value: Uint8Array, options?: { httpMetadata?: { contentType?: string } }): Promise<object | null> {
    this.puts.push(new TextDecoder().decode(value));
    return super.put(key, value, options);
  }
}

const FOUND: CheckAnswer = { ...CLEAN, residentNumber: true, text: MASKED };

let api: LiveApi;
before(async () => { if (URL_) {api = await liveApi(URL_, { APP_ENV: "production" });} });
after(async () => { await api?.pg.close(); });

const person = async (employer = false): Promise<{ id: string; token: string }> => {
  const id = randomUUID();
  await api.run("INSERT INTO users (id, provider, provider_subject, display_name, is_employer, phone) VALUES ($1,'test',$2,'p',$3,$4)",
    [id, id, employer, "+8210" + String(Math.floor(Math.random() * 1e8)).padStart(8, "0")]);
  await api.run("INSERT INTO user_consents (user_id, reference_data, terms_version, age14_at, service_terms_at, privacy_at) VALUES ($1, false, $2, now(), now(), now())", [id, TERMS_VERSION]);
  return { id, token: (await api.session(id)).access };
};

/** One request. answer null: the AI service is down. */
const send = async (method: string, path: string, token: string, { bucket, answer = CLEAN, body, key = randomUUID(), language = "ko", asked = [] as Array<string> }:
  { bucket: MemoryBucket; answer?: CheckAnswer | null; body?: FormData | JsonObject; key?: string; language?: string; asked?: Array<string> }) => {
  resetLimits();
  const headers = new Headers({ authorization: `Bearer ${token}`, "accept-language": language });
  if (method !== "GET") {headers.set("idempotency-key", key);}
  if (body && !(body instanceof FormData)) {headers.set("content-type", "application/json");}
  const res = await handle(new Request("https://core.example/api/v1" + path, {
    method, headers, body: body instanceof FormData ? body : body && JSON.stringify(body),
  }), { APP_ENV: "production", AI_ORIGIN: "https://ai.example", FILES: bucket }, {
    query: (sql, params) => (sql.includes("rate_limits") ? Promise.resolve({ rows: [{ hits: 1 }], rowCount: 1 }) : api.pg.query(sql, params)),
    transaction: api.pg.transaction,
    fetch: async (input) => {
      asked.push(String(input));
      return answer ? checkResponse(answer) : new Response("bad gateway", { status: 502 });
    },
  });
  const bytes = await res.text();
  const parsed: unknown = res.headers.get("content-type")?.startsWith("application/json") ? JSON.parse(bytes) : {};
  const json = isJsonObject(parsed) ? parsed : {};
  const error = isJsonObject(json.error) ? json.error : {};
  return {
    status: res.status, data: isJsonObject(json.data) ? json.data : {}, code: error.code, message: String(error.message ?? ""),
    details: isJsonObject(error.details) ? error.details : {}, bytes,
  };
};

const form = (content: string, name: string, type: string, fields: Record<string, string> = { kind: "RESUME" }): FormData => {
  const out = new FormData();
  for (const [field, value] of Object.entries(fields)) {out.set(field, value);}
  out.set("file", new File([content], name, { type }));
  return out;
};

const readPdf = () => form("%PDF-1.7 x", "a.pdf", "application/pdf");
const phoneScan = () => form("%PDF-1.7 x", "a.pdf", "application/pdf",
  { kind: "RESUME", textSource: "DEVICE", text: TEXT, fileName: "a.pdf", pageCount: "1", residentNumberFound: "false" });

const rowsOf = (user: string) => api.run(
  "SELECT file_name, mime_type, text_quality, original_removed FROM sources WHERE user_id = $1 ORDER BY created_at", [user]);
const jobsOf = async (user: string) => (await api.run("SELECT 1 FROM ai_jobs WHERE user_id = $1", [user])).length;

const UPLOADS = [
  { kind: "PDF", content: `%PDF-1.7 ${NUMBER}`, name: `cv ${NUMBER}.pdf`, type: "application/pdf", route: "pdf" },
  { kind: "DOCX body", content: `PK\u0003\u0004 word/document.xml <w:t>${NUMBER}</w:t>`, name: `cv ${NUMBER}.docx`, type: DOCX, route: "docx" },
  { kind: "DOCX header", content: `PK\u0003\u0004 word/document.xml word/header1.xml <w:t>${NUMBER}</w:t>`, name: `cv ${NUMBER}.docx`, type: DOCX, route: "docx" },
  { kind: "txt", content: `${TEXT} ${NUMBER}`, name: `cv ${NUMBER}.txt`, type: "text/plain", route: null },
];

for (const upload of UPLOADS) {
  test(`a ${upload.kind} with a number never reaches the bucket with it`, skip, async () => {
    const { id, token } = await person();
    const [bucket, asked] = [new RecordingBucket(), [] as Array<string>];
    const out = await send("POST", "/sources", token, { bucket, answer: FOUND, asked, body: form(upload.content, upload.name, upload.type) });
    assert.equal(out.status, 201, out.message);
    assert.deepEqual(asked, upload.route ? [`https://ai.example/internal/${upload.route}/check`] : []);
    assert.equal(bucket.puts.length, 1);
    assert.ok(!bucket.puts.join().includes(NUMBER));
    assert.ok(bucket.puts[0]?.includes("900101-1******"));
    const removed = upload.route ? "RESIDENT_NUMBER" : null;
    assert.deepEqual([out.data.textQuality, out.data.originalRemovedReason, out.data.mimeType], ["READABLE", removed, "text/plain"]);
    assert.ok(!String(out.data.fileName).includes(NUMBER));
    const [row] = await rowsOf(id);
    assert.deepEqual([row?.text_quality, row?.original_removed], ["READABLE", removed]);
    assert.ok(String(row?.file_name).endsWith(".txt") && !String(row?.file_name).includes(NUMBER));
  });
}

for (const upload of UPLOADS.filter((item) => item.route)) {
  test(`a ${upload.kind} with the AI service down is a 503 with nothing stored, and works when sent again`, skip, async () => {
    const { id, token } = await person();
    const [bucket, key] = [new RecordingBucket(), randomUUID()];
    const down = await send("POST", "/sources", token, { bucket, key, answer: null, body: form(upload.content, upload.name, upload.type) });
    assert.deepEqual([down.status, down.code], [503, "TEMPORARILY_UNAVAILABLE"]);
    assert.deepEqual([bucket.puts.length, (await rowsOf(id)).length, await jobsOf(id)], [0, 0, 0]);
    const again = await send("POST", "/sources", token, { bucket, key, body: form(upload.content, upload.name, upload.type) });
    assert.equal(again.status, 201, again.message);
    assert.deepEqual([bucket.puts.length, (await rowsOf(id)).length, await jobsOf(id)], [1, 1, 1]);
  });
}

test("a file without readable text, or one not read whole, is stored on no upload path", skip, async () => {
  const { id, token } = await person();
  const bucket = new RecordingBucket();
  const unreadable = await send("POST", "/sources", token, { bucket, answer: { ...CLEAN, readable: false }, body: readPdf() });
  assert.deepEqual([unreadable.status, unreadable.code, unreadable.details.reason], [422, "UNREADABLE_SOURCE", undefined]);
  for (const [reason, ko, en] of [["LOCKED_OR_DAMAGED", "암호를 풀고", "without a password"], ["TOO_LONG", "나눠서", "Split it"]] as const) {
    const answer = { ...CLEAN, readable: false, notRead: reason };
    for (const body of [readPdf, phoneScan]) {
      const out = await send("POST", "/sources", token, { bucket, answer, body: body() });
      assert.deepEqual([out.status, out.code, out.details.reason], [422, "UNREADABLE_SOURCE", reason]);
      assert.ok(out.message.includes(ko), out.message);
    }
    const english = await send("POST", "/sources", token, { bucket, answer, language: "en", body: readPdf() });
    assert.ok(english.message.includes(en), english.message);
  }
  assert.deepEqual([bucket.puts.length, (await rowsOf(id)).length], [0, 0]);
  // A scan the phone read has no text of its own and was read whole: it stays accepted.
  const scan = await send("POST", "/sources", token, { bucket, answer: { ...CLEAN, readable: false, scannedPage: true }, body: phoneScan() });
  assert.equal(scan.status, 201, scan.message);
});

test("a document with one scanned page among text pages is refused; the phone, which read its scan, is not", skip, async () => {
  const { id, token } = await person();
  const bucket = new RecordingBucket();
  const answer = { ...CLEAN, scannedPage: true };
  for (const [language, said] of [["ko", "그림으로만 된 페이지"], ["en", "picture that nobody could read"]] as const) {
    const out = await send("POST", "/sources", token, { bucket, answer, language, body: readPdf() });
    assert.deepEqual([out.status, out.code, out.details.reason], [422, "UNREADABLE_SOURCE", "SCANNED_PAGE"]);
    assert.ok(out.message.includes(said), out.message);
  }
  assert.deepEqual([bucket.puts.length, (await rowsOf(id)).length, await jobsOf(id)], [0, 0, 0]);
  const phone = await send("POST", "/sources", token, { bucket, answer, body: phoneScan() });
  assert.equal(phone.status, 201, phone.message);
});

test("a company attachment is checked like every upload", skip, async () => {
  const boss = await person(true);
  const [company, conversation] = [randomUUID(), randomUUID()];
  await api.run("INSERT INTO companies (id, name, verified_at, plan) VALUES ($1,'co',now(),'ULTRA')", [company]);
  await api.run("INSERT INTO company_members (company_id, user_id, role, created_at) VALUES ($1,$2,'ADMIN',now())", [company, boss.id]);
  await api.run("INSERT INTO conversations (id, user_id, title, company_id) VALUES ($1,$2,'t',$3)", [conversation, boss.id, company]);
  const bucket = new RecordingBucket();
  const attach = (answer: CheckAnswer | null, key?: string) => send("POST", `/conversations/${conversation}/attachments`, boss.token,
    { bucket, answer, key, body: form(`%PDF-1.7 ${NUMBER}`, `cv ${NUMBER}.pdf`, "application/pdf") });
  const stored = () => api.run("SELECT file_name, mime_type, size FROM conversation_attachments WHERE conversation_id = $1", [conversation]);

  for (const answer of [{ ...CLEAN, scannedPage: true }, { ...CLEAN, readable: false }, { ...CLEAN, readable: false, notRead: "TOO_LONG" }]) {
    const out = await attach(answer);
    assert.deepEqual([out.status, out.code], [422, "UNREADABLE_SOURCE"]);
  }
  const key = randomUUID();
  assert.equal((await attach(null, key)).status, 503);
  assert.deepEqual([bucket.puts.length, (await stored()).length], [0, 0]);

  const out = await attach(FOUND, key);
  assert.equal(out.status, 201, out.message);
  assert.deepEqual([out.data.mimeType, out.data.originalRemovedReason, out.data.size], ["text/plain", "RESIDENT_NUMBER", MASKED.length]);
  assert.ok(!String(out.data.fileName).includes(NUMBER));
  assert.ok(String(out.data.fileName).endsWith(".txt"));
  assert.ok(!bucket.puts.join().includes(NUMBER));
  const [row] = await stored();
  assert.deepEqual([row?.mime_type, Number(row?.size), row?.file_name], ["text/plain", MASKED.length, out.data.fileName]);

  const held = await attach(HOLDING);
  assert.deepEqual([held.data.mimeType, held.data.originalRemovedReason, held.data.maskedKinds], ["text/plain", "HOLDS_FILES", []]);

  // Without a number in the file, a number in the name is masked in the answer too.
  const clean = await attach(CLEAN);
  assert.deepEqual([clean.data.mimeType, clean.data.originalRemovedReason], ["application/pdf", null]);
  assert.ok(!String(clean.data.fileName).includes(NUMBER));
});

const HOLDING: CheckAnswer = { ...CLEAN, holdsFiles: true, text: TEXT };

test("a file with another file inside is kept as its text alone on every upload path, and is not sent", skip, async () => {
  const { id, token } = await person();
  const bucket = new RecordingBucket();
  for (const body of [readPdf, () => form("PK\u0003\u0004 word/document.xml", "a.docx", DOCX), phoneScan]) {
    const out = await send("POST", "/sources", token, { bucket, answer: HOLDING, body: body() });
    assert.equal(out.status, 201, out.message);
    assert.deepEqual([out.data.mimeType, out.data.originalRemovedReason, out.data.maskedKinds], ["text/plain", "HOLDS_FILES", []]);
  }
  assert.ok(bucket.puts.every((put) => put === TEXT));
  assert.deepEqual((await rowsOf(id)).map((row) => row.original_removed), ["HOLDS_FILES", "HOLDS_FILES", "HOLDS_FILES"]);
  const numbered = await send("POST", "/sources", token, { bucket, answer: { ...FOUND, holdsFiles: true }, body: readPdf() });
  assert.deepEqual([numbered.data.originalRemovedReason, numbered.data.maskedKinds], ["RESIDENT_NUMBER", ["RESIDENT_NUMBER"]]);
  const textless = await send("POST", "/sources", token, { bucket, answer: { ...HOLDING, text: null }, body: readPdf() });
  assert.equal(textless.status, 503);

  const [posting, company] = [randomUUID(), randomUUID()];
  await api.run("INSERT INTO companies (id, name, verified_at) VALUES ($1,'co',now())", [company]);
  await api.run("INSERT INTO job_postings (id, company, title, job_category, career_min, location, employment_type, description, company_id, status) VALUES ($1,'co',$2,'dev',0,'Seoul','full_time','d',$3,'OPEN')", [posting, "p-" + posting, company]);
  await api.run("UPDATE users SET contact_email = $2, contact_email_verified_at = now() WHERE id = $1", [id, `${id}@example.com`]);
  const [held] = await api.run("SELECT id FROM sources WHERE user_id = $1 AND original_removed = 'HOLDS_FILES' LIMIT 1", [id]);
  const applied = await send("POST", `/postings/${posting}/apply`, token, { bucket, body: { sourceIds: [String(held?.id)], documentIds: [] } });
  assert.deepEqual([applied.status, applied.code], [409, "FILE_ORIGINAL_REMOVED"]);
  assert.ok(applied.message.includes("다른 파일"), applied.message);
});

test("an upload nobody has looked at is not downloaded or sent, however old; a new name is masked", skip, async () => {
  const { id, token } = await person();
  const bucket = new RecordingBucket();
  const source = async (mime: string) => {
    const [sourceId, key] = [randomUUID(), "sources/" + randomUUID()];
    await bucket.put(key, new TextEncoder().encode("old"));
    await api.run("INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, status, object_key, created_at) VALUES ($1,$2,'a',$3,3,'x',$4,'STORED',$4, now() - interval '1 year')",
      [sourceId, id, mime, key]);
    return sourceId;
  };
  for (const mime of ["application/pdf", DOCX]) {
    const out = await send("GET", `/sources/${await source(mime)}/content`, token, { bucket, language: "en" });
    assert.deepEqual([out.status, out.code], [409, "FILE_NOT_CHECKED"]);
    assert.ok(out.message.includes("still checking"), out.message);
  }
  const text = await source("text/plain");
  assert.equal((await send("GET", `/sources/${text}/content`, token, { bucket })).bytes, "old");

  const [posting, company] = [randomUUID(), randomUUID()];
  await api.run("INSERT INTO companies (id, name, verified_at) VALUES ($1,'co',now())", [company]);
  await api.run("INSERT INTO job_postings (id, company, title, job_category, career_min, location, employment_type, description, company_id, status) VALUES ($1,'co',$2,'dev',0,'Seoul','full_time','d',$3,'OPEN')", [posting, "p-" + posting, company]);
  await api.run("UPDATE users SET contact_email = $2, contact_email_verified_at = now() WHERE id = $1", [id, `${id}@example.com`]);
  const applied = await send("POST", `/postings/${posting}/apply`, token, { bucket, body: { sourceIds: [text], documentIds: [] } });
  assert.deepEqual([applied.status, applied.code], [409, "FILE_NOT_CHECKED"]);

  const renamed = await send("PATCH", `/sources/${text}`, token, { bucket, body: { fileName: `me ${NUMBER}.txt` } });
  assert.equal(renamed.data.fileName, "me 900101-1******.txt");
});

test("the text of a clean scan the picture reader read is kept with the whole file", skip, async () => {
  const [{ id, token }, bucket] = [await person(), new RecordingBucket()];
  const body = form("%PDF-1.7 a scan", "scan.pdf", "application/pdf");
  const res = await send("POST", "/sources", token, { bucket, body, answer: { ...CLEAN, scanText: TEXT } });
  assert.equal(res.status, 201, res.message);
  assert.deepEqual(bucket.puts, ["%PDF-1.7 a scan"]);
  const [row] = await api.run("SELECT ocr_text, mime_type FROM sources WHERE user_id = $1", [id]);
  assert.deepEqual([row?.ocr_text, row?.mime_type], [TEXT, "application/pdf"]);
});
