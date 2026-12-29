// The deadline reminders start from the postings due that day. The former statement, which started from every bookmark
// and application, gives the same rows. BILLING_PG_URL.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { BRIEFING_DEADLINES } from "../src/routes/notification-briefing.ts";
import { SEOUL } from "../src/zone.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };
// A day far off, so that postings of other tests are not due on it.
const DUE = "2099-03-14";

const FORMER = `SELECT x.user_id, p.id, p.title, p.id::text AS source_id, 'posting' AS source_kind,
      pb.id AS bot_id, c.id AS conversation_id, u.locale
    FROM (
      SELECT bk.user_id, bk.posting_id FROM users u0 JOIN bookmarks bk ON bk.user_id = u0.id
      UNION
      SELECT a.user_id, j.source_posting_id AS posting_id
      FROM applications a JOIN jobs j ON j.id = a.job_id
      WHERE a.stage IN ('DISCOVERED', 'PREPARING', 'READY') AND j.source_posting_id IS NOT NULL
    ) x
    JOIN job_postings p ON p.id = x.posting_id AND p.deadline = $1::date AND p.closed_at IS NULL
    JOIN bots pb ON pb.user_id = x.user_id AND pb.kind = 'push' AND pb.deleted_at IS NULL AND NOT pb.notifications_muted
    JOIN users u ON u.id = x.user_id AND u.deletion_requested_at IS NULL
    LEFT JOIN user_settings s ON s.user_id = x.user_id
    LEFT JOIN LATERAL (
      SELECT id FROM conversations WHERE bot_id = pb.id ORDER BY created_at LIMIT 1
    ) c ON true
    WHERE COALESCE(s.notify_deadline, true)
      AND EXISTS (SELECT 1 FROM job_postings src WHERE src.id = p.id)`;

let db: BotsPg | undefined;
const people: Array<Person> = [];
before(async () => {
  if (!URL_) {return;}
  db = await botsPg(URL_);
  const postings: Array<string> = [];
  const company = randomUUID();
  await db.pg.query("INSERT INTO companies (id, name, verified_at) VALUES ($1, 'due co', now())", [company]);
  for (let i = 0; i < 12; i += 1) {
    const id = randomUUID();
    postings.push(id);
    await db.pg.query(
      `INSERT INTO job_postings (id, company, title, job_category, career_min, location, employment_type, description, company_id, deadline, closed_at)
       VALUES ($1, 'due co', $2, 'dev', 0, 'Seoul', 'full_time', 'd', $6, $3::date + $4::int, CASE WHEN $5 THEN now() END)`,
      [id, `posting ${i}`, DUE, i % 4 === 3 ? 1 : 0, i % 5 === 4, company]);
  }
  for (let i = 0; i < 30; i += 1) {
    const person = await db.person("FREE");
    people.push(person);
    if (i % 7 !== 6) {await db.pg.query("INSERT INTO bots (id, user_id, kind, display_name, notifications_muted) VALUES ($1, $2, 'push', 'Push', $3) ON CONFLICT DO NOTHING", [randomUUID(), person.id, i % 8 === 5]);}
    if (i % 9 === 4) {await db.pg.query("INSERT INTO user_settings (user_id, notify_deadline) VALUES ($1, false)", [person.id]);}
    if (i % 11 === 7) {await db.pg.query("UPDATE users SET deletion_requested_at = now() WHERE id = $1", [person.id]);}
    // Bookmarked, applied, both on the same posting, and applications past the stage that is reminded.
    for (const at of [i % 12, (i + 5) % 12]) {
      if (i % 3 !== 1) {await db.pg.query("INSERT INTO bookmarks (user_id, posting_id) VALUES ($1, $2)", [person.id, postings[at]]);}
    }
    for (const [at, stage] of [[i % 12, "PREPARING"], [(i + 1) % 12, i % 2 ? "READY" : "APPLIED"]] as const) {
      const job = randomUUID();
      await db.pg.query("INSERT INTO jobs (id, user_id, company, title, source_kind, source_text, source_posting_id) VALUES ($1, $2, 'c', 't', 'TEXT', '', $3)", [job, person.id, postings[at]]);
      await db.pg.query("INSERT INTO applications (id, user_id, job_id, company, title, stage) VALUES ($1, $2, $3, 'c', 't', $4)", [randomUUID(), person.id, job, stage]);
    }
  }
});
after(async () => { await db?.close(); });

const rows = async (sql: string, params: Array<unknown>): Promise<Array<string>> =>
  (await db!.pg.query(sql, params)).rows.map((row) => JSON.stringify(row)).sort();

test("the deadline reminders are the rows the former statement gave", skip, async () => {
  const [now, then] = [await rows(BRIEFING_DEADLINES, [DUE, SEOUL]), await rows(FORMER, [DUE])];
  assert.ok(then.length > 15, `${then.length} rows`);
  assert.deepEqual(now, then);
});
