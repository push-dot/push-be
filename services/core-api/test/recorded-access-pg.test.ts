// access.ask / access.run (0178) on a real Postgres (BILLING_PG_URL, a migrated schema, a superuser; CI test-db sets it).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { copyAccessLog, expireAccessLog } from "../src/access-log.ts";
import { livePg } from "./parity/pg.ts";
import type { LivePg } from "./parity/pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const USER = "00000000-0000-4000-8000-00000000acc5";
let pg: LivePg | undefined;

/** Needed again after every refusal: the pool drops a connection that saw an error. */
const as = async (who: string): Promise<void> => {
  await pg?.query("RESET SESSION AUTHORIZATION");
  if (who !== "") {await pg?.query(`SET SESSION AUTHORIZATION ${who}`);}
};
const read = async (query: string): Promise<Array<unknown>> => {
  const asked = await pg?.query("SELECT access.ask('regression test', $1) AS number", [query]);
  const answer = await pg?.query("SELECT line FROM access.run($1) line", [Number(asked?.rows[0]?.number)]);
  return (answer?.rows ?? []).map((row) => row.line);
};

before(async () => {
  if (!URL_) {return;}
  pg = await livePg(URL_, 1);
  await pg.query("CREATE ROLE access_test_person");
  await pg.query("CREATE ROLE access_test_agent");
  await pg.query("GRANT access_people TO access_test_person");
  await pg.query("GRANT access_agents TO access_test_agent");
  await pg.query("INSERT INTO users (id, provider, provider_subject, display_name, plan, email, created_at) VALUES ($1::uuid, 'email', 'access-test', 'N', 'FREE', 'access@example.com', now())", [USER]);
  await pg.query(`CREATE FUNCTION public.access_test_write() RETURNS int LANGUAGE sql AS $$ UPDATE public.users SET plan = 'PRO' WHERE id = '${USER}' RETURNING 1 $$`);
  await pg.query("CREATE FUNCTION public.access_test_role() RETURNS text LANGUAGE sql AS $$ SELECT set_config('role', 'none', false) $$");
  await pg.query("CREATE FUNCTION public.access_test_hidden() RETURNS text LANGUAGE sql AS $$ SELECT password_hash FROM public.users LIMIT 1 $$");
});
after(async () => {
  if (!pg) {return;}
  await as("");
  for (const name of ["write", "role", "hidden"]) {await pg.query(`DROP FUNCTION IF EXISTS public.access_test_${name}()`);}
  await pg.query("DELETE FROM access.results WHERE read_id IN (SELECT id FROM access.reads WHERE who LIKE 'access_test_%')");
  await pg.query("DELETE FROM access.reads WHERE who LIKE 'access_test_%'");
  await pg.query("DELETE FROM users WHERE id = $1", [USER]);
  for (const role of ["person", "agent"]) {await pg.query(`DROP ROLE IF EXISTS access_test_${role}`);}
  await pg.close();
});

const mine = (column: string): string => `SELECT id, ${column} FROM users WHERE id = '${USER}'`;

test("a recorded read answers, and notes the rows and the user", { skip: !URL_ }, async () => {
  await as("access_test_person");
  assert.deepEqual(await read(mine("email")), [{ id: USER, email: "access@example.com" }]);
  await as("");
  const noted = await pg?.query("SELECT r.row_count, r.user_ids::text AS users FROM access.results r JOIN access.reads a ON a.id = r.read_id WHERE a.who = 'access_test_person'");
  assert.deepEqual(noted?.rows.map((row) => [Number(row.row_count), String(row.users)]), [[1, `{${USER}}`]]);
});

for (const who of ["access_test_person", "access_test_agent"]) {
  for (const [what, query, refusal] of [
    ["a function that writes", "SELECT public.access_test_write()", /read-only transaction/],
    ["a function that changes the role", "SELECT public.access_test_role()", /security-definer function/],
    ["a function that reads a hidden column", "SELECT public.access_test_hidden()", /permission denied/],
    ["a hidden column", mine("password_hash"), /permission denied/],
    ["SQL that arrives as text", "SELECT query_to_xml(current_setting('my.sql'), true, false, '')", /reads_query_check/],
  ] as const) {
    test(`${who} is refused ${what}`, { skip: !URL_ }, async () => {
      await as(who);
      await assert.rejects(read(query), refusal);
    });
  }
  test(`${who} cannot read around the record`, { skip: !URL_ }, async () => {
    for (const sql of ["SELECT id FROM users", "SELECT * FROM access.reads", "SELECT access.exec_reader('SELECT 1')", "CREATE TEMP TABLE t (a int)"]) {
      await as(who);
      await assert.rejects(pg?.query(sql) ?? Promise.resolve(), /permission denied/);
    }
    await as(who);
    await pg?.query("BEGIN");
    await assert.rejects(read("SELECT id FROM users"), /commit the request first/);
  });
}

test("scripts do not see what people wrote", { skip: !URL_ }, async () => {
  for (const [table, column] of [["users", "email"], ["users", "phone"], ["messages", "text"], ["calendar_events", "title"], ["sources", "ocr_text"]]) {
    await as("access_test_agent");
    await assert.rejects(read(`SELECT ${column} FROM ${table}`), /permission denied/, `${table}.${column}`);
  }
  await as("access_test_agent");
  assert.deepEqual(await read(mine("plan")), [{ id: USER, plan: "FREE" }]);
});

test("new record lines are copied once, also one that was committed late", { skip: !URL_ }, async () => {
  await as("");
  assert.ok(pg);
  const db = pg.query;
  const files: Array<{ key: string; text: string }> = [];
  const bucket = { put: async (key: string, value: Uint8Array) => { files.push({ key, text: new TextDecoder().decode(value) }); return {}; } };
  while (await copyAccessLog(db, bucket, new Date()) > 0) {/* earlier lines of this database */}
  const add = async (id: number): Promise<void> => {
    await pg?.query(`INSERT INTO access.reads (id, who, reason, query) OVERRIDING SYSTEM VALUE VALUES ($1, 'access_test_copy', 'regression test', 'SELECT ${id}')`, [id]);
  };
  files.length = 0;
  await add(900_002);
  assert.equal(await copyAccessLog(db, bucket, new Date()), 1);
  await add(900_001);
  assert.equal(await copyAccessLog(db, bucket, new Date()), 1);
  assert.equal(await copyAccessLog(db, bucket, new Date()), 0);
  assert.deepEqual(files.map((file) => [file.key.split("/")[0], file.text.includes("SELECT 90000"), file.text.includes("copied_at")]),
    [["reads", true, false], ["reads", true, false]]);
  await add(900_003);
  await assert.rejects(copyAccessLog(db, { put: async () => { throw new Error("bucket down"); } }, new Date()), /bucket down/);
  assert.equal(await copyAccessLog(db, bucket, new Date()), 1, "a failed copy is tried again");
});

test("records leave after the set days, from the database and the bucket", { skip: !URL_ }, async () => {
  await as("");
  assert.ok(pg);
  await pg.query(`INSERT INTO access.reads (id, who, at, reason, query, copied_at) OVERRIDING SYSTEM VALUE VALUES
    (900011, 'access_test_old', now() - interval '731 days', 'regression test', 'SELECT 1', now()),
    (900012, 'access_test_old', now() - interval '731 days', 'regression test', 'SELECT 1', NULL),
    (900013, 'access_test_old', now() - interval '729 days', 'regression test', 'SELECT 1', now())`);
  const now = new Date("2029-01-01T00:00:00.000Z");
  const keys = ["reads/2026-12-31T00:00:00.000Z-a.jsonl", "reads/2027-01-03T00:00:00.000Z-b.jsonl", "results/2026-12-31T00:00:00.000Z-c.jsonl"];
  const gone: Array<string> = [];
  const bucket = {
    list: async (options: { startAfter?: string }) => ({ objects: keys.flatMap((key) => (key > (options.startAfter ?? "") ? [{ key, size: 1, uploaded: now }] : [])), truncated: false }),
    delete: async (found: string | Array<string>) => { gone.push(...[found].flat()); },
  };
  await as("push_server");
  await expireAccessLog(pg.query, bucket, 730, now);
  await assert.rejects(expireAccessLog(pg.query, bucket, 30, now), /365 or more/);
  await as("");
  const left = await pg.query("SELECT id::text FROM access.reads WHERE who = 'access_test_old' ORDER BY id");
  assert.deepEqual(left.rows.map((row) => row.id), ["900012", "900013"]);
  assert.deepEqual(gone, [keys[0], keys[2]]);
});

test("the server's login changes rows, not tables, migrations or access records", { skip: !URL_ }, async () => {
  assert.ok(pg);
  for (const [query, refusal] of [
    ["CREATE TABLE public.access_test_made (id int)", /permission denied for schema public/],
    ["ALTER TABLE users ADD COLUMN access_test int", /must be owner/],
    ["INSERT INTO schema_migrations (name) VALUES ('access-test')", /permission denied/],
    ["DELETE FROM access.reads", /permission denied/],
    ["UPDATE access.reads SET reason = 'changed'", /permission denied/],
    ["SELECT access.ask('regression test', 'SELECT 1')", /permission denied/],
    ["DELETE FROM bot_audit_events", /permission denied/],
  ] as const) {
    await as("push_server");
    await assert.rejects(pg.query(query), refusal, query);
  }
  await as("push_server");
  const row = await pg.query("UPDATE users SET display_name = 'M' WHERE id = $1 RETURNING display_name", [USER]);
  assert.equal(row.rows[0]?.display_name, "M");
  // Checks the month partition with the owner's rights: only the owner may change grants on it.
  await pg.query("SELECT record_bot_audit_event(gen_random_uuid(), 'access.test', 'test', 'done', 'check', NULL, NULL, NULL, '{}', NULL, now())");
  await as("");
});
