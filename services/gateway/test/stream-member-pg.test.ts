// The stream's membership reads on a migrated Postgres (BILLING_PG_URL; CI test-db sets it).
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";

import { handle, resetLimits } from '../src/handler.ts';
import type { Deps, FrontEnv } from '../src/handler.ts';

const URL_ = process.env.BILLING_PG_URL;
const START = Date.parse("2026-10-18T00:00:00Z");

test("open streams of a company conversation close once the reader is no member", async (t) => {
  if (!URL_) {t.skip("BILLING_PG_URL is not set"); return;}
  const { livePg } = await import("../../core-api/test/parity/pg.ts");
  const pg = await livePg(URL_, 3);
  const [user, company, conversation, job] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const token = randomUUID();
  const join = () => pg.query("INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, 'MEMBER')", [company, user]);
  try {
    await pg.query("INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1, 'test', $2, 'a')", [user, user]);
    const hash = createHash("sha256").update(token).digest("hex");
    await pg.query("WITH rt AS (INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at) "
      + "VALUES ($1, $2, $3, now() + interval '1 day') RETURNING id) "
      + "INSERT INTO access_tokens (id, user_id, token_hash, refresh_token_id, expires_at) "
      + "SELECT $4, $2, $5, rt.id, now() + interval '1 day' FROM rt", [randomUUID(), user, randomUUID(), randomUUID(), hash]);
    await pg.query("INSERT INTO companies (id, name) VALUES ($1, 'c')", [company]);
    await join();
    await pg.query("INSERT INTO conversations (id, user_id, title, company_id) VALUES ($1, $2, 't', $3)", [conversation, user, company]);
    await pg.query("INSERT INTO ai_jobs (id, type, queue, user_id, status, max_attempts, payload, conversation_id) "
      + "VALUES ($1, 'chat', 'q:chat', $2, 'RUNNING', 3, '{}'::jsonb, $3)", [job, user, conversation]);

    const env: FrontEnv = {
      DATABASE_URL: URL_,
      CORE: { async fetch() { return Response.json({ data: { result: { value: { jobId: job } } } }, { status: 202 }); } },
      APP_ENV: "production",
      MANAGED_AI: "1",
      SSE_MAX_POLLS: "8",
    };
    const sent: Array<string> = [];
    const read = async (send: boolean, leave: boolean, known = false): Promise<number> => {
      if (!known) {resetLimits();}
      sent.length = 0;
      let at = START;
      let reads = 0;
      const deps: Deps = {
        sleep: async () => {},
        now: () => new Date(at),
        query: async (sql, params) => {
          sent.push(sql);
          if (!sql.includes("chat_events")) {return (await pg.query(sql, params)).rows;}
          reads += 1;
          at += 2000;
          if (leave && reads === 1) {await pg.query("DELETE FROM company_members WHERE user_id = $1", [user]);}
          return [{ id: reads, type: "token", payload: { text: "x" }, created_at: "2026-10-18T00:00:00Z" }];
        },
      };
      const url = `https://push-be.example/api/v1/conversations/${conversation}/messages/stream`;
      const headers = { authorization: `Bearer ${token}` };
      const res = await handle(send ? new Request(url, { method: "POST", headers, body: "{}" }) : new Request(`${url}/active`, { headers }), env, deps);
      assert.equal(res.status, 200);
      await res.text();
      return reads;
    };

    assert.equal(await read(false, false), 8, "a member reads on");
    // A token seen twice holds a rate lease: then the running job is read by a statement of its own.
    assert.equal(await read(false, false, true), 8);
    assert.equal(await read(false, true, true), 5);
    assert.ok(!sent.some((sql) => sql.startsWith("WITH auth AS")) && sent.some((sql) => sql.includes("AS job_id")));
    await join();
    assert.equal(await read(false, true), 5);
    await join();
    assert.equal(await read(true, false), 8);
    assert.equal(await read(true, true), 5);
  } finally {
    await pg.query("DELETE FROM users WHERE id = $1", [user]);
    await pg.query("DELETE FROM companies WHERE id = $1", [company]);
    await pg.close();
  }
});
