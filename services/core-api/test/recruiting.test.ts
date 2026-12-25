import assert from "node:assert/strict";
import { test } from "node:test";

import { handle } from '../src/handler.ts';
import type { CoreEnv, Deps } from '../src/handler.ts';
import type { JsonObject } from "../src/json.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { dateOf, imageKeyOf, intOf } from "../src/routes/recruiting-shared.ts";

const jsonOf = <T>(res: Response): Promise<T> => res.json();

const USER = "12345678-1234-5678-1234-567812345678";
const OTHER = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const NOW = new Date("2026-10-18T00:00:00Z");

function env(): CoreEnv {
  return { APP_ENV: "production", REAL_POSTINGS_ENABLED: "true", MANAGED_AI: "1" };
}

function deps(query: Deps["query"]): Deps {
  return { query, now: () => NOW };
}

type Call = { sql: string; params: Array<unknown> };

function authed(seen: Array<Call>, employer: boolean, extra?: Deps["query"]): Deps["query"] {
  return async (sql, params = []) => {
    seen.push({ sql, params });
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("access_tokens")) {
      return {
        rows: [{
          id: USER, display_name: "Ada", locale: "ko", plan: "FREE",
          subscription_status: "NONE", created_at: "2026-01-02T03:04:05Z",
          token_expires_at: "2099-01-01T00:00:00Z",
        }],
        rowCount: 1,
      };
    }
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {
      return { rows: [{ id: "11111111-1111-4111-8111-111111111111" }], rowCount: 1 };
    }
    if (sql.includes("idempotency_keys")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("is_employer")) {
      return { rows: [{ is_employer: employer, display_name: "Ada" }], rowCount: 1 };
    }
    if (extra) {return extra(sql, params);}
    if (sql.includes("count(*)")) {return { rows: [{ total: 0 }], rowCount: 1 };}
    return { rows: [], rowCount: 0 };
  };
}

function post(path: string, body: unknown, key: string): Request {
  return new Request("https://core.example" + path, {
    method: "POST",
    headers: {
      authorization: "Bearer secret-token",
      "content-type": "application/json",
      "idempotency-key": key,
    },
    body: JSON.stringify(body),
  });
}

const LINK = "11111111-2222-4333-8444-555555555555";

const patch = (path: string, body: unknown): Request => new Request("https://core.example" + path, {
  method: "PATCH",
  headers: { authorization: "Bearer secret-token", "content-type": "application/json" },
  body: JSON.stringify(body),
});

type LinkRow = {
  id: string;
  kind: string;
  url: string;
  title: string;
  status: string;
  fit_count: number;
  ai_read: boolean;
  created_at: string;
};

const storedLink = (): LinkRow => ({
  id: LINK,
  kind: "github",
  url: "https://github.com/ada",
  title: "Old title",
  status: "READING",
  fit_count: 2,
  ai_read: false,
  created_at: "2026-01-02T03:04:05Z",
});

const linkUpdate = (row: LinkRow, sql: string, params: Array<unknown> = []): LinkRow | null => {
  if (!sql.includes("UPDATE user_links") || !/RETURNING/i.test(sql)) {return null;}
  if (String(params[0]) !== row.id || String(params[1]) !== USER) {return null;}
  const next = { ...row };
  const take = (column: string, write: (value: unknown) => void) => {
    const match = sql.match(new RegExp(`${column}\\s*=\\s*(?:COALESCE\\s*\\(\\s*)?\\$(\\d+)`, "i"));
    if (!match) {return;}
    const value = params[Number(match[1]) - 1];
    if (value !== null && value !== undefined) {write(value);}
  };
  take("title", (value) => { next.title = String(value); });
  take("kind", (value) => { next.kind = String(value); });
  take("url", (value) => { next.url = String(value); });
  take("ai_read", (value) => { next.ai_read = value === true; });
  take("status", (value) => { next.status = String(value); });
  take("fit_count", (value) => { next.fit_count = Number(value); });
  return next;
};

test("posting filters become SQL parameters", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(new Request(
    "https://core.example/api/v1/postings?q=" + encodeURIComponent("백엔드")
      + "&category=dev,data&skills=Kotlin,Java&careerYears=1-3,10%2B"
      + "&location=" + encodeURIComponent("서울,원격")
      + "&employmentType=full_time,intern&limit=2",
    { headers: { authorization: "Bearer secret-token" } },
  ), env(), deps(authed(seen, false)));
  assert.equal(res.status, 200);
  const body = await jsonOf<{ data: Array<unknown>; page: { total: number; hasMore: boolean } }>(res);
  assert.deepEqual(body.data, []);
  assert.equal(body.page.total, 0);
  assert.equal(body.page.hasMore, false);
  const list = seen.find((call) => call.sql.includes("FROM job_postings") && call.sql.includes("ORDER BY"));
  assert.ok(list, "expected a job_postings list query");
  assert.match(list.sql, /closed_at IS NULL/);
  assert.match(list.sql, /job_category = ANY/);
  assert.match(list.sql, /employment_type = ANY/);
  assert.match(list.sql, /jsonb_array_elements_text\(p\.skills\)/);
  const flat = JSON.stringify(list.params);
  for (const value of ["dev", "data", "Kotlin", "Java", "1-3", "10+", "서울", "원격", "full_time", "intern", "백엔드", "ㅂㅇㄷ"]) {
    assert.ok(flat.includes(value), `missing SQL param ${value}`);
  }
});

const DEADLINE_CLAUSE = "p.deadline IS NULL OR p.deadline >= (now() AT TIME ZONE 'Asia/Seoul')::date";
const EXPIRED = "33333333-3333-4333-8333-333333333333";
const ALWAYS = "44444444-4444-4444-8444-444444444444";

const postingRow = (id: string, deadline: string | null) => ({
  id, company: "Push", title: "백엔드 엔지니어 (Kotlin)", job_category: "dev", image_key: null,
  skills: ["Kotlin"], career_min: 0, career_max: null, location: "서울", employment_type: "full_time",
  deadline, source_url: null, created_at: "2026-10-01T00:00:00Z", revision: 1, preferred: [],
  closed_at: null, status: "OPEN", bookmarked: false, applied: false, description: "",
  requirements: [], work_conditions: {}, applicant_count: 0, new_applicant_count: 0,
  created_by_name: null, draft_source: null,
});

const deadlineExtra = (): Deps["query"] => async (sql) => {
  const live = sql.includes(DEADLINE_CLAUSE);
  if (sql.includes("count(*)::int AS total")) {
    return { rows: [{ total: live ? 1 : 2 }], rowCount: 1 };
  }
  if (sql.includes("FROM job_postings p") && sql.includes("ORDER BY")) {
    const rows = live
      ? [postingRow(ALWAYS, null)]
      : [postingRow(EXPIRED, "2026-10-17"), postingRow(ALWAYS, null)];
    return { rows, rowCount: rows.length };
  }
  if (sql.includes("p.description") && sql.includes("p.id = $1")) {
    return { rows: [postingRow(EXPIRED, "2026-10-17")], rowCount: 1 };
  }
  return { rows: [], rowCount: 0 };
};

test("posting list hides a past-deadline OPEN posting and keeps a null deadline", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(new Request("https://core.example/api/v1/postings", {
    headers: { authorization: "Bearer secret-token" },
  }), env(), deps(authed(seen, false, deadlineExtra())));
  assert.equal(res.status, 200);
  const body = await jsonOf<{ data: Array<{ id: string }>; page: { total: number } }>(res);
  assert.deepEqual(body.data.map((row) => row.id), [ALWAYS]);
  assert.equal(body.page.total, 1);
  const list = seen.find((call) => call.sql.includes("FROM job_postings p") && call.sql.includes("ORDER BY"));
  assert.ok(list, "expected a job_postings list query");
  assert.match(list.sql, /p\.deadline IS NULL OR p\.deadline >=/);
});

test("posting search hides a past-deadline OPEN posting and keeps a null deadline", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(new Request(
    "https://core.example/api/v1/search?q=" + encodeURIComponent("백엔드") + "&type=postings",
    { headers: { authorization: "Bearer secret-token" } },
  ), env(), deps(authed(seen, false, deadlineExtra())));
  assert.equal(res.status, 200);
  const body = await jsonOf<{ data: Array<{ id: string }>; page: { total: number } }>(res);
  assert.deepEqual(body.data.map((row) => row.id), [ALWAYS]);
  assert.equal(body.page.total, 1);
  const search = seen.find((call) => call.sql.includes("FROM job_postings p") && call.sql.includes("ILIKE"));
  assert.ok(search, "expected a job_postings search query");
  assert.match(search.sql, /p\.deadline IS NULL OR p\.deadline >=/);
});

test("posting detail still opens a past-deadline posting", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(new Request(`https://core.example/api/v1/postings/${EXPIRED}`, {
    headers: { authorization: "Bearer secret-token" },
  }), env(), deps(authed(seen, false, deadlineExtra())));
  assert.equal(res.status, 200);
  const body = await jsonOf<{ data: { id: string } }>(res);
  assert.equal(body.data.id, EXPIRED);
  const detail = seen.find((call) => call.sql.includes("p.description") && call.sql.includes("p.id = $1"));
  assert.ok(detail, "expected a job_postings detail query");
  assert.doesNotMatch(detail.sql, /p\.deadline IS NULL OR/);
});

test("bookmarking the same posting twice is idempotent", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  let inserts = 0;
  const query = authed(seen, false, async (sql) => {
    if (sql.includes("FROM job_postings") && sql.includes("closed_at IS NULL")) {
      return { rows: [{ id: OTHER }], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO bookmarks")) {
      inserts += 1;
      assert.match(sql, /ON CONFLICT \(user_id, posting_id\) DO NOTHING/);
      return { rows: [], rowCount: 0 };
    }
    return { rows: [], rowCount: 0 };
  });
  const first = await handle(post(`/api/v1/postings/${OTHER}/bookmark`, {}, "11111111-1111-4111-8111-111111111111"), env(), deps(query));
  const second = await handle(post(`/api/v1/postings/${OTHER}/bookmark`, {}, "22222222-2222-4222-8222-222222222222"), env(), deps(query));
  assert.equal(first.status, 204);
  assert.equal(second.status, 204);
  assert.equal(await first.text(), "");
  assert.equal(await second.text(), "");
  assert.equal(inserts, 2);
});

test("a non-employer cannot create a posting", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(post("/api/v1/postings", {
    title: "Backend",
    jobCategory: "dev",
    careerMin: 1,
    careerMax: 3,
    location: "서울 강남구",
    employmentType: "full_time",
    description: "Build APIs",
  }, "33333333-3333-4333-8333-333333333333"), env(), deps(authed(seen, false)));
  assert.equal(res.status, 403);
  assert.equal((await jsonOf<{ error: { code: string } }>(res)).error.code, "FORBIDDEN");
  assert.equal(seen.some((call) => call.sql.includes("INSERT INTO job_postings")), false);
});

test("following yourself is rejected", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(post(`/api/v1/users/${USER}/follow`, {}, "44444444-4444-4444-8444-444444444444"), env(), deps(authed(seen, false)));
  assert.equal(res.status, 400);
  const body = await jsonOf<{ error: { code: string; details: { field: string } } }>(res);
  assert.equal(body.error.code, "VALIDATION_ERROR");
  assert.equal(body.error.details.field, "userId");
  assert.equal(seen.some((call) => call.sql.includes("INSERT INTO follows")), false);
});

test("an unknown post category is 422", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(post("/api/v1/posts", {
    category: "nope",
    title: "hello",
    body: "world",
  }, "55555555-5555-4555-8555-555555555555"), env(), deps(authed(seen, false)));
  assert.equal(res.status, 422);
  const body = await jsonOf<{ error: { code: string; details: { field: string } } }>(res);
  assert.equal(body.error.code, "VALIDATION_ERROR");
  assert.equal(body.error.details.field, "category");
  assert.equal(seen.some((call) => call.sql.includes("INSERT INTO posts")), false);
});

test("posting list queries reference every bound parameter", async () => {
  resetLimits();
  // Postgres rejects a bind whose parameter count differs from the statement's placeholders.
  for (const qs of ["sort=latest&limit=10", "category=dev&careerYears=1-3&limit=1"]) {
    const seen: Array<Call> = [];
    const res = await handle(
      new Request("https://core.example/api/v1/postings?" + qs, { headers: { authorization: "Bearer secret-token" } }),
      env(),
      deps(authed(seen, false)),
    );
    assert.equal(res.status, 200);
    for (const call of seen.filter((c) => c.sql.includes("job_postings"))) {
      const max = Math.max(0, ...[...call.sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
      assert.equal(max, call.params.length, call.sql);
    }
  }
});

test("patch link title and aiRead keeps the stored url", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const row = storedLink();
  const res = await handle(
    patch(`/api/v1/me/links/${LINK}`, { title: "New title", aiRead: true }),
    env(),
    deps(authed(seen, false, async (sql, params) => {
      const updated = linkUpdate(row, sql, params);
      return updated ? { rows: [updated], rowCount: 1 } : { rows: [], rowCount: 0 };
    })),
  );
  assert.equal(res.status, 200);
  const body = await jsonOf<{ data: JsonObject }>(res);
  assert.deepEqual(body.data, {
    id: LINK,
    kind: "github",
    url: "https://github.com/ada",
    title: "New title",
    status: "READING",
    fitCount: 2,
    aiRead: true,
    createdAt: "2026-01-02T03:04:05Z",
  });
});

test("patch link kind and url", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const row = storedLink();
  const res = await handle(
    patch(`/api/v1/me/links/${LINK}`, { kind: "portfolio", url: "https://example.com/work" }),
    env(),
    deps(authed(seen, false, async (sql, params) => {
      const updated = linkUpdate(row, sql, params);
      return updated ? { rows: [updated], rowCount: 1 } : { rows: [], rowCount: 0 };
    })),
  );
  assert.equal(res.status, 200);
  const body = await jsonOf<{ data: JsonObject }>(res);
  assert.deepEqual(body.data, {
    id: LINK,
    kind: "portfolio",
    url: "https://example.com/work",
    title: "Old title",
    status: "READING",
    fitCount: 2,
    aiRead: false,
    createdAt: "2026-01-02T03:04:05Z",
  });
});

test("patch of an unknown link id is 404", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const missing = "99999999-9999-4999-8999-999999999999";
  const res = await handle(
    patch(`/api/v1/me/links/${missing}`, { title: "Gone" }),
    env(),
    deps(authed(seen, false, async (sql, params) => {
      const updated = linkUpdate(storedLink(), sql, params);
      return updated ? { rows: [updated], rowCount: 1 } : { rows: [], rowCount: 0 };
    })),
  );
  assert.equal(res.status, 404);
  assert.equal((await jsonOf<{ error: { code: string } }>(res)).error.code, "NOT_FOUND");
  assert.equal(seen.some((call) => call.sql.includes("UPDATE user_links")), true);
});

test("patch link rejects an unsupported kind", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(
    patch(`/api/v1/me/links/${LINK}`, { kind: "nope" }),
    env(),
    deps(authed(seen, false)),
  );
  assert.equal(res.status, 422);
  const body = await jsonOf<{ error: { code: string; details: { field: string } } }>(res);
  assert.equal(body.error.code, "VALIDATION_ERROR");
  assert.equal(body.error.details.field, "kind");
  assert.equal(seen.some((call) => call.sql.includes("UPDATE user_links") || call.sql.includes("INSERT INTO user_links")), false);
});

type Parsed = number | string | null;

test("a number, a date or an image key out of shape is refused with its field", () => {
  const cases: Array<[string, () => Parsed]> = [
    ...([1.5, "3", 0, 11] as const).map((value): [string, () => Parsed] => ["years", () => intOf(value, "years", 1, 10)]),
    ...(["2026-1-1", "tomorrow", 20_260_101] as const).map((value): [string, () => Parsed] => ["deadline", () => dateOf(value, "deadline")]),
    ...(["a/../b", "a b", 7] as const).map((value): [string, () => Parsed] => ["imageKey", () => imageKeyOf(value, "imageKey")]),
  ];
  for (const [field, parse] of cases) {
    assert.throws(parse, (error: { status?: number; details?: { field?: string } }) => error.status === 400 && error.details?.field === field, String(parse));
  }
});
