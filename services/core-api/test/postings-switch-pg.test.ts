// REAL_POSTINGS_ENABLED: while it is off, no write leaves a posting open.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const OFF = { REAL_POSTINGS_ENABLED: "" };
const ON = { REAL_POSTINGS_ENABLED: "true" };
const POSTING = { title: "백엔드 개발자", jobCategory: "dev", careerMin: 1, location: "서울", employmentType: "full_time", description: "서버를 만들어요." };

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const stateOf = async (id: unknown) => (await db!.pg.query("SELECT status, title, revision::int AS revision, closed_at IS NOT NULL AS closed FROM job_postings WHERE id = $1", [id])).rows[0];

test("switched off, a company saves, edits, unpublishes and closes, but nothing it writes is open", { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" }, async () => {
  const boss = await db!.employer(`스위치-${crypto.randomUUID().slice(0, 8)}`, `boss-${crypto.randomUUID()}@switch.example`);
  const call = (env: typeof OFF, method: string, path: string, body?: Record<string, string | number>) => db!.call(boss, method, path, body, {}, { env });

  for (const body of [POSTING, { ...POSTING, status: "OPEN" }]) {
    const refused = await call(OFF, "POST", "/postings", body);
    assert.equal(refused.status, 409);
    assert.equal(refused.error?.code, "POSTINGS_NOT_AVAILABLE");
    assert.match(JSON.stringify(refused.body), /공고 등록은 준비 중이에요\. 지금은 초안으로 저장할 수 있어요\./);
  }
  const draft = await call(OFF, "POST", "/postings", { ...POSTING, status: "DRAFT" });
  assert.equal(draft.status, 201);
  const path = `/postings/${String(draft.data.id)}`;
  assert.equal((await call(OFF, "PATCH", path, { title: "고친 초안", expectedRevision: 1 })).status, 200);
  assert.equal((await call(OFF, "PATCH", path, { status: "OPEN", expectedRevision: 2 })).error?.code, "POSTINGS_NOT_AVAILABLE");
  assert.deepEqual(await stateOf(draft.data.id), { status: "DRAFT", title: "고친 초안", revision: 2, closed: false });

  assert.equal((await call(ON, "PATCH", path, { status: "OPEN", expectedRevision: 2 })).status, 200);
  assert.equal((await call(OFF, "PATCH", path, { title: "열린 공고 수정", expectedRevision: 3 })).error?.code, "POSTINGS_NOT_AVAILABLE");
  assert.equal((await call(OFF, "PATCH", path, { status: "DRAFT", expectedRevision: 3 })).status, 200);
  assert.equal((await call(ON, "PATCH", path, { status: "OPEN", expectedRevision: 4 })).status, 200);
  assert.equal((await call(OFF, "POST", `${path}/close`, { expectedRevision: 5 })).status, 200);
  assert.equal((await call(OFF, "PATCH", path, { title: "닫힌 공고 수정", expectedRevision: 6 })).status, 200);
  assert.deepEqual(await stateOf(draft.data.id), { status: "CLOSED", title: "닫힌 공고 수정", revision: 7, closed: true });
});
