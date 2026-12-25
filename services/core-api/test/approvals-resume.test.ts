import assert from "node:assert/strict";
import { test } from "node:test";

import { handle } from '../src/handler.ts';
import type { CoreEnv, Deps } from '../src/handler.ts';
import { uuid5Url } from "../src/http.ts";
import { resetLimits } from "../src/ratelimit.ts";

const jsonOf = async <T>(res: Response): Promise<T> => {
  const value: T = await res.json();
  return value;
};

const USER = "12345678-1234-5678-1234-567812345678";
const CONV = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const APPROVAL = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const NOW = new Date("2026-10-22T00:00:00Z");
const SECRET = "internal-secret";
const OPTIONS = JSON.stringify([{ id: "approve", label: "실행" }, { id: "reject", label: "취소" }]);

type Row = Awaited<ReturnType<Deps["query"]>>["rows"][number];

const rows = (list: Array<Row>) => ({ rows: list, rowCount: list.length });

const env = (): CoreEnv => ({ APP_ENV: "production", AI_ORIGIN: "https://ai.example.test", INTERNAL_API_SECRET: SECRET });

const fakeDb = (approval: Row | null) => {
  const sqls: Array<string> = [];
  const payloads: Array<Row> = [];
  const state = { approval: approval ? { ...approval } : null, jobs: 0, payloads };
  const query: Deps["query"] = async (sql, params = []) => {
    sqls.push(sql);
    if (sql.includes("access_tokens")) {
      return rows([{ id: USER, display_name: "Ada", locale: "ko", plan: "PRO", created_at: "2026-01-02T03:04:05Z", token_expires_at: "2099-01-01T00:00:00Z" }]);
    }
    if (sql.includes("rate_limits")) {return rows([{ hits: 1 }]);}
    if (sql.includes("user_consents")) {return rows([{ reference_data: true }]);}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return rows([{ id: "idem" }]);}
    if (sql.includes("FROM users") && sql.includes("display_name")) {
      return rows([{ id: USER, display_name: "Ada", locale: "ko", plan: "PRO", created_at: NOW.toISOString() }]);
    }
    if (sql.startsWith("SELECT id, status, kind, options, job_id, expires_at")) {
      return rows(state.approval && params[0] === APPROVAL && params[1] === CONV && params[2] === USER ? [state.approval] : []);
    }
    if (sql.startsWith("UPDATE approvals SET status = $1")) {
      if (!state.approval || state.approval.status !== "PENDING") {return rows([]);}
      state.approval.status = String(params[0]);
      return rows([{ id: APPROVAL }]);
    }
    if (sql.startsWith("UPDATE approvals SET status = 'EXPIRED'")) {
      if (state.approval) {state.approval.status = "EXPIRED";}
      return rows([]);
    }
    if (sql.includes("FROM conversations c")) {
      return rows([{ company_id: null, company_plan: null, user_plan: "PRO", last: { ai: { provider: "OPENAI" }, access_mode: "AUTO" } }]);
    }
    if (sql.includes("INSERT INTO chat_jobs") && !sql.includes("WITH conv")) {
      state.jobs += 1;
      state.payloads.push(JSON.parse(String(params[3])));
      return rows([{ job_id: String(params[0]) }]);
    }
    if (sql.includes("INSERT INTO chat_jobs")) {
      state.jobs += 1;
      return rows([{ id: String(params[2]) }]);
    }
    return rows([]);
  };
  return { query, sqls, state };
};

const deps = (query: Deps["query"], woke: Array<string> = []): Deps => ({
  query,
  now: () => NOW,
  fetch: async (input) => {
    woke.push(String(input));
    return new Response("{}", { status: 200 });
  },
});

const resolve = (optionId: string, key = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"): Request =>
  new Request(`https://core.example/api/v1/conversations/${CONV}/approvals/${APPROVAL}`, {
    method: "POST",
    headers: { authorization: "Bearer t", "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify({ optionId }),
  });

const pending = (extra: Row = {}) => ({
  id: APPROVAL, status: "PENDING", kind: "TOOL_ACTION", options: OPTIONS, job_id: "job-1",
  expires_at: "2026-10-23T00:00:00Z", ...extra,
});

test("approving a tool card queues one resume job and the second answer is 409", async () => {
  resetLimits();
  const db = fakeDb(pending());
  const woke: Array<string> = [];
  const res = await handle(resolve("approve"), env(), deps(db.query, woke));
  assert.equal(res.status, 202);
  const body = await jsonOf<{ data: { id: string; status: string; optionId: string; jobId: string } }>(res);
  assert.equal(body.data.status, "APPROVED");
  assert.equal(body.data.optionId, "approve");
  assert.match(body.data.jobId, /^[0-9a-f-]{36}$/);
  assert.equal(db.state.jobs, 1);
  assert.deepEqual(woke, ["https://ai.example.test/internal/chat/schedule"]);
  assert.deepEqual(db.state.payloads[0], {
    lang: "ko",
    ai: { provider: "OPENAI" }, access_mode: "AUTO", text: "", resume: { approvalId: APPROVAL, optionId: "approve" },
  });

  resetLimits();
  const again = await handle(resolve("approve", "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee"), env(), deps(db.query));
  assert.equal(again.status, 409);
  assert.equal((await jsonOf<{ error: { code: string } }>(again)).error.code, "APPROVAL_ALREADY_RESOLVED");
  assert.equal(db.state.jobs, 1);
});

test("an expired card is 410 and is marked EXPIRED", async () => {
  resetLimits();
  const db = fakeDb(pending({ expires_at: "2026-10-21T00:00:00Z" }));
  const res = await handle(resolve("approve"), env(), deps(db.query));
  assert.equal(res.status, 410);
  assert.equal((await jsonOf<{ error: { code: string } }>(res)).error.code, "APPROVAL_EXPIRED");
  assert.equal(db.state.approval?.status, "EXPIRED");
  assert.equal(db.state.jobs, 0);
});

test("rejecting a tool card still resumes so the model hears the rejection", async () => {
  resetLimits();
  const db = fakeDb(pending());
  const res = await handle(resolve("reject"), env(), deps(db.query));
  assert.equal(res.status, 202);
  assert.equal((await jsonOf<{ data: { status: string } }>(res)).data.status, "REJECTED");
  assert.equal(db.state.jobs, 1);
});

test("a jobless document card does not enqueue, and someone else's card is 404", async () => {
  const legacy = () => pending({
    kind: "DOCUMENT_EDIT", job_id: null, expires_at: null,
    options: JSON.stringify([{ id: "apply", label: "적용" }, { id: "skip", label: "그대로 두기" }]),
  });
  resetLimits();
  const skipped = fakeDb(legacy());
  const skip = await handle(resolve("skip"), env(), deps(skipped.query));
  assert.equal(skip.status, 200);
  assert.deepEqual((await jsonOf<{ data: unknown }>(skip)).data, { id: APPROVAL, status: "APPROVED", optionId: "skip" });
  assert.equal(skipped.state.jobs, 0);

  resetLimits();
  const applied = fakeDb(legacy());
  const apply = await handle(resolve("apply"), env(), deps(applied.query));
  assert.equal(apply.status, 200);
  assert.deepEqual((await jsonOf<{ data: unknown }>(apply)).data, { id: APPROVAL, status: "APPROVED", optionId: "apply" });
  assert.equal(applied.state.jobs, 0);

  resetLimits();
  const missing = await handle(resolve("approve"), env(), deps(fakeDb(null).query));
  assert.equal(missing.status, 404);

  resetLimits();
  const unknown = await handle(resolve("nope"), env(), deps(fakeDb(pending()).query));
  assert.equal(unknown.status, 400);
});

test("a new message rejects waiting tool cards but not resume or employer gates", async () => {
  resetLimits();
  const db = fakeDb(null);
  const res = await handle(new Request(`https://core.example/api/v1/conversations/${CONV}/messages`, {
    method: "POST",
    headers: { authorization: "Bearer t", "content-type": "application/json", "idempotency-key": "cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee" },
    body: JSON.stringify({ text: "다른 얘기", accessMode: "AUTO" }),
  }), env(), deps(db.query));
  assert.equal(res.status, 202);
  const insert = db.sqls.find((sql) => sql.includes("INSERT INTO chat_jobs")) || "";
  assert.match(insert, /UPDATE approvals SET status = 'REJECTED'/);
  assert.match(insert, /kind NOT IN \('RESUME_GATE', 'EMPLOYER_GATE'\)/);
});

const request = (headers: Record<string, string>): Request => new Request(`https://core.example/api/v1/conversations/${CONV}/resume-jobs`, {
  method: "POST",
  headers: { "content-type": "application/json", "idempotency-key": "dddddddd-bbbb-4ccc-8ddd-eeeeeeeeeeee", ...headers },
  body: JSON.stringify({ resume: { gate: "analyze", auto: true } }),
});

test("the resume-jobs path is gone", async () => {
  resetLimits();
  const db = fakeDb(null);
  const acted = await handle(request({ "x-push-internal-secret": SECRET, "x-push-act-as": USER }), env(), deps(db.query));
  assert.equal(acted.status, 403);
  assert.equal(db.state.jobs, 0);
  resetLimits();
  const user = await handle(request({ authorization: "Bearer t" }), env(), deps(db.query));
  assert.equal(user.status, 404);
  assert.equal(db.state.jobs, 0);
});

test("optionIds answers every selected id and stores the first", async () => {
  resetLimits();
  const db = fakeDb(pending({
    options: JSON.stringify([{ id: "b", label: "B" }, { id: "a", label: "A" }]),
  }));
  const keys: Array<unknown> = [];
  const query: Deps["query"] = async (sql, params = []) => {
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {keys.push(params[3]);}
    return db.query(sql, params);
  };
  const res = await handle(new Request(`https://core.example/api/v1/conversations/${CONV}/approvals/${APPROVAL}`, {
    method: "POST",
    headers: { authorization: "Bearer t", "content-type": "application/json" },
    body: JSON.stringify({ optionIds: ["b", "a"] }),
  }), env(), deps(query));
  assert.equal(res.status, 202);
  const body = await jsonOf<{ data: { optionId: string; optionIds: Array<string>; jobId: string } }>(res);
  assert.equal(body.data.optionId, "b");
  assert.deepEqual(body.data.optionIds, ["b", "a"]);
  assert.match(body.data.jobId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(db.state.payloads[0], {
    lang: "ko",
    ai: { provider: "OPENAI" }, access_mode: "AUTO", text: "",
    resume: { approvalId: APPROVAL, optionId: "b", optionIds: ["b", "a"] },
  });
  const update = db.sqls.find((sql) => sql.startsWith("UPDATE approvals SET status = $1")) || "";
  assert.match(update, /option_id/);
  assert.deepEqual(keys, [await uuid5Url(`push:approval-answer:${APPROVAL}:b,a`)]);
});

test("an unknown id in optionIds is rejected", async () => {
  resetLimits();
  const res = await handle(new Request(`https://core.example/api/v1/conversations/${CONV}/approvals/${APPROVAL}`, {
    method: "POST",
    headers: { authorization: "Bearer t", "content-type": "application/json", "idempotency-key": "ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee" },
    body: JSON.stringify({ optionId: "approve", optionIds: ["approve", "nope"] }),
  }), env(), deps(fakeDb(pending()).query));
  assert.equal(res.status, 400);
  const body = await jsonOf<{ error: { details: { field?: string } | null } }>(res);
  assert.equal(body.error.details?.field, "optionIds");
});

test("an answer without Idempotency-Key uses a key derived from the card and option", async () => {
  resetLimits();
  const db = fakeDb(pending());
  const keys: Array<unknown> = [];
  const query: Deps["query"] = async (sql, params = []) => {
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {keys.push(params[3]);}
    return db.query(sql, params);
  };
  const res = await handle(new Request(`https://core.example/api/v1/conversations/${CONV}/approvals/${APPROVAL}`, {
    method: "POST",
    headers: { authorization: "Bearer t", "content-type": "application/json" },
    body: JSON.stringify({ optionId: "approve" }),
  }), env(), deps(query));
  assert.equal(res.status, 202);
  assert.deepEqual(keys, [await uuid5Url(`push:approval-answer:${APPROVAL}:approve`)]);

  resetLimits();
  const other = await handle(new Request("https://core.example/api/v1/conversations", {
    method: "POST",
    headers: { authorization: "Bearer t", "content-type": "application/json" },
    body: JSON.stringify({ title: "x" }),
  }), env(), deps(query));
  assert.equal(other.status, 400);
});

test("with QUEUE_BACKEND=redis a resume job goes through enqueueJob with a credit hold and a dispatcher kick", async () => {
  resetLimits();
  const db = fakeDb(pending());
  const sqls: Array<{ sql: string; params: Array<unknown> }> = [];
  const kicked: Array<string> = [];
  const query: Deps["query"] = async (sql, params = []) => {
    sqls.push({ sql, params });
    if (sql.includes("FROM conversations c")) {
      return { rows: [{ company_id: null, company_plan: null, user_plan: "PRO", last: { ai: { provider: "OPENAI" }, access_mode: "AUTO", text: "지원해줘" } }], rowCount: 1 };
    }
    if (sql.includes("balance_after")) {return { rows: [{ balance_after: "100000000" }], rowCount: 1 };}
    if (sql.includes("INSERT INTO ai_jobs")) {return { rows: [{ id: String(params[0]), queue: String(params[2]) }], rowCount: 1 };}
    return db.query(sql, params);
  };
  const res = await handle(resolve("approve"), { ...env(), QUEUE_BACKEND: "redis", DISPATCH_ORIGIN: "https://dispatch.test", DISPATCH_SECRET: "d" }, {
    query,
    now: () => NOW,
    fetch: async (input) => {
      kicked.push(String(input));
      return new Response("{}", { status: 200 });
    },
  });
  assert.equal(res.status, 202);
  const insert = sqls.find((item) => item.sql.includes("INSERT INTO ai_jobs"));
  assert.ok(insert);
  assert.match(insert.sql, /INSERT INTO credit_reservations/);
  assert.equal(insert.params[1], "chat");
  assert.equal(insert.params[8], `approval:${APPROVAL}`);
  const payload = JSON.parse(String(insert.params[7]));
  assert.deepEqual(payload, { lang: "ko", ai: { provider: "OPENAI" }, access_mode: "AUTO", text: "", resume: { approvalId: APPROVAL, optionId: "approve" } });
  assert.ok(!sqls.some((item) => item.sql.includes("INSERT INTO chat_jobs")));
  assert.ok(sqls.some((item) => item.sql.includes("INSERT INTO chat_events")));
  assert.deepEqual(kicked, ["https://dispatch.test/internal/kick"]);
});

test("with QUEUE_BACKEND=redis a new message still rejects waiting tool cards", async () => {
  resetLimits();
  const db = fakeDb(null);
  const query: Deps["query"] = async (sql, params = []) => {
    if (sql.includes("FROM conversations c LEFT JOIN companies")) {
      return { rows: [{ id: CONV, company_id: null, company_plan: null, user_plan: "PRO" }], rowCount: 1 };
    }
    if (sql.includes("balance_after")) {return { rows: [{ balance_after: "100000000" }], rowCount: 1 };}
    if (sql.includes("INSERT INTO ai_jobs")) {return { rows: [{ id: String(params[0]), queue: String(params[2]) }], rowCount: 1 };}
    if (sql.startsWith("WITH conv")) {
      db.sqls.push(sql);
      return { rows: [{ id: CONV }], rowCount: 1 };
    }
    return db.query(sql, params);
  };
  const res = await handle(new Request(`https://core.example/api/v1/conversations/${CONV}/messages`, {
    method: "POST",
    headers: { authorization: "Bearer t", "content-type": "application/json", "idempotency-key": "eeeeeeee-bbbb-4ccc-8ddd-eeeeeeeeeeee" },
    body: JSON.stringify({ text: "다른 얘기", accessMode: "AUTO" }),
  }), { ...env(), QUEUE_BACKEND: "redis" }, deps(query));
  assert.equal(res.status, 202);
  const message = db.sqls.find((sql) => sql.startsWith("WITH conv")) || "";
  assert.match(message, /UPDATE approvals SET status = 'REJECTED'/);
});

test("accepts submit with section ids stored in options", async () => {
  resetLimits();
  const options = JSON.stringify([
    { id: "submit", label: "다음" },
    { id: "resume", label: "이력서" },
    { id: "portfolio", label: "포트폴리오" },
    { id: "concise", label: "짧게" },
    { id: "preserve", label: "원래 말투로" },
  ]);
  const db = fakeDb(pending({ kind: "RESUME_GATE", job_id: null, options }));
  const res = await handle(new Request(`https://core.example/api/v1/conversations/${CONV}/approvals/${APPROVAL}`, {
    method: "POST",
    headers: { authorization: "Bearer t", "content-type": "application/json", "idempotency-key": "99999999-bbbb-4ccc-8ddd-eeeeeeeeeeee" },
    body: JSON.stringify({ optionId: "submit", optionIds: ["submit", "resume", "concise"] }),
  }), env(), deps(db.query));
  assert.equal(res.status, 202);
  const body = await jsonOf<{ data: { status: string; optionId: string; optionIds: Array<string>; jobId: string } }>(res);
  assert.equal(body.data.status, "APPROVED");
  assert.equal(body.data.optionId, "submit");
  assert.deepEqual(body.data.optionIds, ["submit", "resume", "concise"]);
  assert.deepEqual(db.state.payloads[0].resume, {
    approvalId: APPROVAL,
    optionId: "submit",
    optionIds: ["submit", "resume", "concise"],
  });
});
