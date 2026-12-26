// A scan the phone read, on a migrated Postgres (BILLING_PG_URL): what the row holds and what the library answers.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import type { Query } from "../src/db.ts";
import { purgeFiles } from "../src/files.ts";
import { handle } from "../src/handler.ts";
import { isJsonObject } from "../src/json.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { MemoryBucket } from "../test-support/memory-bucket.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";
const TEXT = "경력증명서 백엔드 개발자로 결제 서버를 다섯 해 동안 운영했어요.";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

for (const found of [false, true]) {
  test(`a scan ${found ? "with" : "without"} a number is stored and listed`, { skip: URL_ ? false : SKIP }, async () => {
    if (!db) {throw new Error(SKIP);}
    const { pg } = db;
    const user = await db.person("FREE");
    resetLimits();
    const query: Query = async (sql, params = []) => {
      if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
      if (sql.includes("access_tokens")) {
        return { rows: [{ id: user.id, display_name: "scan", locale: "ko", plan: "FREE", created_at: "2026-01-01T00:00:00Z", token_expires_at: "2099-01-01T00:00:00Z" }], rowCount: 1 };
      }
      return pg.query(sql, params);
    };
    const deps = {
      query, now: () => new Date(),
      fetch: async () => Response.json({ data: { readable: false, scannedPage: true, residentNumber: false, text: null, notRead: null } }),
    };
    const env = { APP_ENV: "production", AI_ORIGIN: "https://ai.example", FILES: new MemoryBucket() };
    const form = new FormData();
    const fields = { kind: "RESUME", textSource: "DEVICE", text: TEXT, fileName: "증명서.pdf", pageCount: "2", residentNumberFound: String(found) };
    for (const [name, value] of Object.entries(fields)) {form.set(name, value);}
    if (!found) {form.set("file", new File(["%PDF-1.7 scan"], "scan.pdf"));}
    const headers = { authorization: "Bearer scan-test", "idempotency-key": crypto.randomUUID() };
    const res = await handle(new Request("https://core.example/api/v1/sources", { method: "POST", headers, body: form }), env, deps);
    assert.equal(res.status, 201);
    const { rows } = await pg.query("SELECT file_name, mime_type, text_quality, ocr_text, page_count, original_removed FROM sources WHERE user_id = $1", [user.id]);
    assert.deepEqual(rows, [found
      ? { file_name: "증명서.txt", mime_type: "text/plain", text_quality: "READABLE", ocr_text: null, page_count: null, original_removed: "RESIDENT_NUMBER" }
      : { file_name: "증명서.pdf", mime_type: "application/pdf", text_quality: "READABLE", ocr_text: TEXT, page_count: 2, original_removed: null }]);
    const list: unknown = await (await handle(new Request("https://core.example/api/v1/sources", { headers }), env, deps)).json();
    assert.ok(isJsonObject(list) && Array.isArray(list.data));
    const [item] = list.data;
    assert.ok(isJsonObject(item));
    assert.deepEqual([item.textQuality, item.originalRemovedReason], ["READABLE", found ? "RESIDENT_NUMBER" : null]);
  });
}

const read: typeof fetch = async () => Response.json({ data: { readable: true, scannedPage: false, residentNumber: false, text: null, notRead: null } });

test("two uploads of the same file are two entries: deleting one keeps the other, deleting both frees the bytes", { skip: URL_ ? false : SKIP }, async () => {
  if (!db) {throw new Error(SKIP);}
  const { pg, call } = db;
  const user = await db.person("FREE");
  const bucket = new MemoryBucket();
  const options = { env: { FILES: bucket, AI_ORIGIN: "https://ai.example" } };
  const send = async (): Promise<string> => {
    const form = new FormData();
    const fields = { kind: "RESUME", textSource: "DEVICE", text: TEXT, fileName: "이력서.pdf", pageCount: "1", residentNumberFound: "false" };
    for (const [name, value] of Object.entries(fields)) {form.set(name, value);}
    form.set("file", new File(["%PDF-1.7 resume"], "scan.pdf", { type: "application/pdf" }));
    const res = await call(user, "POST", "/sources", form, { fetch: read }, options);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return String(res.data.id);
  };
  // A client deletes the id it got when the person cancels the upload. That must never be an older entry.
  const [first, second] = [await send(), await send()];
  assert.notEqual(second, first);
  assert.equal(bucket.objects.size, 1);
  const later = new Date(Date.now() + 60 * 60 * 1000);
  const remove = async (id: string): Promise<void> => {
    assert.equal((await call(user, "DELETE", `/sources/${id}`, undefined, {}, options)).status, 204);
    await purgeFiles(pg.query, { files: bucket }, later);
  };
  await remove(second);
  const file = await handle(new Request(`https://core.example/api/v1/sources/${first}/content`, { headers: { authorization: "Bearer scan-test" } }), { APP_ENV: "production", ...options.env }, {
    now: () => new Date(),
    query: async (sql, params = []) => {
      if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
      if (sql.includes("access_tokens")) {
        return { rows: [{ id: user.id, display_name: "scan", locale: "ko", plan: "FREE", created_at: "2026-01-01T00:00:00Z", token_expires_at: "2099-01-01T00:00:00Z" }], rowCount: 1 };
      }
      return pg.query(sql, params);
    },
  });
  assert.equal(file.status, 200);
  assert.equal(await file.text(), "%PDF-1.7 resume");
  assert.deepEqual((await pg.query("SELECT ocr_text FROM sources WHERE user_id = $1", [user.id])).rows, [{ ocr_text: TEXT }]);
  await remove(first);
  assert.equal(bucket.objects.size, 0);
});
