import assert from "node:assert/strict";
import { test } from "node:test";

import { handle, resetLimits } from '../src/handler.ts';
import type { Deps, FrontEnv, Query } from '../src/handler.ts';
import { complete } from "./fakes.ts";
import {
  CONVERSATION_STATUS, LAST_LINE, LAST_MSG_LATERAL, liveOwnerJoin,
  personalOwnerPc,
} from "../src/middleware/ratelimit-sql.ts";
import { encodeCursor } from "../src/time.ts";
import type { JsonObject } from "../src/types.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const COMPANY = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const NEEDS_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const RUNNING_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const DONE_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const POSTING_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const APP_ID = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const NOW = new Date("2026-10-18T00:00:00Z");
const RAW_Q = String.raw`100%_a\b`;
const ESCAPED_Q = String.raw`%100\%\_a\\b%`;
const LONG_PREVIEW = "가".repeat(160);

type Fixture = {
  id: string;
  revision: number;
  application_id: string | null;
  title: string;
  pinned: boolean;
  created_at: string;
  updated_at: string;
  posting_id: string | null;
  display_name: string | null;
  preview: string;
  status: string;
  last_line: string | null;
  queue_position: number | null;
};

const FIXTURES: Array<Fixture> = [
  {
    id: RUNNING_ID,
    revision: 2,
    application_id: APP_ID,
    title: "작업 중",
    pinned: false,
    created_at: "2026-10-18T00:00:00Z",
    updated_at: "2026-10-16T00:00:00Z",
    posting_id: null,
    display_name: "Ada",
    preview: "still going",
    status: "RUNNING",
    last_line: "이력서 읽기 · 김서준_이력서.pdf",
    queue_position: 3,
  },
  {
    id: NEEDS_ID,
    revision: 4,
    application_id: null,
    title: "승인 대기",
    pinned: true,
    created_at: "2026-10-15T00:00:00Z",
    updated_at: "2026-10-17T00:00:00Z",
    posting_id: POSTING_ID,
    display_name: "Bea",
    preview: LONG_PREVIEW,
    status: "NEEDS_APPROVAL",
    last_line: "이 공고에 지원해요",
    queue_position: null,
  },
  {
    id: DONE_ID,
    revision: 1,
    application_id: null,
    title: "끝",
    pinned: false,
    created_at: "2026-10-14T00:00:00Z",
    updated_at: "2026-10-14T00:00:00Z",
    posting_id: null,
    display_name: null,
    preview: "",
    status: "DONE",
    last_line: null,
    queue_position: null,
  },
];

const env = (): FrontEnv => ({
  DATABASE_URL: "postgres://example",
  CORE: { async fetch() { throw new Error("core should not be called"); } },
  APP_ENV: "production",
  MANAGED_AI: "1",
  SSE_MAX_POLLS: "3",
});

const deps = (query: Query): Deps => ({
  query: complete(query),
  sleep: async () => {},
  now: () => NOW,
});

const ordersByUpdated = (sql: string): boolean =>
  /ORDER BY\s+(?:c\.|page\.)?updated_at DESC/.test(sql);

type Row = Awaited<ReturnType<Query>>[number];

const rowsFor = (sql: string): Array<JsonObject> => {
  const key = ordersByUpdated(sql) ? "updated_at" : "created_at";
  const cut = sql.includes("left(last_msg.text, 140)");
  return [...FIXTURES].sort((a, b) => {
    if (a[key] === b[key]) {return a.id < b.id ? 1 : -1;}
    return a[key] < b[key] ? 1 : -1;
  }).map((row) => ({
    id: row.id,
    revision: row.revision,
    application_id: row.application_id,
    title: row.title,
    pinned: row.pinned,
    created_at: row.created_at,
    updated_at: row.updated_at,
    posting_id: row.posting_id,
    display_name: row.display_name,
    last_message_preview: cut ? row.preview.slice(0, 140) : row.preview,
    status: row.status,
    last_line: row.last_line,
    queue_position: row.queue_position,
  }));
};

const authRow = (): Row => ({
  id: USER,
  display_name: "Ada",
  locale: "ko",
  created_at: "2026-01-02T03:04:05Z",
  expires_at: "2099-01-01T00:00:00Z",
  is_employer: true,
  company_id: COMPANY,
  company_role: "MEMBER",
  hits: 1,
});

const listQuery = (seen: Array<[string, Array<unknown>]>): Query => {
  return async (sql, params) => {
    seen.push([sql, params]);
    if (sql.includes("access_tokens")) {
      return [{ ...authRow(), rows: rowsFor(sql) }];
    }
    if (sql.includes("FROM users")) {return [authRow()];}
    if (sql.includes("rate_limits")) {return [{ hits: 1 }];}
    if (sql.includes("FROM conversations")) {return rowsFor(sql);}
    return [];
  };
};

const assertQueuePositionSql = (sql: string): void => {
  assert.match(sql, /owner_pending AS \(/);
  assert.match(sql, /queue_rank AS \(/);
  assert.match(sql, /LEFT JOIN owner_pending op ON op\.created_at < cm\.at/);
  assert.match(sql, /COUNT\(op\.id\)::int AS queue_position/);
  assert.match(sql, /LEFT JOIN queue_rank qr ON qr\.conversation_id = c\.id/);
  assert.doesNotMatch(sql, /ROW_NUMBER\(\) OVER \(ORDER BY created_at\)/);
};

const assertStatusSql = (sql: string): void => {
  assert.ok(sql.includes(CONVERSATION_STATUS), "status uses the shared CASE");
  const needs = sql.indexOf("THEN 'NEEDS_APPROVAL'");
  const running = sql.indexOf("THEN 'RUNNING'");
  assert.ok(needs >= 0 && running > needs);
  assert.match(sql, /needs_approval AS \(/);
  assert.match(sql, /active_chat AS \(/);
  assert.match(sql, /LEFT JOIN needs_approval na ON na\.conversation_id = c\.id/);
  assert.match(sql, /LEFT JOIN active_chat ac ON ac\.conversation_id = c\.id/);
  assert.ok(sql.includes(LAST_LINE), "last_line uses the shared fragment");
  assert.match(sql, /COALESCE\(appr_last\.title, event_last\.line\)/);
  assertQueuePositionSql(sql);
  assert.match(sql, new RegExp(LAST_MSG_LATERAL.trim().replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)));
  assert.doesNotMatch(sql, /m\.text ILIKE/);
  assert.match(sql, /COALESCE\(last_msg\.text, ''\) ILIKE/);
  assert.match(sql, /c\.title ILIKE/);
  assert.match(sql, /ESCAPE '\\'/);
  assert.match(sql, /::text IS NULL OR c\.title ILIKE/);
  assert.match(sql, /COALESCE\(left\(last_msg\.text, 140\), ''\) AS last_message_preview/);
  assert.match(sql, /LEFT JOIN users cu ON cu\.id = c\.user_id/);
  assert.match(sql, /COALESCE\(cu\.display_name, ''\) AS display_name/);
  assert.match(sql, /c\.posting_id/);
  assert.match(sql, /ORDER BY c\.updated_at DESC, c\.id DESC/);
  assert.doesNotMatch(sql, /\(c\.created_at, c\.id\) </);
};

test("newer updated_at leads and the cursor uses that pair", async () => {
  resetLimits();
  const seen: Array<[string, Array<unknown>]> = [];
  const res = await handle(new Request(
    "https://push-be.example/api/v1/conversations?limit=2",
    { headers: { authorization: "Bearer secret-token" } },
  ), env(), deps(listQuery(seen)));
  assert.equal(res.status, 200);
  const body: {
    data: Array<{ id: string; createdAt: string; updatedAt: string }>;
    page: { hasMore: boolean; nextCursor: string };
  } = await res.json();
  assert.deepEqual(body.data.map((item) => item.id), [NEEDS_ID, RUNNING_ID]);
  assert.equal(body.data[0].createdAt, "2026-10-15T00:00:00Z");
  assert.equal(body.data[0].updatedAt, "2026-10-17T00:00:00Z");
  assert.equal(body.data[1].createdAt, "2026-10-18T00:00:00Z");
  assert.equal(body.page.hasMore, true);
  assert.equal(body.page.nextCursor, encodeCursor("2026-10-16T00:00:00Z", RUNNING_ID));
  const listSql = String(seen[0][0]);
  assert.match(listSql, /ORDER BY c\.updated_at DESC, c\.id DESC/);
  assert.match(listSql, /ORDER BY page\.updated_at DESC, page\.id DESC/);
  assert.match(listSql, /\(\$9::timestamptz IS NULL OR \(c\.updated_at, c\.id\) < \(\$9::timestamptz, \$10::uuid\)\)/);
});

test("pending approval is NEEDS_APPROVAL with no running job, a running job is RUNNING, otherwise DONE", async () => {
  resetLimits();
  const seen: Array<[string, Array<unknown>]> = [];
  const res = await handle(new Request(
    "https://push-be.example/api/v1/conversations",
    { headers: { authorization: "Bearer secret-token" } },
  ), env(), deps(listQuery(seen)));
  assert.equal(res.status, 200);
  const body: { data: Array<unknown> } = await res.json();
  assert.deepEqual(body.data, [
    {
      id: NEEDS_ID,
      revision: 4,
      applicationId: null,
      title: "승인 대기",
      pinned: true,
      createdAt: "2026-10-15T00:00:00Z",
      updatedAt: "2026-10-17T00:00:00Z",
      status: "NEEDS_APPROVAL",
      queuePosition: null,
      lastLine: "이 공고에 지원해요",
      lastMessagePreview: "가".repeat(140),
      createdBy: { displayName: "Bea" },
      postingId: POSTING_ID,
    },
    {
      id: RUNNING_ID,
      revision: 2,
      applicationId: APP_ID,
      title: "작업 중",
      pinned: false,
      createdAt: "2026-10-18T00:00:00Z",
      updatedAt: "2026-10-16T00:00:00Z",
      status: "RUNNING",
      queuePosition: 3,
      lastLine: "이력서 읽기 · 김서준_이력서.pdf",
      lastMessagePreview: "still going",
      createdBy: { displayName: "Ada" },
      postingId: null,
    },
    {
      id: DONE_ID,
      revision: 1,
      applicationId: null,
      title: "끝",
      pinned: false,
      createdAt: "2026-10-14T00:00:00Z",
      updatedAt: "2026-10-14T00:00:00Z",
      status: "DONE",
      queuePosition: null,
      lastLine: null,
      lastMessagePreview: "",
      createdBy: { displayName: "" },
      postingId: null,
    },
  ]);
  assertStatusSql(String(seen[0][0]));
});

test("both list queries bind the escaped q and keep audience scope", async () => {
  resetLimits();
  const personalSeen: Array<[string, Array<unknown>]> = [];
  const personal = await handle(new Request(
    `https://push-be.example/api/v1/conversations?q=${encodeURIComponent(RAW_Q)}`,
    { headers: { authorization: "Bearer secret-token" } },
  ), env(), deps(listQuery(personalSeen)));
  assert.equal(personal.status, 200);
  const personalSql = String(personalSeen[0][0]);
  const personalParams = personalSeen[0][1];
  assert.equal(personalParams.length, 12);
  assert.equal(personalParams[7], null);
  assert.equal(personalParams[8], null);
  assert.equal(personalParams[9], null);
  assert.equal(personalParams[10], 51);
  assert.equal(personalParams[11], ESCAPED_Q);
  assert.match(personalSql, /\$12::text IS NULL/);
  assert.match(personalSql, /company_id IS NULL/);
  assert.match(personalSql, /LIMIT \$11/);
  assert.match(personalSql, /\$8::uuid IS NULL OR c\.application_id = \$8::uuid/);
  assertStatusSql(personalSql);

  resetLimits();
  const blankSeen: Array<[string, Array<unknown>]> = [];
  const blank = await handle(new Request(
    "https://push-be.example/api/v1/conversations?q=%20%20",
    { headers: { authorization: "Bearer secret-token" } },
  ), env(), deps(listQuery(blankSeen)));
  assert.equal(blank.status, 200);
  assert.equal(blankSeen[0][1][11], null);

  resetLimits();
  const employerSeen: Array<[string, Array<unknown>]> = [];
  const cursor = encodeCursor("2026-10-16T00:00:00Z", RUNNING_ID);
  const employer = await handle(new Request(
    `https://push-be.example/api/v1/conversations?audience=EMPLOYER&q=${encodeURIComponent(RAW_Q)}&cursor=${cursor}`,
    { headers: { authorization: "Bearer secret-token" } },
  ), env(), deps(listQuery(employerSeen)));
  assert.equal(employer.status, 200);
  const employerList = employerSeen.find(([sql]) => sql.includes("FROM conversations") && !sql.includes("access_tokens"));
  assert.ok(employerList);
  assertStatusSql(employerList[0]);
  assert.match(employerList[0], /company_id = \$1::uuid/);
  assert.doesNotMatch(employerList[0], /user_id = \$1/);
  assert.match(employerList[0], /\(c\.updated_at, c\.id\) < \(\$\d+::timestamptz, \$\d+::uuid\)/);
  assert.equal(employerList[1][0], COMPANY);
  assert.ok(employerList[1].includes(ESCAPED_Q));
  const employerBody: { data: Array<{ id: string; status: string }> } = await employer.json();
  assert.equal(employerBody.data[0].id, NEEDS_ID);
  assert.equal(employerBody.data[0].status, "NEEDS_APPROVAL");

  resetLimits();
  const devEnv = env();
  devEnv.APP_ENV = "development";
  devEnv.DEV_AUTH_TOKEN = "secret-token";
  devEnv.DEV_USER_ID = USER;
  const personalForSeen: Array<[string, Array<unknown>]> = [];
  const personalFor = await handle(new Request(
    `https://push-be.example/api/v1/conversations?q=${encodeURIComponent(RAW_Q)}`,
    { headers: { authorization: "Bearer secret-token" } },
  ), devEnv, deps(listQuery(personalForSeen)));
  assert.equal(personalFor.status, 200);
  const forList = personalForSeen.find(([sql]) => sql.includes("FROM conversations") && !sql.includes("access_tokens"));
  assert.ok(forList);
  assertStatusSql(forList[0]);
  assert.match(forList[0], /user_id = \$1::uuid AND company_id IS NULL/);
  assert.equal(forList[1][0], USER);
  assert.ok(forList[1].includes(ESCAPED_Q));
  const forBody: { data: Array<{ id: string; createdBy: { displayName: string }; postingId: string | null }> } = await personalFor.json();
  assert.equal(forBody.data[0].id, NEEDS_ID);
  assert.equal(forBody.data[0].createdBy.displayName, "Bea");
  assert.equal(forBody.data[0].postingId, POSTING_ID);
});

test("an expired approval card does not flag the conversation as NEEDS_APPROVAL", async () => {
  const { LIST_SQL, conversationListAuxCtes } = await import("../src/middleware/ratelimit-sql.ts");
  for (const sql of [LIST_SQL, conversationListAuxCtes(personalOwnerPc("$1"))]) {
    assert.match(sql, /a\.status = 'PENDING' AND \(a\.expires_at IS NULL OR a\.expires_at > now\(\)\)/);
  }
});

test("list uses one database round trip on the standalone list path", async () => {
  resetLimits();
  const devEnv = env();
  devEnv.APP_ENV = "development";
  devEnv.DEV_AUTH_TOKEN = "secret-token";
  devEnv.DEV_USER_ID = USER;
  const seen: Array<[string, Array<unknown>]> = [];
  const res = await handle(new Request(
    "https://push-be.example/api/v1/conversations",
    { headers: { authorization: "Bearer secret-token" } },
  ), devEnv, deps(listQuery(seen)));
  assert.equal(res.status, 200);
  const listCalls = seen.filter(([sql]) => sql.includes("FROM conversations") && !sql.includes("access_tokens"));
  assert.equal(listCalls.length, 1);
  assert.ok(listCalls[0][0].includes(personalOwnerPc("$1")));
});

test("combined auth+list uses owner-scoped queue_rank CTE", async () => {
  resetLimits();
  const seen: Array<[string, Array<unknown>]> = [];
  const res = await handle(new Request(
    "https://push-be.example/api/v1/conversations",
    { headers: { authorization: "Bearer secret-token" } },
  ), env(), deps(listQuery(seen)));
  assert.equal(res.status, 200);
  assert.equal(seen.length, 1);
  const listSql = String(seen[0][0]);
  assert.ok(listSql.includes(liveOwnerJoin), "live is joined inside aux CTEs");
  assert.doesNotMatch(listSql, /pc\.user_id = live\.id[^)]*\) WHERE j\.status/);
  assertQueuePositionSql(listSql);
});

const getQuery = (seen: Array<[string, Array<unknown>]>, ownerId = USER): Query => {
  const base = listQuery([]);
  return async (sql, params) => {
    if (!sql.includes("WHERE c.id = $1::uuid")) {return base(sql, params);}
    seen.push([sql, params]);
    if (params[1] !== ownerId) {return [];}
    return rowsFor(sql).filter((row) => row.id === params[0]);
  };
};

const getOne = (id: string, query: Query) => handle(new Request(
  `https://push-be.example/api/v1/conversations/${id}`,
  { headers: { authorization: "Bearer secret-token" } },
), env(), deps(query));

test("get one returns the list item shape for the caller's own conversation", async () => {
  resetLimits();
  const seen: Array<[string, Array<unknown>]> = [];
  const res = await getOne(NEEDS_ID, getQuery(seen));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { data: {
    id: NEEDS_ID,
    revision: 4,
    applicationId: null,
    title: "승인 대기",
    pinned: true,
    createdAt: "2026-10-15T00:00:00Z",
    updatedAt: "2026-10-17T00:00:00Z",
    status: "NEEDS_APPROVAL",
    queuePosition: null,
    lastLine: "이 공고에 지원해요",
    lastMessagePreview: "가".repeat(140),
    createdBy: { displayName: "Bea" },
    postingId: POSTING_ID,
  } });
  assert.deepEqual(seen[0][1], [NEEDS_ID, USER]);
  assert.doesNotMatch(String(seen[0][0]), /archived/);
  assert.match(String(seen[0][0]), /THEN 'NEEDS_APPROVAL'.*THEN 'RUNNING'.*ELSE 'DONE' END AS status/);
});

test("get one carries queuePosition for a conversation waiting in the queue", async () => {
  resetLimits();
  const seen: Array<[string, Array<unknown>]> = [];
  const res = await getOne(RUNNING_ID, getQuery(seen));
  assert.equal(res.status, 200);
  const body: { data: { status: string; queuePosition: number | null } } = await res.json();
  assert.equal(body.data.status, "RUNNING");
  assert.equal(body.data.queuePosition, 3);
  assertQueuePositionSql(String(seen[0][0]));
});

test("get one is 404 for another user's or a missing conversation", async () => {
  resetLimits();
  const foreign = await getOne(NEEDS_ID, getQuery([], "99999999-9999-4999-8999-999999999999"));
  assert.equal(foreign.status, 404);
  resetLimits();
  const missing = await getOne("11111111-1111-4111-8111-111111111111", getQuery([]));
  assert.equal(missing.status, 404);
});

test("get one is 400 for a non-UUID id and never reaches the database", async () => {
  resetLimits();
  const seen: Array<[string, Array<unknown>]> = [];
  const res = await getOne("not-a-uuid", getQuery(seen));
  assert.equal(res.status, 400);
  assert.equal(seen.length, 0);
});

test("get one needs a token and /internal stays hidden", async () => {
  resetLimits();
  const anon = await handle(new Request(`https://push-be.example/api/v1/conversations/${NEEDS_ID}`), env(), deps(getQuery([])));
  assert.equal(anon.status, 401);
  const hidden = await handle(new Request(`https://push-be.example/internal/api/v1/conversations/${NEEDS_ID}`, {
    headers: { authorization: "Bearer secret-token", "x-push-internal": "1" },
  }), env(), deps(getQuery([])));
  assert.equal(hidden.status, 404);
});

test("a search with a zero character reaches the database without it", async () => {
  resetLimits();
  const seen: Array<[string, Array<unknown>]> = [];
  const res = await handle(new Request("https://push-be.example/api/v1/conversations?q=a%00b", { headers: { authorization: "Bearer secret-token" } }),
    env(), deps(listQuery(seen)));
  assert.equal(res.status, 200);
  assert.equal(seen.some(([, params]) => params.includes("%ab%")), true);
});
