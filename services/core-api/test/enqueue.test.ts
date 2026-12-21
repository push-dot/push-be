import assert from "node:assert/strict";
import { test } from "node:test";

import type { Query, Row } from "../src/db.ts";
import { HttpError, errorOf } from "../src/http.ts";
import { checkBackpressure } from "../src/jobs/backpressure.ts";
import { estimateMicro, queueDepthLimit, queueFor } from "../src/jobs/config.ts";
import { availableMicro, enqueueJob, kickDispatcher, withDispatcher } from "../src/jobs/enqueue.ts";

const jsonOf = <T>(res: Response): Promise<T> => res.json();

const USER = "11111111-1111-4111-8111-111111111111";
const COMPANY = "22222222-2222-4222-8222-222222222222";

const scripted = (
  rowsFor: (sql: string, params: Array<unknown>) => Row | null,
  calls: Array<string>,
): Query => async (sql, params = []) => {
  calls.push(sql);
  const row = rowsFor(sql, params);
  return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
};

const funded = (calls: Array<string>, balance: bigint): Query => scripted((sql, params): Row | null => {
  if (sql.includes("idempotency_key") && sql.includes("FROM ai_jobs")) {return null;}
  if (sql.includes("billing_ledger")) {return { balance_after: balance.toString() };}
  if (sql.includes("ai_usage")) {return { settled: "0" };}
  if (sql.includes("SUM") && sql.includes("credit_reservations")) {return { reserved: "0" };}
  if (sql.includes("INSERT INTO ai_jobs")) {return { id: String(params[0]), queue: String(params[2]) };}
  return null;
}, calls);

test("enqueue reserves credits, writes job and outbox in one transaction", async () => {
  const calls: Array<string> = [];
  const out = await enqueueJob(funded(calls, estimateMicro("chat", "FREE")), {
    type: "chat",
    userId: USER,
    plan: "FREE",
    payload: { text: "hi" },
  });
  assert.equal(out.queue, "q:chat");
  assert.match(out.jobId, /^[0-9a-f-]{36}$/);
  const writes = calls.filter((sql) => sql.includes("INSERT INTO") && !sql.includes("INSERT INTO billing_ledger"));
  assert.equal(writes.length, 1);
  assert.match(writes[0], /INSERT INTO ai_jobs/);
  assert.match(writes[0], /INSERT INTO credit_reservations/);
  assert.match(writes[0], /INSERT INTO outbox/);
  assert.equal(queueFor("chat", "FREE", "PERSONAL"), "q:chat");
});

test("enqueue routes employer PRO to q:agent:priority", async () => {
  const calls: Array<string> = [];
  const out = await enqueueJob(funded(calls, estimateMicro("employer_ai", "PRO")), {
    type: "employer_ai",
    userId: USER,
    companyId: COMPANY,
    plan: "PRO",
    payload: {},
  });
  assert.equal(out.queue, "q:agent:priority");
  assert.equal(queueFor("employer_ai", "PRO", "EMPLOYER"), "q:agent:priority");
});

test("employer turns go to the push-agent queues and consumer chat stays on the push-bot queues", () => {
  assert.equal(queueFor("employer_ai", "FREE", "EMPLOYER"), "q:agent");
  assert.equal(queueFor("employer_ai", "BASIC", "EMPLOYER"), "q:agent");
  assert.equal(queueFor("employer_ai", "ULTRA", "EMPLOYER"), "q:agent:priority");
  assert.equal(queueFor("chat", "PRO", "PERSONAL"), "q:chat");
  assert.equal(queueFor("chat", "ULTRA", "PERSONAL"), "q:chat:priority");
  for (const plan of ["FREE", "BASIC", "PRO", "ULTRA"] as const) {
    assert.equal(queueFor("document", plan, "PERSONAL"), "q:document");
    assert.equal(queueFor("fit", plan, "PERSONAL"), "q:document");
  }
});

test("enqueue rejects when reservation exceeds balance with 402 INSUFFICIENT_CREDITS", async () => {
  const calls: Array<string> = [];
  const need = estimateMicro("chat", "FREE");
  await assert.rejects(
    () => enqueueJob(funded(calls, need - 1n), {
      type: "chat",
      userId: USER,
      plan: "FREE",
      payload: {},
      now: new Date("2026-10-22T00:00:00Z"),
    }),
    (err: unknown) => {
      assert.ok(err instanceof HttpError);
      assert.equal(err.status, 402);
      assert.equal(err.code, "INSUFFICIENT_CREDITS");
      const details = err.details;
      assert.ok(typeof details === "object" && details !== null && "resetAt" in details);
      assert.equal(details.resetAt, "2026-11-01T00:00:00.000Z");
      return true;
    },
  );
  assert.equal(calls.some((sql) => sql.includes("INSERT INTO ai_jobs")), false);
});

test("enqueue refuses a new job with 503 NEEDS_PERSON while a provider block is open", async () => {
  const calls: Array<string> = [];
  const db = scripted((sql, params): Row | null => {
    if (sql.includes("FROM provider_blocks")) {return { cause: "provider_credit" };}
    if (sql.includes("INSERT INTO ai_jobs")) {return { id: String(params[0]), queue: String(params[2]) };}
    return null;
  }, calls);
  await assert.rejects(
    () => enqueueJob(db, { type: "chat", userId: USER, plan: "FREE", payload: {} }),
    (err: unknown) => {
      assert.ok(err instanceof HttpError);
      assert.equal(err.status, 503);
      assert.equal(err.code, "NEEDS_PERSON");
      const details = err.details;
      assert.ok(typeof details === "object" && details !== null && "cause" in details && "retryAfterSec" in details);
      assert.equal(details.cause, "provider_credit");
      assert.equal(details.retryAfterSec, 60);
      const res = errorOf(err, "rid");
      assert.equal(res.status, 503);
      assert.equal(res.headers.get("retry-after"), "60");
      return true;
    },
  );
  assert.equal(calls.some((sql) => sql.includes("INSERT INTO ai_jobs")), false);
});

test("enqueue proceeds when no provider block is open", async () => {
  const calls: Array<string> = [];
  const out = await enqueueJob(funded(calls, 10_000_000n), {
    type: "chat", userId: USER, plan: "FREE", payload: {},
  });
  assert.equal(out.queue, "q:chat");
  assert.equal(calls.some((sql) => sql.includes("FROM provider_blocks")), true);
  assert.equal(calls.some((sql) => sql.includes("INSERT INTO ai_jobs")), true);
});

test("a notify job still enqueues while a provider block is open", async () => {
  const calls: Array<string> = [];
  const db = scripted((sql, params): Row | null => {
    if (sql.includes("FROM provider_blocks")) {return { cause: "provider_auth" };}
    if (sql.includes("INSERT INTO ai_jobs")) {return { id: String(params[0]), queue: String(params[2]) };}
    return null;
  }, calls);
  const out = await enqueueJob(db, { type: "notify", userId: USER, plan: "FREE", payload: {} });
  assert.equal(out.queue, "q:notify");
  assert.equal(calls.some((sql) => sql.includes("FROM provider_blocks")), false);
  assert.equal(calls.some((sql) => sql.includes("INSERT INTO ai_jobs")), true);
});

test("every AI job reserves credits", async () => {
  for (const type of ["chat", "employer_ai", "document", "fit"] as const) {
    const calls: Array<string> = [];
    await enqueueJob(funded(calls, 10_000_000n), {
      type, userId: USER, companyId: type === "employer_ai" ? COMPANY : undefined, plan: "PRO", payload: {},
    });
    assert.match(calls.find((sql) => sql.includes("INSERT INTO ai_jobs")) || "", /INSERT INTO credit_reservations/, type);
  }
});

test("same idempotencyKey returns the existing jobId", async () => {
  const calls: Array<string> = [];
  const tx = scripted((sql): Row | null => {
    if (sql.includes("idempotency_key") && sql.includes("FROM ai_jobs")) {
      return { id: "33333333-3333-4333-8333-333333333333", queue: "q:chat" };
    }
    return null;
  }, calls);
  const out = await enqueueJob(tx, {
    type: "chat",
    userId: USER,
    plan: "FREE",
    payload: {},
    idempotencyKey: "same-key",
  });
  assert.equal(out.jobId, "33333333-3333-4333-8333-333333333333");
  assert.equal(out.queue, "q:chat");
  assert.equal(calls.some((sql) => sql.includes("INSERT INTO")), false);
});

test("backpressure admits a job at exactly the plan depth and refuses the next one", async () => {
  for (const plan of ["FREE", "BASIC", "PRO", "ULTRA"] as const) {
    const limit = queueDepthLimit(plan);
    const at: Query = async () => ({ rows: [{ n: limit }], rowCount: 1 });
    const over: Query = async () => ({ rows: [{ n: limit + 1 }], rowCount: 1 });
    assert.equal((await checkBackpressure(at, "q:chat", plan, { userId: USER })).ok, true);
    assert.equal((await checkBackpressure(over, "q:chat", plan, { userId: USER })).ok, false);
  }
});

test("backpressure returns 429 QUEUE_BUSY with Retry-After over threshold for FREE but not ULTRA", async () => {
  const depth = queueDepthLimit("FREE") + 1;
  const owned: Array<Array<unknown>> = [];
  const db: Query = async (sql, params) => {
    if (sql.includes("user_id")) {
      owned.push(params ?? []);
      return { rows: [{ n: 4 }], rowCount: 1 };
    }
    return { rows: [{ n: depth }], rowCount: 1 };
  };
  const free = await checkBackpressure(db, "q:chat", "FREE", { userId: USER });
  const ultra = await checkBackpressure(db, "q:chat", "ULTRA", { userId: USER });
  assert.equal(free.ok, false);
  if (free.ok) {return;}
  assert.equal(ultra.ok, true);
  assert.equal(queueDepthLimit("ULTRA") > depth, true);
  assert.equal(free.ahead, 4);
  assert.deepEqual(owned, [["q:chat", USER, null]]);
  await checkBackpressure(db, "q:chat", "FREE", { userId: USER, companyId: COMPANY });
  assert.deepEqual(owned[1], ["q:chat", USER, COMPANY]);
  const err = new HttpError(429, "QUEUE_BUSY", "queue is busy", { retryAfterSec: free.retryAfterSec });
  const res = errorOf(err, "rid");
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), String(free.retryAfterSec));
  const body = await jsonOf<{ error: { code: string } }>(res);
  assert.equal(body.error.code, "QUEUE_BUSY");
});

test("balance counts RESERVED without the 10-minute window", async () => {
  const calls: Array<string> = [];
  const tx = scripted((sql): Row | null => {
    assert.equal(sql.includes("10 minutes"), false);
    if (sql.includes("billing_ledger")) {return { balance_after: "100" };}
    if (sql.includes("ai_usage")) {return { settled: "30" };}
    if (sql.includes("credit_reservations")) {return { reserved: "25" };}
    return null;
  }, calls);
  assert.equal(await availableMicro(tx, USER), 45n);
  assert.equal(calls.some((sql) => sql.includes("RESERVED")), true);
  assert.equal(calls.some((sql) => sql.includes("SETTLED")), true);
});

test("enqueue grants the plan's monthly credits before reserving, so a new FREE user can chat", async () => {
  const calls: Array<string> = [];
  const grants: Array<Array<unknown>> = [];
  let ledger: string | null = null;
  const q = scripted((sql, params): Row | null => {
    if (sql.includes("idempotency_key") && sql.includes("FROM ai_jobs")) {return null;}
    if (sql.includes("INSERT INTO billing_ledger")) {
      grants.push(params);
      ledger = String(params[2]);
      return null;
    }
    if (sql.includes("billing_ledger")) {return (ledger === null || ledger === undefined) ? null : { balance_after: ledger };}
    if (sql.includes("ai_usage")) {return { settled: "0" };}
    if (sql.includes("SUM") && sql.includes("credit_reservations")) {return { reserved: "0" };}
    if (sql.includes("INSERT INTO ai_jobs")) {return { id: String(params[0]), queue: String(params[2]) };}
    return null;
  }, calls);
  const out = await enqueueJob(q, {
    type: "chat", userId: USER, plan: "FREE", payload: {}, now: new Date("2026-10-22T00:00:00Z"),
  });
  assert.equal(out.queue, "q:chat");
  assert.equal(grants.length, 1);
  assert.equal(grants[0][1], USER);
  assert.equal(grants[0][2], 1_800_000);
  assert.equal(grants[0][3], "monthly:2026-10");
});

test("employer jobs grant the company plan", async () => {
  const calls: Array<string> = [];
  await enqueueJob(funded(calls, 10_000_000n), {
    type: "employer_ai", userId: USER, companyId: COMPANY, plan: "PRO", payload: {}, now: new Date("2026-10-22T00:00:00Z"),
  });
  assert.ok(calls.some((sql) => sql.includes("INSERT INTO billing_ledger") && sql.includes("company_id")));
});

test("a live-owner enqueue refuses to run without a transaction, where its lock would not hold", async () => {
  const calls: Array<string> = [];
  await assert.rejects(
    enqueueJob(funded(calls, estimateMicro("chat", "FREE")), { type: "chat", userId: USER, plan: "FREE", payload: {}, liveOwner: true }),
    (error: unknown) => error instanceof HttpError && error.status === 500);
  assert.equal(calls.some((sql) => sql.includes("INSERT INTO ai_jobs")), false);
});

test("a failed dispatcher kick is retried once", async () => {
  const hits: Array<string> = [];
  const flaky = async (input: RequestInfo | URL): Promise<Response> => {
    hits.push(String(input));
    if (hits.length === 1) {throw new Error("connection reset");}
    return new Response("{}", { status: 200 });
  };
  await withDispatcher({ DISPATCH_ORIGIN: "http://dispatch.test", DISPATCH_SECRET: "s" }, flaky, () => kickDispatcher("q:notify"));
  assert.deepEqual(hits, ["http://dispatch.test/internal/kick", "http://dispatch.test/internal/kick"]);
});

test("a kick that fails twice stops after the retry", async () => {
  let hits = 0;
  const down = async (): Promise<Response> => {
    hits += 1;
    return new Response("{}", { status: 503 });
  };
  await withDispatcher({ DISPATCH_ORIGIN: "http://dispatch.test", DISPATCH_SECRET: "s" }, down, () => kickDispatcher("q:notify"));
  assert.equal(hits, 2);
});

test("a hung dispatcher kick times out and the retry still goes out", async () => {
  const hits: Array<string> = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    hits.push(hits.length === 0 ? "hung" : "ok");
    if (hits.length > 1) {return new Response("{}", { status: 200 });}
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });
  };
  await withDispatcher({ DISPATCH_ORIGIN: "http://dispatch.test" }, fetchImpl, () => kickDispatcher("q:notify"));
  assert.deepEqual(hits, ["hung", "ok"]);
});

test("chat reserve covers the p95 settled chat job at each plan's model price", () => {
  // p95 of 226 staging ai_usage jobs re-priced at services/ai MODEL_MICRO_PER_1M (see test_model_prices.py).
  assert.equal(estimateMicro("chat", "FREE") >= 120_556n, true);
  assert.equal(estimateMicro("chat", "PRO") >= 581_646n, true);
  assert.equal(estimateMicro("chat", "ULTRA") >= 1_163_292n, true);
});
