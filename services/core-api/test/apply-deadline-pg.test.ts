// No new application after the deadline, on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { after, before, test } from "node:test";
import { promisify } from "node:util";

import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";
import { NEWEST_TERMS_VERSION } from "../src/terms-versions.ts";
import { parseJson } from "../test-support/recorder.ts";

const exec = promisify(execFile);
const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

type Body = { data: { id: string; stage: string }; error: { code: string; message: string } };
// 2030-05-10 23:59:59 and 2030-05-11 00:00:00 in Korea.
const LAST_SECOND = new Date("2030-05-10T14:59:59Z");
const AFTER = new Date("2030-05-10T15:00:00Z");
const DEADLINE = "2030-05-10";

const applicant = async (): Promise<Person> => {
  const user = await db!.person("FREE");
  await db!.pg.query("UPDATE users SET email = $2, contact_email = $2, phone = $3, contact_email_verified_at = now() WHERE id = $1::uuid",
    [user.id, `a${user.id}@push.test`, `+8210${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`]);
  return user;
};
const posting = async (deadline: string | null = DEADLINE): Promise<string> => {
  const id = await db!.posting("마감");
  await db!.pg.query("UPDATE job_postings SET deadline = $2::date WHERE id = $1::uuid", [id, deadline]);
  return id;
};
const apply = async (user: Person, postingId: string, at: Date, key: string = crypto.randomUUID()) => {
  const res = await db!.call(user, "POST", `/postings/${postingId}/apply`, { companyConsent: { agreed: true, version: "1.0" } },
    { now: () => at }, { headers: { "idempotency-key": key }, realKeys: true });
  return { status: res.status, ...parseJson<Body>(JSON.stringify(res.body ?? {})) };
};
const count = async (sql: string, params: Array<unknown>): Promise<number> => Number((await db!.pg.query(sql, params)).rows[0]?.n ?? 0);
const stored = (user: Person) => count("SELECT (SELECT count(*) FROM applications WHERE user_id = $1::uuid) + (SELECT count(*) FROM jobs WHERE user_id = $1::uuid) + (SELECT count(*) FROM calendar_events WHERE user_id = $1::uuid) AS n", [user.id]);
const offer = async (to: Person, postingId: string | null, status: string): Promise<void> => {
  const sender = await db!.employer("제안", `${crypto.randomUUID()}@offer.test`);
  await db!.pg.query("INSERT INTO offers (id, sender_id, profile_user_id, message, posting_id, status, created_at) VALUES (gen_random_uuid(), $1::uuid, $2::uuid, 'join', $3::uuid, $4, now())",
    [sender.id, to.id, postingId, status]);
};

test("the last day counts to its last second in Korea, and a moved deadline opens it again", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const [intime, late] = [await applicant(), await applicant()];
  const id = await posting();
  const key = crypto.randomUUID();
  const first = await apply(intime, id, LAST_SECOND, key);
  assert.equal(first.status, 201, JSON.stringify(first.error));
  assert.equal((await apply(intime, id, AFTER)).data.id, first.data.id, "applied in time, sent again after");
  assert.equal((await apply(intime, id, AFTER, key)).data.id, first.data.id, "the same send repeated");
  const refused = await apply(late, id, AFTER);
  assert.deepEqual([refused.status, refused.error.code, refused.error.message], [409, "POSTING_DEADLINE_PASSED", "지원 기간이 끝났어요."]);
  assert.equal(await stored(late), 0);
  await db.pg.query("UPDATE job_postings SET deadline = '2030-05-20' WHERE id = $1::uuid", [id]);
  assert.equal((await apply(late, id, AFTER)).status, 201);
  assert.equal((await apply(await applicant(), await posting(null), AFTER)).status, 201, "no deadline");
});

test("only an accepted offer to this person for this posting lets them apply late, and not into a closed one", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const id = await posting();
  const other = await posting();
  for (const [status, forPosting, expected] of [["ACCEPTED", id, 201], ["SENT", id, 409], ["DECLINED", id, 409], ["ACCEPTED", other, 409], ["ACCEPTED", null, 409]] as const) {
    const user = await applicant();
    await offer(user, forPosting, status);
    assert.equal((await apply(user, id, AFTER)).status, expected, `${status} ${String(forPosting)}`);
  }
  const [holder, stranger] = [await applicant(), await applicant()];
  await offer(holder, id, "ACCEPTED");
  assert.equal((await apply(stranger, id, AFTER)).status, 409, "another person's offer");
  await db.pg.query("UPDATE job_postings SET closed_at = now() WHERE id = $1::uuid", [id]);
  assert.equal((await apply(holder, id, AFTER)).status, 404);
});

test("a withdrawn application and a sample posting keep their own refusals", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await applicant();
  const id = await posting();
  assert.equal((await apply(user, id, LAST_SECOND)).status, 201);
  await db.pg.query("UPDATE applications SET stage = 'WITHDRAWN' WHERE user_id = $1::uuid", [user.id]);
  assert.equal((await apply(user, id, AFTER)).error.code, "APPLICATION_WITHDRAWN");
  const sample = await posting();
  await db.pg.query("UPDATE job_postings SET is_sample = true WHERE id = $1::uuid", [sample]);
  assert.equal((await apply(user, sample, AFTER)).error.code, "SAMPLE_POSTING");
});

test("a deadline moved between the check and the write stores nothing and answers the same", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await applicant();
  const id = await posting();
  const res = await db.call(user, "POST", `/postings/${id}/apply`, { companyConsent: { agreed: true, version: "1.0" } }, {
    now: () => AFTER,
    // The first look still sees an open posting; the write sees the real deadline.
    query: async (sql, params = []) => {
      if (sql.includes("AS too_late")) {
        const rows = (await db!.pg.query(sql, params)).rows.map((row) => ({ ...row, too_late: false }));
        return { rows, rowCount: rows.length };
      }
      if (sql.includes("access_tokens")) {
        const rows = [{ id: user.id, display_name: "late", locale: "ko", plan: "FREE", created_at: "2026-01-01T00:00:00Z", token_expires_at: "2099-01-01T00:00:00Z", consented_terms_version: NEWEST_TERMS_VERSION }];
        return { rows, rowCount: 1 };
      }
      if (sql.includes("idempotency_keys")) {return { rows: [{ id: crypto.randomUUID() }], rowCount: 1 };}
      if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
      return db!.pg.query(sql, params);
    },
  });
  assert.deepEqual([res.status, res.error?.code], [409, "POSTING_DEADLINE_PASSED"]);
  assert.equal(await stored(user), 0);
});

test("the Bot's check before the card agrees with the route", async (t) => {
  if (!db || !URL_) {return t.skip(SKIP);}
  const user = await applicant();
  const [past, offered, open] = [await posting("2020-01-01"), await posting("2020-01-01"), await posting("2999-01-01")];
  await offer(user, offered, "ACCEPTED");
  const script = `
import asyncio, asyncpg, sys
from uuid import UUID
from app.harness.personal.apply_deadline import LATE_SQL
async def main():
    conn = await asyncpg.connect(sys.argv[1])
    print([await conn.fetchval(LATE_SQL, UUID(p), UUID(sys.argv[2])) for p in sys.argv[3:]])
    await conn.close()
asyncio.run(main())
`;
  const ai = new URL("../../ai", import.meta.url).pathname;
  const { stdout } = await exec("uv", ["run", "--no-sync", "python", "-c", script, URL_, user.id, past, offered, open], { cwd: ai, env: { ...process.env, PYTHONPATH: "src" } });
  assert.equal(stdout.trim(), "[True, False, False]");
});
