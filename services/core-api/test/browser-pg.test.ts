// I-10/J-31 on a migrated Postgres: browser_actions is append-only and viewer tokens are one-time.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { livePg } from "./parity/pg.ts";
import type { LivePg } from "./parity/pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: LivePg | undefined;
before(async () => { if (URL_) {db = await livePg(URL_);} });
after(async () => { await db?.close(); });

test("browser_actions accepts labels and refuses every mutation", { skip: !URL_ && SKIP }, async () => {
  const userId = crypto.randomUUID();
  await db!.query(
    "INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1::uuid, 'test', $1::uuid::text, 'browser')",
    [userId],
  );
  await db!.query(
    `INSERT INTO browser_actions (user_id, action, origin, path, element_label, outcome, field_labels)
     VALUES ($1::uuid, 'fill', 'https://shop.example.test', '/apply', '제출', 'ok', ARRAY['이름'])`,
    [userId],
  );
  const row = await db!.query("SELECT action, origin, path, field_labels FROM browser_actions WHERE user_id = $1::uuid", [userId]);
  assert.deepEqual(row.rows[0], {
    action: "fill",
    origin: "https://shop.example.test",
    path: "/apply",
    field_labels: ["이름"],
  });
  for (const statement of [
    "UPDATE browser_actions SET outcome = 'changed' WHERE user_id = $1::uuid",
    "DELETE FROM browser_actions WHERE user_id = $1::uuid",
  ]) {
    await assert.rejects(
      db!.query(statement, [userId]),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "42501",
    );
  }
  await assert.rejects(
    db!.query("TRUNCATE browser_actions"),
    (error: unknown) => error instanceof Error && "code" in error && error.code === "42501",
  );
  await db!.query("DELETE FROM users WHERE id = $1::uuid", [userId]);
  const kept = await db!.query("SELECT user_id FROM browser_actions WHERE action = 'fill'");
  assert.equal(kept.rows[0].user_id, null);
});

test("a viewer token is consumed once and expired tokens are not consumed", { skip: !URL_ && SKIP }, async () => {
  const userId = crypto.randomUUID();
  await db!.query(
    "INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1::uuid, 'test', $1::uuid::text, 'browser')",
    [userId],
  );
  const now = new Date("2026-12-19T00:00:00Z");
  const jti = crypto.randomUUID();
  await db!.query(
    "INSERT INTO browser_view_tokens (jti, user_id, expires_at) VALUES ($1::uuid, $2::uuid, $3)",
    [jti, userId, new Date(now.getTime() + 60_000).toISOString()],
  );
  const first = await db!.query("SELECT consume_browser_view_token($1::uuid, $2) AS user_id", [jti, now.toISOString()]);
  assert.equal(first.rows[0].user_id, userId);
  const replay = await db!.query("SELECT consume_browser_view_token($1::uuid, $2) AS user_id", [jti, now.toISOString()]);
  assert.equal(replay.rows[0].user_id, null);

  const expired = crypto.randomUUID();
  await db!.query(
    "INSERT INTO browser_view_tokens (jti, user_id, expires_at) VALUES ($1::uuid, $2::uuid, $3)",
    [expired, userId, new Date(now.getTime() - 1).toISOString()],
  );
  const late = await db!.query("SELECT consume_browser_view_token($1::uuid, $2) AS user_id", [expired, now.toISOString()]);
  assert.equal(late.rows[0].user_id, null);
  await db!.query("DELETE FROM users WHERE id = $1::uuid", [userId]);
});