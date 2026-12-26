// Keys of runs that hold nothing any more, deleted by the hourly settlement (BILLING_PG_URL).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { settleDueRuns } from "../src/run-settle.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";
import { turnForRunJobs } from "../test-support/run-jobs.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = URL_ ? false : "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
let endTurn: (() => Promise<void>) | undefined;
before(async () => {
  if (!URL_) {return;}
  db = await botsPg(URL_);
  endTurn = await turnForRunJobs(db.pg);
});
after(async () => {
  await endTurn?.();
  await db?.close();
});

const settle = async (answer: number) => {
  const asked: Array<string> = [];
  const fetch: typeof globalThis.fetch = async (input) => {
    asked.push(String(input instanceof Request ? input.url : input).split("/keys/")[1] ?? "");
    return new Response(null, { status: answer });
  };
  await settleDueRuns({ env: { OPENROUTER_PROVISIONING_KEY: "provisioning" }, deps: { query: db!.pg.query, transaction: db!.pg.transaction, fetch } });
  return asked;
};

for (const table of ["code_run_credits", "project_run_credits"] as const) {
  const left = async (status: string, minutes: number) => {
    const user = await db!.person("PRO");
    const id = randomUUID();
    const at = new Date(Date.now() - minutes * 60_000).toISOString();
    if (table === "project_run_credits") {
      const project = randomUUID();
      await db!.pg.query("INSERT INTO project_blueprints (id, user_id, title, source, state) VALUES ($1, $2, 'Plan', 'GRAPH', 'IN_PROGRESS')", [project, user.id]);
      await db!.pg.query("INSERT INTO cli_runs (id, user_id, project_id, provider, prompt, payload_hash, state, runner) VALUES ($1, $2, $3, 'PUSH', 'p', 'h', 'FAILED', 'GITHUB_ACTIONS')", [id, user.id, project]);
    }
    const model = table === "code_run_credits";
    await db!.pg.query(
      `INSERT INTO ${table} (run_id, user_id, amount_micro, status, managed_key_hash, created_at, updated_at${model ? ", model" : ""})
       VALUES ($1, $2, 1, $3, $4, $5, $5${model ? ", 'm'" : ""})`, [id, user.id, status, `key-${id}`, at]);
    return { id, hash: `key-${id}` };
  };
  const revoked = async (id: string) => (await db!.pg.query(`SELECT key_revoked FROM ${table} WHERE run_id = $1`, [id])).rows[0].key_revoked;

  for (const [what, answer] of [["deletes", 204], ["does not know", 404]] as const) {
    test(`${table}: a key the provider ${what} is marked as done`, { skip }, async () => {
      const charged = await left("SETTLED", 90);
      const released = await left("RELEASED", 90);
      const young = await left("SETTLED", 30);
      const held = await left("RESERVED", 90);
      // Old enough by its last write, too new to be settled as a lost run.
      await db!.pg.query(`UPDATE ${table} SET created_at = now() WHERE run_id = $1`, [held.id]);
      const done = await left("SETTLED", 90);
      await db!.pg.query(`UPDATE ${table} SET key_revoked = true WHERE run_id = $1`, [done.id]);
      const asked = await settle(answer);
      assert.deepEqual([await revoked(charged.id), await revoked(released.id), await revoked(young.id), await revoked(held.id)], [true, true, false, false]);
      assert.ok(!asked.includes(young.hash) && !asked.includes(held.hash) && !asked.includes(done.hash));
    });
  }

  test(`${table}: a key the provider fails on is tried again in the next pass`, { skip }, async () => {
    const run = await left("SETTLED", 90);
    await settle(500);
    assert.equal(await revoked(run.id), false);
    assert.ok((await settle(204)).includes(run.hash));
    assert.equal(await revoked(run.id), true);
  });
}
