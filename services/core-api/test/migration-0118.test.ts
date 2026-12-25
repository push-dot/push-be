// Runs 0118 twice over a migrated database and checks what site_sessions and approvals accept afterwards. It
// changes tables, so it has a database of its own. Needs BILLING_PG_URL with the right to create a database.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { livePg } from "./parity/pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const DIR = new URL("../../../db/migrations/", import.meta.url);

test("migration 0118 runs twice, and site_sessions refuses every Google domain", async (t) => {
  if (!URL_) {return t.skip("set BILLING_PG_URL to a Postgres that may create a database");}
  const name = `mig0118_${crypto.randomUUID().replaceAll("-", "")}`;
  const asAdmin = async (sql: string): Promise<void> => {
    const admin = await livePg(URL_, 1);
    try {
      await admin.query(sql);
    } finally {
      await admin.close();
    }
  };
  await asAdmin(`CREATE DATABASE ${name}`);
  const scratch = new URL(URL_);
  scratch.pathname = `/${name}`;
  const db = await livePg(scratch.toString(), 1);
  const rows = async (sql: string, params: Array<unknown> = []) => (await db.query(sql, params)).rows;
  const sql = (file: string): string => readFileSync(new URL(file, DIR), "utf8");
  try {
    const files = readdirSync(DIR).filter((file) => file.endsWith(".sql")).sort();
    for (const file of files) {await db.query(sql(file));}
    await db.query(sql("0118_vault.sql"));
    await db.query(sql("0118_vault.sql"));
    // 0118 recreates approvals_kind_chk without the kinds added after it, so the migrations that set it run again.
    const later = files.filter((file) => file > "0118_vault.sql" && sql(file).includes("approvals_kind_chk"));
    for (const file of later) {await db.query(sql(file));}

    const user = crypto.randomUUID();
    await rows("INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1::uuid, 'test', 'mig-0118', 'u1')", [user]);
    const session = "INSERT INTO site_sessions (user_id, domain, ciphertext, nonce) VALUES ($1::uuid, $2, decode('00', 'hex'), decode('00', 'hex'))";
    for (const domain of ["accounts.google.com", "google.com", "mail.google.com", "GOOGLE.COM", "accounts.google.co.kr", "google.com."]) {
      await assert.rejects(rows(session, [user, domain]), /site_sessions_not_google_chk/, domain);
    }
    for (const domain of ["saramin.co.kr", "notgoogle.com", "googleish.example.com"]) {await rows(session, [user, domain]);}
    assert.deepEqual((await rows("SELECT column_name FROM information_schema.columns WHERE table_name IN ('vault_secrets', 'vault_keys', 'site_logins', 'site_sessions') AND column_name ~* 'share|bot|shared_with'")), [], "no sharing column of any kind");
    for (const kind of ["TOOL_ACTION", "EMPLOYER_GATE"]) {
      await rows("INSERT INTO approvals (id, user_id, kind, target_id, payload_hash) VALUES (gen_random_uuid(), $1::uuid, $2, gen_random_uuid(), 'h')", [user, kind]);
    }
  } finally {
    await db.close();
    await asAdmin(`DROP DATABASE ${name} WITH (FORCE)`);
  }
});
