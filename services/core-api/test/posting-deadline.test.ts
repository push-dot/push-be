// A posting deadline before today in Korea is refused.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import type { Query, Row } from "../src/db.ts";
import { handle } from "../src/handler.ts";
import type { JsonObject } from "../src/json.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const POSTING = { title: "백엔드 개발자", jobCategory: "dev", careerMin: 1, location: "서울", employmentType: "full_time", description: "서버를 만들어요." };
const REFUSED = [422, "deadline"];

// 2026-12-10 in Korea, at its two ends. At 00:30 it is still the 9th in UTC.
const TIMES = [new Date("2026-12-10T00:30:00+09:00"), new Date("2026-12-10T23:30:00+09:00")];
const YESTERDAY = "2026-12-09";
const TODAY = "2026-12-10";
const TOMORROW = "2026-12-11";
const NOW = TIMES[0];

const COMPANY = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ID = "dddddddd-0000-4000-8000-000000000004";

/** One stored posting behind a fake database. */
const fake = (stored: Row, now = NOW) => {
  const query: Query = async (sql) => {
    const rows: Array<Row> = sql.includes("rate_limits") ? [{ hits: 1 }]
      : sql.includes("access_tokens") ? [{ id: COMPANY, display_name: "Ada", locale: "ko", plan: "FREE", created_at: "2026-01-01T00:00:00Z", token_expires_at: "2099-01-01T00:00:00Z" }]
        : sql.startsWith("INSERT INTO idempotency_keys") ? [{ id: "idem" }]
          : sql.includes("INSERT INTO ai_jobs") ? [{ id: crypto.randomUUID(), queue: "q:ingest" }]
          : sql.includes("company_members") ? [{ id: COMPANY, name: "Acme", verified_at: "2026-01-01T00:00:00Z" }]
            : /^SELECT [^]*FROM job_postings WHERE id = \$1 AND company_id/.test(sql) || sql.startsWith("UPDATE job_postings") ? [stored] : [];
    return { rows, rowCount: rows.length };
  };
  return async (method: string, path: string, body: unknown) => {
    resetLimits();
    const res = await handle(new Request("https://core.example/api/v1" + path, {
      method,
      headers: { authorization: "Bearer t", "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      body: JSON.stringify(body),
    }), { APP_ENV: "production", REAL_POSTINGS_ENABLED: "true" }, { query, now: () => now });
    const answer: { error?: { details?: { field?: string } } } = JSON.parse(await res.text());
    return res.status < 300 ? [res.status] : [res.status, answer.error?.details?.field];
  };
};

const row = (status: string, deadline: string | null): Row => ({ ...POSTING, id: ID, company: "Acme", status, deadline, revision: 1, closed_at: null });

test("creating: yesterday is refused, today and tomorrow are not, at both ends of the Korean day", async () => {
  for (const now of TIMES) {
    const call = fake(row("OPEN", null), now);
    for (const status of ["DRAFT", "OPEN"]) {
      const create = (deadline: string | null) => call("POST", "/postings", { ...POSTING, status, deadline });
      assert.deepEqual(await create(YESTERDAY), REFUSED, `${now.toISOString()} ${status}`);
      assert.deepEqual(await create(TODAY), [201]);
      assert.deepEqual(await create(TOMORROW), [201]);
      assert.deepEqual(await create(null), [201]);
    }
  }
});

const edit = (status: string, stored: string | null, body: JsonObject) =>
  fake(row(status, stored))("PATCH", `/postings/${ID}`, { expectedRevision: 1, ...body });

test("editing: only a changed past day is refused, and publishing a draft checks the day that would stand", async () => {
  assert.deepEqual(await edit("OPEN", TOMORROW, { deadline: YESTERDAY }), REFUSED);
  assert.deepEqual(await edit("OPEN", TOMORROW, { deadline: TODAY }), [200]);
  assert.deepEqual(await edit("OPEN", YESTERDAY, { title: "고친 제목" }), [200]);
  assert.deepEqual(await edit("OPEN", YESTERDAY, { deadline: YESTERDAY, title: "고친 제목" }), [200]);
  assert.deepEqual(await edit("OPEN", YESTERDAY, { deadline: "2026-12-08" }), REFUSED);
  assert.deepEqual(await edit("OPEN", YESTERDAY, { deadline: null }), [200]);
  assert.deepEqual(await edit("DRAFT", YESTERDAY, { status: "DRAFT", deadline: YESTERDAY }), [200]);
  assert.deepEqual(await edit("DRAFT", YESTERDAY, { status: "OPEN" }), REFUSED);
  assert.deepEqual(await edit("DRAFT", YESTERDAY, { status: "OPEN", deadline: YESTERDAY }), REFUSED);
  assert.deepEqual(await edit("DRAFT", YESTERDAY, { status: "OPEN", deadline: TODAY }), [200]);
  assert.deepEqual(await edit("DRAFT", YESTERDAY, { status: "OPEN", deadline: null }), [200]);
});

test("editing: a wrong revision is answered before the deadline", async () => {
  assert.deepEqual(await fake(row("OPEN", null))("PATCH", `/postings/${ID}`, { expectedRevision: 2, deadline: YESTERDAY }), [409, undefined]);
});

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

test("on Postgres: the stored day is compared as a day", { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" }, async () => {
  const boss = await db!.employer(`마감-${crypto.randomUUID().slice(0, 8)}`, `boss-${crypto.randomUUID()}@deadline.example`);
  const call = (method: string, path: string, body: JsonObject, now = NOW) =>
    db!.call(boss, method, path, body, { now: () => now }, { env: { REAL_POSTINGS_ENABLED: "true" } });
  const stored = async (id: string) => (await db!.pg.query("SELECT status, deadline::text AS day, title FROM job_postings WHERE id = $1", [id])).rows[0];

  for (const now of TIMES) {
    const refused = await call("POST", "/postings", { ...POSTING, deadline: YESTERDAY }, now);
    assert.deepEqual([refused.status, refused.error?.code], [422, "VALIDATION_ERROR"]);
    assert.equal((await call("POST", "/postings", { ...POSTING, deadline: TODAY }, now)).status, 201);
    assert.equal((await call("POST", "/postings", { ...POSTING, deadline: TOMORROW }, now)).status, 201);
  }

  // A draft saved while its day was still to come, edited and published after it has passed.
  const earlier = new Date("2026-12-01T12:00:00+09:00");
  const id = String((await call("POST", "/postings", { ...POSTING, status: "DRAFT", deadline: YESTERDAY }, earlier)).data.id);
  const path = `/postings/${id}`;
  assert.equal((await call("PATCH", path, { expectedRevision: 1, deadline: YESTERDAY, title: "고친 초안" })).status, 200);
  assert.equal((await call("PATCH", path, { expectedRevision: 2, status: "OPEN" })).status, 422);
  assert.deepEqual(await stored(id), { status: "DRAFT", day: YESTERDAY, title: "고친 초안" });
  assert.equal((await call("PATCH", path, { expectedRevision: 2, status: "OPEN", deadline: TOMORROW })).status, 200);
  assert.equal((await call("PATCH", path, { expectedRevision: 3, deadline: YESTERDAY })).status, 422);
  assert.equal((await call("PATCH", path, { expectedRevision: 3, deadline: null })).status, 200);
  assert.deepEqual(await stored(id), { status: "OPEN", day: null, title: "고친 초안" });
});
