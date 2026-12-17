import assert from "node:assert/strict";
import { test } from "node:test";

import { HttpError } from "../src/http.ts";
import { COMPANY_STORAGE_QUOTA_BYTES, STORAGE_QUOTA_BYTES, assertStorageRoom, companyStorageUsage, sniffDocument, sniffImage, storageUsage } from "../src/upload-rules.ts";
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
