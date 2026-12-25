// chat_events_wait (migration 0190) on a migrated Postgres (BILLING_PG_URL), over more than one connection.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import type { LivePg } from "../../core-api/test/parity/pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";
const CALL = "SELECT id, type FROM chat_events_wait($1::uuid, $2, $3, 200)";
const WAITED = [{ id: null, type: null }];

let db: LivePg | undefined;
before(async () => { if (URL_) {db = await (await import("../../core-api/test/parity/pg.ts")).livePg(URL_, 5);} });
after(async () => { await db?.close(); });

/** A job row for events to hang on, and the removal of it, its events and its user. */
const newJob = async () => {
  const user = crypto.randomUUID();
  const job = crypto.randomUUID();
  await db!.query("INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1::uuid, 'test', $1::uuid::text, 'wait test')", [user]);
  await db!.query("INSERT INTO ai_jobs (id, type, queue, user_id, max_attempts, payload) VALUES ($1::uuid, 'chat', 'q:chat', $2::uuid, 1, '{}')", [job, user]);
  const remove = async () => {
    await db!.query("DELETE FROM ai_jobs WHERE id = $1::uuid", [job]);
    await db!.query("DELETE FROM users WHERE id = $1::uuid", [user]);
  };
  return { job, remove };
};

const emit = (job: string, type: string) => db!.query("INSERT INTO chat_events (job_id, type) VALUES ($1::uuid, $2)", [job, type]);

const call = async (job: string, waitMs: number, after_ = 0) => {
  const started = performance.now();
  const rows = (await db!.query(CALL, [job, after_, waitMs])).rows;
  return { rows, ms: performance.now() - started, ended: performance.now() };
};

test("a row another connection writes while the call waits arrives soon after it is written", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const { job, remove } = await newJob();
  const waiting = call(job, 2000);
  await new Promise((resolve) => { setTimeout(resolve, 1300); });
  await emit(job, "token");
  // The row is committed from here on.
  const written = performance.now();
  let answer = await waiting;
  // A slow insert can outlast the first wait; the gateway then calls again.
  for (let calls = 1; calls < 5 && answer.rows[0]?.id === null; calls++) {answer = await call(job, 2000);}
  const { rows, ended } = answer;
  assert.deepEqual(rows.map((row) => row.type), ["token"]);
  assert.ok(ended - written < 600, `${ended - written} ms`);
  await remove();
});

test("with no row the answer says so after the limit, and the limit is at most 2000 ms", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const short = await call(crypto.randomUUID(), 300);
  assert.deepEqual(short.rows, WAITED);
  assert.ok(short.ms >= 300 && short.ms < 800, `${short.ms} ms`);
  const long = await call(crypto.randomUUID(), 60_000);
  assert.deepEqual(long.rows, WAITED);
  assert.ok(long.ms >= 2000 && long.ms < 2600, `${long.ms} ms`);
});

test("rows that are there come at once", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const { job, remove } = await newJob();
  await emit(job, "done");
  const { rows, ms } = await call(job, 2000);
  assert.deepEqual(rows.map((row) => row.type), ["done"]);
  assert.ok(ms < 500, `${ms} ms`);
  await remove();
});

test("with every waiting place taken the call returns at once with no rows", async (t) => {
  if (!db) {return t.skip(SKIP);}
  await db.transaction!(async (query) => {
    await query("SELECT pg_advisory_xact_lock(190, place) FROM generate_series(0, 149) AS place");
    const { rows, ms } = await call(crypto.randomUUID(), 2000);
    assert.deepEqual(rows, []);
    assert.ok(ms < 500, `${ms} ms`);
  });
});

test("push_server may run it and PUBLIC may not", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const signature = "chat_events_wait(uuid, bigint, integer, integer)";
  const [row] = (await db.query(
    "SELECT has_function_privilege('push_server', $1, 'EXECUTE') AS server, "
    + "EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = $1::regprocedure AND a.grantee = 0) AS public", [signature])).rows;
  assert.deepEqual(row, { server: true, public: false });
});
