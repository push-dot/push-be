// A scan the phone read, on a migrated Postgres (BILLING_PG_URL): what the row holds and what the library answers.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import type { Query } from "../src/db.ts";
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
      fetch: async () => Response.json({ data: { readable: false, scannedPage: true, residentNumber: false, text: null } }),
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

const read: typeof fetch = async () => Response.json({ data: { readable: true, scannedPage: false, residentNumber: false, text: null } });

test("the same file sent again stays one file, a file with another name or text does not", { skip: URL_ ? false : SKIP }, async () => {
  if (!db) {throw new Error(SKIP);}
  const { pg } = db;
  const user = await db.person("FREE");
  const options = { env: { FILES: new MemoryBucket(), AI_ORIGIN: "https://ai.example" } };
  const send = async (fields: Record<string, string>, name: string): Promise<string> => {
    if (!db) {throw new Error(SKIP);}
    const form = new FormData();
    for (const [key, value] of Object.entries({ kind: "RESUME", ...fields })) {form.set(key, value);}
    form.set("file", new File(["%PDF-1.7 resume"], name, { type: "application/pdf" }));
    const res = await db.call(user, "POST", "/sources", form, { fetch: read }, options);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return String(res.data.id);
  };
  const first = await send({}, "이력서.pdf");
  assert.equal(await send({}, "이력서.pdf"), first);
  assert.notEqual(await send({}, "다른 이름.pdf"), first);
  // The first copy holds no text of the scan, so the one the phone read is stored too, once.
  const scan = { textSource: "DEVICE", text: TEXT, fileName: "이력서.pdf", pageCount: "1", residentNumberFound: "false" };
  const scanned = await send(scan, "scan.pdf");
  assert.notEqual(scanned, first);
  assert.equal(await send(scan, "scan.pdf"), scanned);
  assert.equal((await pg.query("SELECT 1 FROM sources WHERE user_id = $1", [user.id])).rows.length, 3);
});
