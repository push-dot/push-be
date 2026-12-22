// The last admin of a paying company deletes the account: nothing more is charged and the card key goes, here and at Toss.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { bytesToBase64, encryptAes, masterKey } from "../src/crypto.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv } from "../src/handler.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";
const SETTINGS: Partial<CoreEnv> = { TOSS_SECRET_KEY: "test_sk", TOKEN_ENCRYPTION_KEY: "test-master", INTERNAL_JOB_TOKEN: "job-token" };
const DAY = 86_400_000;

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const paying = async (periodEnd: Date) => {
  const { companyId = "", ...admin } = await db!.employer("Toss Co", `${crypto.randomUUID()}@toss.example`);
  const sealed = await encryptAes(await masterKey("test-master"), "bk_plain", companyId, "toss");
  await db!.pg.query(
    "INSERT INTO toss_billing (company_id, customer_key, billing_key_enc, plan, period_start, period_end, next_charge_at) VALUES ($1, $2, $3, 'PRO', now(), $4, $4)",
    [companyId, crypto.randomUUID(), `${bytesToBase64(sealed.nonce)}:${bytesToBase64(sealed.ciphertext)}`, periodEnd.toISOString()]);
  return { ...admin, companyId };
};
const bill = async (companyId: string) =>
  (await db!.pg.query("SELECT plan, billing_key_enc IS NOT NULL AS has_key, canceled_at IS NOT NULL AS canceled FROM toss_billing WHERE company_id = $1", [companyId])).rows[0];
const openAlerts = async (companyId: string) =>
  (await db!.pg.query("SELECT 1 FROM billing_alerts WHERE kind = 'TOSS_KEY_DELETE' AND reference_id = $1 AND resolved_at IS NULL", [companyId])).rowCount;

const toss = (status: number) => {
  const calls: Array<string> = [];
  const fetch_: typeof fetch = async (input, init) => {
    calls.push(`${init?.method} ${new URL(String(input)).pathname}`);
    return new Response(status === 200 ? "" : JSON.stringify({ code: status === 404 ? "NOT_FOUND_BILLING" : "FAILED_INTERNAL_SYSTEM_PROCESSING" }), { status });
  };
  return { calls, fetch: fetch_ };
};
const renewals = (fetch_: typeof fetch, now: Date) => handle(
  new Request("https://core.example/api/v1/internal/billing/toss-renew", { method: "POST", headers: { authorization: "Bearer job-token" } }),
  { APP_ENV: "production", ...SETTINGS }, { query: db!.pg.query, transaction: db!.pg.transaction, now: () => now, fetch: fetch_ });

test("the last admin's account deletion ends the subscription and deletes the card key at Toss", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const admin = await paying(new Date(Date.now() + 10 * DAY));
  const answer = toss(200);
  assert.equal((await db.call(admin, "DELETE", "/me", undefined, { fetch: answer.fetch }, { env: SETTINGS })).status, 204);
  assert.deepEqual(answer.calls, ["DELETE /v1/billing/bk_plain"]);
  assert.deepEqual(await bill(admin.companyId), { plan: "PRO", has_key: false, canceled: true }, "the paid period stays for an admin who comes back");
  assert.equal(await openAlerts(admin.companyId), 0);
});

test("while Toss does not answer nothing is charged, the job tries again and an alert is open", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const admin = await paying(new Date(Date.now() - 1000));
  const down = toss(500);
  assert.equal((await db.call(admin, "DELETE", "/me", undefined, { fetch: down.fetch }, { env: SETTINGS })).status, 204, "the deletion does not wait for Toss");
  assert.deepEqual(await bill(admin.companyId), { plan: "PRO", has_key: true, canceled: true });

  assert.equal((await renewals(down.fetch, new Date())).status, 200);
  assert.equal(down.calls.some((call) => call.startsWith("POST")), false, "no charge after the admin left");
  assert.equal((await bill(admin.companyId))?.has_key, true);
  assert.equal(await openAlerts(admin.companyId), 1);

  const gone = toss(404);
  assert.equal((await renewals(gone.fetch, new Date())).status, 200);
  assert.deepEqual(gone.calls, ["DELETE /v1/billing/bk_plain"]);
  assert.equal((await bill(admin.companyId))?.has_key, false);
  assert.equal(await openAlerts(admin.companyId), 0);
});
