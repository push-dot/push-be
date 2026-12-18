import assert from "node:assert/strict";
import { test } from "node:test";

import { HttpError } from "../src/http.ts";
import { COMPANY_STORAGE_QUOTA_BYTES, STORAGE_QUOTA_BYTES, assertStorageRoom, companyStorageUsage, normalizeText, sniffDocument, sniffImage, storageUsage } from "../src/upload-rules.ts";
import { recorder } from "../test-support/recorder.ts";

const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);

test("a document's type comes from its bytes; the declared type only picks markdown", () => {
  assert.equal(sniffDocument(bytesOf("%PDF-1.7 body"), "application/octet-stream"), "application/pdf");
  assert.equal(sniffDocument(bytesOf("%PDF-1.7 body"), "text/plain"), "application/pdf");
  const docx = new Uint8Array([0x50, 0x4b, 0x03, 0x04, ...bytesOf("..[Content_Types].xml..word/document.xml..")]);
  assert.equal(sniffDocument(docx, "application/octet-stream"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  assert.equal(sniffDocument(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 1, 2]), "application/vnd.openxmlformats-officedocument.wordprocessingml.document"), null, "a zip that is not a Word file");
  assert.equal(sniffDocument(bytesOf("# 이력서"), "text/markdown"), "text/markdown");
  assert.equal(sniffDocument(bytesOf("plain 이력서"), "application/pdf"), "text/plain");
  assert.equal(sniffDocument(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]), "text/plain"), null, "a png is not a document");
  assert.equal(sniffDocument(new Uint8Array([0xc3, 0x28]), "text/plain"), null, "invalid UTF-8");
});

test("CP949/EUC-KR text is accepted and normalized to UTF-8", () => {
  const cp949 = new Uint8Array([0xc0, 0xcc, 0xb7, 0xc2, 0xbc, 0xad, 0x20, 0xc5, 0xd7, 0xbd, 0xba, 0xc6, 0xae]);
  assert.equal(sniffDocument(cp949, "text/plain"), "text/plain");
  assert.equal(sniffDocument(cp949, "text/markdown"), "text/markdown");
  const normalized = normalizeText(cp949);
  assert.ok(normalized);
  assert.equal(new TextDecoder().decode(normalized), "이력서 테스트");
  assert.deepEqual(normalized, new TextEncoder().encode("이력서 테스트"));
});

test("HTML documents and active markup are not accepted as text", () => {
  for (const html of [
    "<!DOCTYPE html><html><body>fake</body></html>",
    "  \n<html><body>fake</body></html>",
    "<head><title>fake</title></head>",
    "<body>fake</body>",
    "<?xml version=\"1.0\"?><root/> ",
    "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>",
    "이력서\n<script>alert(1)</script>",
    "<iframe src=\"https://evil.example\"></iframe>",
    "<object data=\"x\"></object>",
    "<embed src=\"x\">",
  ]) {
    const bytes = new TextEncoder().encode(html);
    assert.equal(sniffDocument(bytes, "application/octet-stream"), null, html);
    assert.equal(normalizeText(bytes), null, html);
  }
  assert.equal(sniffDocument(new Uint8Array([0x68, 0x69, 0x00, 0x21]), "text/plain"), null, "NUL");
  assert.equal(sniffDocument(new Uint8Array([0x68, 0x01, 0x69]), "text/plain"), null, "control");
});

test("markdown with inline HTML tags stays text", () => {
  const markdown = "# 경력\nReact `<div />` 최적화<br>상세\n<a href=\"https://example.com\">링크</a> <img src=\"x\"> <span>강조</span><h1>제목</h1><p>문단</p>";
  const bytes = new TextEncoder().encode(markdown);
  assert.equal(sniffDocument(bytes, "text/markdown"), "text/markdown");
  assert.equal(sniffDocument(bytes, "text/plain"), "text/plain");
  const normalized = normalizeText(bytes);
  assert.ok(normalized);
  assert.equal(new TextDecoder().decode(normalized), markdown);
});

test("an image's type comes from its magic number", () => {
  assert.equal(sniffImage(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  assert.equal(sniffImage(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), "image/png");
  assert.equal(sniffImage(bytesOf("RIFF\0\0\0\0WEBPVP8 ")), "image/webp");
  assert.equal(sniffImage(bytesOf("\0\0\0\u0018ftypheic")), "image/heic");
  assert.equal(sniffImage(bytesOf("GIF89a")), null);
});

const usageOf = async (plan: string | null) => storageUsage(recorder((sql) => (sql.includes("AS used_bytes") ? [{ plan, used_bytes: "42" }] : null)).query, "u");

test("the storage quota is per plan, and an unknown plan gets FREE's", async () => {
  assert.deepEqual(await usageOf("FREE"), { limitBytes: 200 << 20, usedBytes: 42 });
  assert.equal((await usageOf("BASIC")).limitBytes, 1 << 30);
  assert.equal((await usageOf("PRO")).limitBytes, 1 << 30);
  assert.equal((await usageOf("ULTRA")).limitBytes, 5 * 2 ** 30);
  assert.equal((await usageOf(null)).limitBytes, STORAGE_QUOTA_BYTES.FREE);
});

test("an upload that would pass the quota is a 413 STORAGE_QUOTA_EXCEEDED with the limit and the bytes used", async () => {
  const { query } = recorder((sql) => (sql.includes("AS used_bytes") ? [{ plan: "PRO", used_bytes: (1 << 30) - 10 }] : null));
  await assertStorageRoom(query, "u", 10);
  await assert.rejects(assertStorageRoom(query, "u", 11), (error: unknown) => {
    assert.ok(error instanceof HttpError);
    assert.equal(error.status, 413);
    assert.equal(error.code, "STORAGE_QUOTA_EXCEEDED");
    assert.deepEqual(error.details, { limitBytes: 1 << 30, usedBytes: (1 << 30) - 10 });
    return true;
  });
});

const companyUsageOf = async (plan: string | null) =>
  companyStorageUsage(recorder((sql) => (sql.includes("AS used_bytes") ? [{ plan, used_bytes: 7 }] : null)).query, "c");

test("a company's attachment pool is 5 GiB on any paid plan and 200 MiB without one", async () => {
  for (const plan of ["BASIC", "PRO", "ULTRA"]) {
    assert.deepEqual(await companyUsageOf(plan), { limitBytes: 5 * 2 ** 30, usedBytes: 7 }, plan);
  }
  assert.equal((await companyUsageOf(null)).limitBytes, 200 << 20);
  assert.equal((await companyUsageOf("FREE")).limitBytes, COMPANY_STORAGE_QUOTA_BYTES.UNPAID);
});

test("the personal usage query leaves employer attachments out", async () => {
  const { calls, query } = recorder();
  await storageUsage(query, "u");
  assert.doesNotMatch(calls[0]?.sql ?? "", /conversation_attachments/);
});
