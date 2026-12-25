import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { handle } from '../src/handler.ts';
import type { CoreEnv, Deps } from '../src/handler.ts';
import { sha256Hex } from "../src/http.ts";
import { hashPassword } from "../src/mail/password.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";
import { readJson } from "../test-support/recorder.ts";
import type { Row } from "../test-support/recorder.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const OTHER = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const COMPANY = "cccccccc-cccc-cccc-cccc-cccccccccccc";
const NOW = new Date("2026-10-21T00:00:00Z");
const WEEK = new Date(NOW.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
const BNO = "1234567890";
const VERIFY = { bNo: BNO, startDt: "20200101", pNm: "김대표", bNm: "푸시" };
const VALIDATE_URL = "https://api.odcloud.kr/api/nts-businessman/v1/validate?serviceKey=" + encodeURIComponent("nts-key");
const STATUS_URL = "https://api.odcloud.kr/api/nts-businessman/v1/status?serviceKey=" + encodeURIComponent("nts-key");
const PHRASE = "개업 직후라면 1–2일 뒤 다시 시도해 주세요";

type Call = { sql: string; params: Array<unknown> };
type Err = { error: { code: string; message: string; details: { reason?: string } | null } };
type Company = {
  id: string;
  bNo: string;
  name: string;
  plan: string | null;
  verifiedAt: string | null;
  role: string;
  seats: { used: number; limit: number };
};
type Hit = { url: string; method: string; body: string; contentType: string | null };
type Mail = { to: string; subject: string; text: string; html: string };

const env = (extra: Partial<CoreEnv> = {}): CoreEnv => ({
  APP_ENV: "development",
  DEV_AUTH_TOKEN: "dev",
  DEV_USER_ID: USER,
  NTS_SERVICE_KEY: "nts-key",
  APP_WEB_ORIGIN: "http://localhost:5174",
  ...extra,
});

const employer = (extra: Row = {}) => ({
  id: USER,
  display_name: "Ada",
  locale: "ko",
  plan: "FREE",
  subscription_status: "NONE",
  stripe_customer_id: null,
  period_ends_at: null,
  created_at: NOW.toISOString(),
  is_employer: true,
  company_id: null,
  company_role: null,
  email: "ada@push.app",
  ...extra,
});

const gate = (seen: Array<Call>, user: Row, extra?: Deps["query"]): Deps["query"] =>
  async (sql, params = []) => {
    seen.push({ sql, params });
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {
      return { rows: [{ id: "22222222-2222-4222-8222-222222222222" }], rowCount: 1 };
    }
    if (sql.includes("idempotency_keys")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("FROM users WHERE id")) {return { rows: [{ ...user }], rowCount: 1 };}
    if (extra) {return extra(sql, params);}
    return { rows: [], rowCount: 0 };
  };

const deps = (
  query: Deps["query"],
  fetchImpl?: typeof fetch,
  mailer?: { send(mail: Mail): Promise<void> },
): Deps => ({ query, now: () => NOW, fetch: fetchImpl, mailer });

const post = (path: string, body: unknown, key: string): Request => new Request("https://core.example" + path, {
  method: "POST",
  headers: {
    authorization: "Bearer dev",
    "content-type": "application/json",
    "idempotency-key": key,
  },
  body: JSON.stringify(body),
});

const get = (path: string): Request => new Request("https://core.example" + path, {
  headers: { authorization: "Bearer dev" },
});

const bare = (path: string): Request => new Request("https://core.example" + path);

const del = (path: string): Request => new Request("https://core.example" + path, {
  method: "DELETE",
  headers: { authorization: "Bearer dev" },
});

const patch = (path: string, body: unknown): Request => new Request("https://core.example" + path, {
  method: "PATCH",
  headers: { authorization: "Bearer dev", "content-type": "application/json" },
  body: JSON.stringify(body),
});

const empty = { rows: [], rowCount: 0 };

const ntsFetch = (valid: string, code: string, mode: "ok" | "http" | "text" = "ok") => {
  const hits: Array<Hit> = [];
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    hits.push({
      url,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? init.body : "",
      contentType: new Headers(init?.headers).get("content-type"),
    });
    if (mode === "http") {return Response.json({ status_code: "ERROR" }, { status: 500 });}
    if (mode === "text") {return new Response("nope", { status: 200, headers: { "content-type": "text/plain" } });}
    if (url.includes("/validate")) {
      return Response.json({
        status_code: "OK",
        request_cnt: 1,
        valid_cnt: valid === "01" ? 1 : 0,
        data: [{
          b_no: BNO,
          valid,
          valid_msg: valid === "01" ? "확인되었습니다." : "확인할 수 없습니다.",
          request_param: { b_no: BNO, start_dt: "20200101", p_nm: "김대표", p_nm2: "", b_nm: "푸시", corp_no: "", b_type: "", b_sector: "" },
        }],
      });
    }
    const label = code === "01" ? "계속사업자" : code === "02" ? "휴업자" : code === "03" ? "폐업자" : "";
    return Response.json({
      request_cnt: 1,
      match_cnt: 1,
      status_code: "OK",
      data: [{
        b_no: BNO,
        b_stt: label,
        b_stt_cd: code,
        tax_type: "부가가치세 일반과세자",
        tax_type_cd: "01",
        end_dt: "",
        utcc_yn: "N",
        tax_type_change_dt: "",
        invoice_apply_dt: "",
        rbf_tax_type: "해당없음",
        rbf_tax_type_cd: "99",
      }],
    });
  };
  return { hits, fetchImpl };
};

const assertBusiness = async (res: Response, reason: string) => {
  assert.equal(res.status, 422);
  const body = await readJson<Err>(res);
  assert.equal(body.error.code, "BUSINESS_NOT_VERIFIED");
  assert.equal(body.error.details?.reason, reason);
  assert.equal(body.error.message.includes(PHRASE), true);
};

const seat = (plan: string | null, role: string, members: number, invites: number) => ({
  id: COMPANY,
  b_no: BNO,
  name: "푸시",
  plan,
  verified_at: NOW.toISOString(),
  role,
  member_count: members,
  invite_count: invites,
});

const undefinedColumn = (column: string): Error => {
  return Object.assign(new Error(`column "${column}" does not exist`), { code: "42703" });
};

const PROFILE = {
  logoKey: "logo.png",
  industry: "소프트웨어",
  website: "https://push.app",
  intro: "소개",
  representativeName: "김대표",
};

const profileRow = () => ({
  ...seat("PRO", "ADMIN", 0, 0),
  logo_key: PROFILE.logoKey,
  industry: PROFILE.industry,
  website: PROFILE.website,
  intro: PROFILE.intro,
  representative_name: PROFILE.representativeName,
});

test("verified NTS response creates a company the caller admins", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const { hits, fetchImpl } = ntsFetch("01", "01");
  let company: Call | undefined;
  let member: Call | undefined;
  const query = gate(seen, employer(), async (sql, params = []) => {
    if (sql.startsWith("INSERT INTO companies")) {
      company = { sql, params };
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("INSERT INTO company_members")) {
      member = { sql, params };
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("FROM company_members")) {return empty;}
    return empty;
  });
  const res = await handle(post("/api/v1/companies/verify", VERIFY, "11111111-1111-4111-8111-111111111111"), env(), deps(query, fetchImpl));
  assert.equal(res.status, 201);
  const body = await readJson<{ data: Company }>(res);
  assert.deepEqual(Object.keys(body.data), ["id", "bNo", "name", "plan", "verifiedAt", "role", "seats", "legalName"]);
  assert.deepEqual(Object.keys(body.data.seats), ["used", "limit"]);
  assert.equal(body.data.bNo, BNO);
  assert.equal(body.data.name, "푸시");
  assert.equal(body.data.plan, null);
  assert.equal(body.data.verifiedAt, "2026-10-21T00:00:00Z");
  assert.equal(body.data.role, "ADMIN");
  assert.deepEqual(body.data.seats, { used: 0, limit: 0 });
  assert.notEqual(body.data.id, USER);
  assert.match(body.data.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].url, VALIDATE_URL);
  assert.equal(hits[0].method, "POST");
  assert.equal(hits[0].contentType, "application/json");
  assert.deepEqual(JSON.parse(hits[0].body), { businesses: [{ b_no: BNO, start_dt: "20200101", p_nm: "김대표", b_nm: "푸시" }] });
  assert.equal(hits[1].url, STATUS_URL);
  assert.equal(hits[1].method, "POST");
  assert.deepEqual(JSON.parse(hits[1].body), { b_no: [BNO] });
  assert.ok(company);
  assert.equal(company.params[0], body.data.id);
  assert.equal(company.params.includes(BNO), true);
  assert.equal(company.params.includes("푸시"), true);
  assert.equal(company.params.includes(NOW.toISOString()), true);
  assert.equal(company.params.includes("BASIC"), false);
  assert.equal(company.params.includes("PRO"), false);
  assert.ok(member);
  assert.equal(member.params.includes(body.data.id), true);
  assert.equal(member.params.includes(USER), true);
  assert.equal(member.params.includes("ADMIN"), true);
});

test("verify body stays readable after the idempotency hash", async () => {
  resetLimits();
  const { fetchImpl } = ntsFetch("01", "01");
  const query = gate([], employer(), async (sql) => {
    if (sql.startsWith("INSERT INTO companies")) {return { rows: [], rowCount: 1 };}
    if (sql.startsWith("INSERT INTO company_members")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("FROM company_members")) {return empty;}
    return empty;
  });
  const gc = (globalThis as { gc?: () => void }).gc;
  const wrapped: Deps["query"] = async (sql, params) => {
    if (gc && sql.includes("idempotency_keys") && sql.includes("INSERT")) {
      gc();
      await new Promise((resolve) => { setImmediate(resolve); });
      gc();
      await new Promise((resolve) => { setImmediate(resolve); });
    }
    return query(sql, params);
  };
  const res = await handle(
    post("/api/v1/companies/verify", VERIFY, "11111111-1111-4111-8111-111111111113"),
    env(),
    deps(wrapped, fetchImpl),
  );
  assert.equal(res.status, 201);
});

test("NTS mismatch, suspended, closed, and unknown status are 422", async () => {
  const cases = [
    ["02", "01", "MISMATCH"],
    ["01", "02", "SUSPENDED"],
    ["01", "03", "CLOSED"],
    ["01", "99", "MISMATCH"],
  ] as const;
  for (const [valid, code, reason] of cases) {
    resetLimits();
    const seen: Array<Call> = [];
    const { fetchImpl } = ntsFetch(valid, code);
    const query = gate(seen, employer(), async (sql) => {
      if (sql.startsWith("INSERT INTO companies")) {return { rows: [], rowCount: 1 };}
      if (sql.includes("FROM company_members")) {return empty;}
      return empty;
    });
    const res = await handle(post("/api/v1/companies/verify", VERIFY, "11111111-1111-4111-8111-111111111112"), env(), deps(query, fetchImpl));
    await assertBusiness(res, reason);
    assert.equal(seen.some((call) => call.sql.startsWith("INSERT INTO companies")), false);
  }
});

test("a duplicate business number is 409 COMPANY_EXISTS", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const { hits, fetchImpl } = ntsFetch("01", "01");
  const query = gate(seen, employer(), async (sql) => {
    if (sql.startsWith("INSERT INTO companies")) {
      throw Object.assign(new Error('duplicate key value violates unique constraint "companies_b_no_idx"'), { code: "23505" });
    }
    if (sql.includes("FROM company_members")) {return empty;}
    return empty;
  });
  const res = await handle(post("/api/v1/companies/verify", VERIFY, "11111111-1111-4111-8111-111111111113"), env(), deps(query, fetchImpl));
  assert.equal(res.status, 409);
  assert.equal((await readJson<Err>(res)).error.code, "COMPANY_EXISTS");
  assert.equal(hits.length, 2);
  assert.equal(seen.some((call) => call.sql.startsWith("INSERT INTO company_members")), false);
});

test("verify fills an unverified admin shell instead of creating another company", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const { hits, fetchImpl } = ntsFetch("01", "01");
  const query = gate(seen, employer(), async (sql) => {
    if (sql.includes("FROM company_members")) {
      return { rows: [{ company_id: USER, role: "ADMIN", verified_at: null }], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE companies")) {return { rows: [{ id: USER }], rowCount: 1 };}
    return empty;
  });
  const res = await handle(post("/api/v1/companies/verify", VERIFY, "11111111-1111-4111-8111-11111111111b"), env(), deps(query, fetchImpl));
  assert.equal(res.status, 201);
  const body = await readJson<{ data: Company }>(res);
  assert.equal(body.data.id, USER);
  assert.equal(body.data.bNo, BNO);
  assert.equal(body.data.role, "ADMIN");
  assert.equal(hits.length, 2);
  const update = seen.find((call) => call.sql.startsWith("UPDATE companies"));
  assert.ok(update);
  assert.equal(update.params[0], USER);
  assert.equal(update.params.includes(BNO), true);
  assert.equal(seen.some((call) => call.sql.startsWith("INSERT INTO companies")), false);
  assert.equal(seen.some((call) => call.sql.startsWith("INSERT INTO company_members")), false);
});

test("a caller who already belongs to a company gets 409 before NTS", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  let called = false;
  const fetchImpl = (async () => {
    called = true;
    return Response.json({});
  }) as typeof fetch;
  const query = gate(seen, employer(), async (sql) => {
    if (sql.includes("FROM company_members")) {
      return { rows: [{ company_id: COMPANY, role: "ADMIN", verified_at: NOW.toISOString() }], rowCount: 1 };
    }
    return empty;
  });
  const res = await handle(post("/api/v1/companies/verify", VERIFY, "11111111-1111-4111-8111-111111111114"), env(), deps(query, fetchImpl));
  assert.equal(res.status, 409);
  assert.equal((await readJson<Err>(res)).error.code, "CONFLICT");
  assert.equal(called, false);
  assert.equal(seen.some((call) => call.sql.startsWith("INSERT INTO companies")), false);
});

test("a personal account cannot verify a business", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  let called = false;
  const fetchImpl = (async () => {
    called = true;
    return Response.json({});
  }) as typeof fetch;
  const res = await handle(
    post("/api/v1/companies/verify", VERIFY, "11111111-1111-4111-8111-111111111115"),
    env(),
    deps(gate(seen, employer({ is_employer: false })), fetchImpl),
  );
  assert.equal(res.status, 403);
  assert.equal((await readJson<Err>(res)).error.code, "FORBIDDEN");
  assert.equal(called, false);
});

test("missing NTS key is 503 and does not call NTS", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  let called = false;
  const fetchImpl = (async () => {
    called = true;
    return Response.json({});
  }) as typeof fetch;
  const query = gate(seen, employer(), async () => empty);
  const res = await handle(
    post("/api/v1/companies/verify", VERIFY, "11111111-1111-4111-8111-111111111116"),
    env({ NTS_SERVICE_KEY: "" }),
    deps(query, fetchImpl),
  );
  assert.equal(res.status, 503);
  assert.equal((await readJson<Err>(res)).error.code, "NOT_CONFIGURED");
  assert.equal(called, false);
});

test("NTS http failure and non-JSON are 502", async () => {
  for (const mode of ["http", "text"] as const) {
    resetLimits();
    const seen: Array<Call> = [];
    const { fetchImpl } = ntsFetch("01", "01", mode);
    const query = gate(seen, employer(), async (sql) => {
      if (sql.includes("FROM company_members")) {return empty;}
      return empty;
    });
    const res = await handle(post("/api/v1/companies/verify", VERIFY, "11111111-1111-4111-8111-111111111117"), env(), deps(query, fetchImpl));
    assert.equal(res.status, 502);
    assert.equal((await readJson<Err>(res)).error.code, "PROVIDER_ERROR");
    assert.equal(seen.some((call) => call.sql.startsWith("INSERT INTO companies")), false);
  }
});

test("GET /companies/me returns the membership and empty bNo", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const query = gate(seen, employer(), async (sql) => {
    if (sql.includes("AS member_count")) {
      return {
        rows: [{
          id: COMPANY,
          b_no: null,
          name: "백필",
          plan: null,
          verified_at: null,
          role: "ADMIN",
          member_count: 0,
          invite_count: 0,
        }],
        rowCount: 1,
      };
    }
    return empty;
  });
  const res = await handle(get("/api/v1/companies/me"), env(), deps(query));
  assert.equal(res.status, 200);
  const body = await readJson<{ data: Company }>(res);
  assert.deepEqual(Object.keys(body.data), ["id", "bNo", "name", "plan", "verifiedAt", "role", "seats"]);
  assert.equal(body.data.id, COMPANY);
  assert.equal(body.data.bNo, "");
  assert.equal(body.data.name, "백필");
  assert.equal(body.data.plan, null);
  assert.equal(body.data.verifiedAt, null);
  assert.equal(body.data.role, "ADMIN");
  assert.deepEqual(body.data.seats, { used: 0, limit: 0 });
});

test("GET /companies/me without a membership is 404", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const query = gate(seen, employer(), async () => empty);
  const res = await handle(get("/api/v1/companies/me"), env(), deps(query));
  assert.equal(res.status, 404);
  assert.equal((await readJson<Err>(res)).error.code, "NOT_FOUND");
  assert.equal(seen.some((call) => call.sql.includes("AS member_count")), true);
});

test("GET /companies/me/members returns data for any member", async () => {
  resetLimits();
  const query = gate([], employer(), async (sql) => {
    if (sql.includes("u.email")) {
      return {
        rows: [
          { user_id: USER, email: "ada@push.app", display_name: "Ada", role: "ADMIN", created_at: NOW.toISOString() },
          { user_id: OTHER, email: "m@push.app", display_name: "Min", role: "MEMBER", created_at: "2026-10-20T00:00:00.000Z" },
        ],
        rowCount: 2,
      };
    }
    if (sql.includes("AS member_count")) {return { rows: [seat("PRO", "MEMBER", 1, 0)], rowCount: 1 };}
    return empty;
  });
  const res = await handle(get("/api/v1/companies/me/members"), env(), deps(query));
  assert.equal(res.status, 200);
  const body = await readJson<{ data: Array<{ userId: string; email: string; role: string; joinedAt: string }> }>(res);
  assert.deepEqual(Object.keys(body), ["data"]);
  assert.deepEqual(body.data, [
    { userId: USER, email: "ada@push.app", displayName: "Ada", role: "ADMIN", joinedAt: "2026-10-21T00:00:00Z" },
    { userId: OTHER, email: "m@push.app", displayName: "Min", role: "MEMBER", joinedAt: "2026-10-20T00:00:00Z" },
  ]);
  assert.deepEqual(Object.keys(body.data[0]), ["userId", "email", "displayName", "role", "joinedAt"]);
});

test("BASIC and null plans cannot invite", async () => {
  for (const plan of [null, "BASIC"] as const) {
    resetLimits();
    const seen: Array<Call> = [];
    const query = gate(seen, employer(), async (sql) => {
      if (sql.includes("AS member_count")) {return { rows: [seat(plan, "ADMIN", 0, 0)], rowCount: 1 };}
      return empty;
    });
    const res = await handle(post("/api/v1/companies/me/invites", { email: "m@push.app" }, "11111111-1111-4111-8111-111111111118"), env(), deps(query));
    assert.equal(res.status, 403);
    assert.equal((await readJson<Err>(res)).error.code, "SEAT_LIMIT");
    assert.equal(seen.some((call) => call.sql.startsWith("INSERT INTO company_invites")), false);
  }
});

test("PRO invite stores a hash and mails the raw token", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const sent: Array<Mail> = [];
  const mailer = { send: async (mail: Mail) => { sent.push(mail); } };
  const query = gate(seen, employer(), async (sql, params = []) => {
    if (sql.startsWith("INSERT INTO company_invites")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("lower(") && sql.includes("email")) {
      assert.equal(params[1], "m@push.app");
      return empty;
    }
    if (sql.includes("AS member_count")) {return { rows: [seat("PRO", "ADMIN", 1, 0)], rowCount: 1 };}
    return empty;
  });
  const res = await handle(
    post("/api/v1/companies/me/invites", { email: "M@Push.app" }, "11111111-1111-4111-8111-111111111119"),
    env({ APP_WEB_ORIGIN: undefined, }),
    deps(query, undefined, mailer),
  );
  await handle(
    post("/api/v1/companies/me/invites", { email: "M@Push.app" }, "11111111-1111-4111-8111-111111111129"),
    env({ APP_WEB_ORIGIN: "https://company.push.devcyjoon.tech/" }),
    deps(query, undefined, mailer),
  );
  assert.match(sent.pop()?.text ?? "", /\nhttps:\/\/company\.push\.devcyjoon\.tech\/invites\/[^/\s]+$/);
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), { data: { email: "m@push.app" } });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "m@push.app");
  assert.match(sent[0].text, /^회사 멤버로 초대받았어요\..*\nhttp:\/\/localhost:5174\/invites\/[^/\s]+$/);
  const token = sent[0].text.split("http://localhost:5174/invites/")[1];
  const hash = await sha256Hex(token);
  const insert = seen.find((call) => call.sql.startsWith("INSERT INTO company_invites"));
  assert.ok(insert);
  assert.equal(insert.params.includes(hash), true);
  assert.equal(insert.params.includes(token), false);
  assert.equal(insert.params.includes("m@push.app"), true);
  assert.equal(insert.params.includes(WEEK), true);
  assert.match(insert.sql, /role = 'MEMBER'/);
  assert.match(insert.sql, /company_invites/);
  assert.equal(sent[0].html.includes(sent[0].text.split("\n")[1]), true);
});

test("an invite insert that loses the seat check is SEAT_LIMIT", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const sent: Array<Mail> = [];
  const mailer = { send: async (mail: Mail) => { sent.push(mail); } };
  const query = gate(seen, employer(), async (sql) => {
    if (sql.startsWith("INSERT INTO company_invites")) {return { rows: [], rowCount: 0 };}
    if (sql.includes("lower(") && sql.includes("email")) {return empty;}
    if (sql.includes("AS member_count")) {return { rows: [seat("PRO", "ADMIN", 0, 0)], rowCount: 1 };}
    return empty;
  });
  const res = await handle(post("/api/v1/companies/me/invites", { email: "m@push.app" }, "11111111-1111-4111-8111-11111111111c"), env(), deps(query, undefined, mailer));
  assert.equal(res.status, 403);
  assert.equal((await readJson<Err>(res)).error.code, "SEAT_LIMIT");
  assert.equal(sent.length, 0);
});

test("PRO at one member plus one open invite is SEAT_LIMIT", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const query = gate(seen, employer(), async (sql) => {
    if (sql.includes("AS member_count")) {return { rows: [seat("PRO", "ADMIN", 1, 1)], rowCount: 1 };}
    return empty;
  });
  const res = await handle(post("/api/v1/companies/me/invites", { email: "m@push.app" }, "11111111-1111-4111-8111-11111111111a"), env(), deps(query));
  assert.equal(res.status, 403);
  assert.equal((await readJson<Err>(res)).error.code, "SEAT_LIMIT");
  assert.equal(seen.some((call) => call.sql.startsWith("INSERT INTO company_invites")), false);
});

test("ULTRA allows four seats and blocks the fifth open seat", async () => {
  resetLimits();
  const allowedSeen: Array<Call> = [];
  const sent: Array<Mail> = [];
  const allowed = gate(allowedSeen, employer(), async (sql) => {
    if (sql.startsWith("INSERT INTO company_invites")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("lower(") && sql.includes("email")) {return empty;}
    if (sql.includes("AS member_count")) {return { rows: [seat("ULTRA", "ADMIN", 2, 0)], rowCount: 1 };}
    return empty;
  });
  const ok = await handle(
    post("/api/v1/companies/me/invites", { email: "m@push.app" }, "11111111-1111-4111-8111-11111111111b"),
    env(),
    deps(allowed, undefined, { send: async (mail) => { sent.push(mail); } }),
  );
  assert.equal(ok.status, 201);
  assert.equal(sent.length, 1);

  resetLimits();
  const blockedSeen: Array<Call> = [];
  const blocked = gate(blockedSeen, employer(), async (sql) => {
    if (sql.includes("AS member_count")) {return { rows: [seat("ULTRA", "ADMIN", 4, 1)], rowCount: 1 };}
    return empty;
  });
  const res = await handle(post("/api/v1/companies/me/invites", { email: "n@push.app" }, "11111111-1111-4111-8111-11111111111c"), env(), deps(blocked));
  assert.equal(res.status, 403);
  assert.equal((await readJson<Err>(res)).error.code, "SEAT_LIMIT");
  assert.equal(blockedSeen.some((call) => call.sql.startsWith("INSERT INTO company_invites")), false);
});

test("a non-admin cannot invite", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const query = gate(seen, employer(), async (sql) => {
    if (sql.includes("AS member_count")) {return { rows: [seat("PRO", "MEMBER", 0, 0)], rowCount: 1 };}
    return empty;
  });
  const res = await handle(post("/api/v1/companies/me/invites", { email: "m@push.app" }, "11111111-1111-4111-8111-11111111111d"), env(), deps(query));
  assert.equal(res.status, 403);
  assert.equal((await readJson<Err>(res)).error.code, "FORBIDDEN");
  assert.equal(seen.some((call) => call.sql.startsWith("INSERT INTO company_invites")), false);
});

test("inviting a free-mail address is 422 FREE_MAIL_DOMAIN and sends nothing", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const sent: Array<Mail> = [];
  const mailer = { send: async (mail: Mail) => { sent.push(mail); } };
  const query = gate(seen, employer(), async (sql) => {
    if (sql.includes("AS member_count")) {return { rows: [seat("PRO", "ADMIN", 0, 0)], rowCount: 1 };}
    return empty;
  });
  const res = await handle(post("/api/v1/companies/me/invites", { email: "M@Gmail.com" }, "11111111-1111-4111-8111-111111111120"), env(), deps(query, undefined, mailer));
  assert.equal(res.status, 422);
  const body = await readJson<Err>(res);
  assert.equal(body.error.code, "FREE_MAIL_DOMAIN");
  assert.equal(seen.some((call) => call.sql.includes("lower($2)") || call.sql.startsWith("INSERT INTO company_invites")), false);
  assert.equal(sent.length, 0);
});

test("a failed invite mail deletes the invite", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const mailer = { send: async () => { throw new Error("smtp down"); } };
  const query = gate(seen, employer(), async (sql) => {
    if (sql.startsWith("INSERT INTO company_invites") || sql.startsWith("DELETE FROM company_invites")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("lower(") && sql.includes("email")) {return empty;}
    if (sql.includes("AS member_count")) {return { rows: [seat("PRO", "ADMIN", 0, 0)], rowCount: 1 };}
    return empty;
  });
  const res = await handle(post("/api/v1/companies/me/invites", { email: "m@push.app" }, "11111111-1111-4111-8111-11111111111e"), env(), deps(query, undefined, mailer));
  assert.equal(res.status, 502);
  assert.equal((await readJson<Err>(res)).error.code, "PROVIDER_ERROR");
  const insert = seen.find((call) => call.sql.startsWith("INSERT INTO company_invites"));
  const removed = seen.find((call) => call.sql.startsWith("DELETE FROM company_invites"));
  assert.ok(insert);
  assert.ok(removed);
  assert.equal(removed.params[0], insert.params[0]);
});

test("inviting an existing member is 409", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const query = gate(seen, employer(), async (sql) => {
    if (sql.includes("lower(") && sql.includes("email")) {return { rows: [{ user_id: OTHER }], rowCount: 1 };}
    if (sql.includes("AS member_count")) {return { rows: [seat("PRO", "ADMIN", 0, 0)], rowCount: 1 };}
    return empty;
  });
  const res = await handle(post("/api/v1/companies/me/invites", { email: "m@push.app" }, "11111111-1111-4111-8111-11111111111f"), env(), deps(query));
  assert.equal(res.status, 409);
  assert.equal((await readJson<Err>(res)).error.code, "CONFLICT");
  assert.equal(seen.some((call) => call.sql.startsWith("INSERT INTO company_invites")), false);
});

test("accepting an unknown or expired token is 404", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const missing = gate(seen, employer(), async (sql) => {
    if (sql.includes("FROM company_invites")) {return empty;}
    return empty;
  });
  const unknown = await handle(post("/api/v1/companies/invites/missing-token/accept", {}, "33333333-3333-4333-8333-333333333331"), env(), deps(missing));
  assert.equal(unknown.status, 404);
  assert.equal((await readJson<Err>(unknown)).error.code, "NOT_FOUND");
  assert.equal(seen.some((call) => call.sql.includes("FROM company_invites")), true);

  resetLimits();
  const staleSeen: Array<Call> = [];
  const stale = gate(staleSeen, employer(), async (sql) => {
    if (sql.includes("FROM company_invites")) {
      return { rows: [{ id: "inv", company_id: COMPANY, email: "ada@push.app", expires_at: "2020-01-01T00:00:00.000Z", accepted_at: null }], rowCount: 1 };
    }
    return empty;
  });
  const expired = await handle(post("/api/v1/companies/invites/old-token/accept", {}, "33333333-3333-4333-8333-333333333332"), env(), deps(stale));
  assert.equal(expired.status, 404);
  assert.equal((await readJson<Err>(expired)).error.code, "NOT_FOUND");
  assert.equal(staleSeen.some((call) => call.sql.includes("FROM company_invites")), true);
  assert.equal(staleSeen.some((call) => call.sql.startsWith("INSERT INTO company_members")), false);
});

test("accept is 409 when the company is pending deletion", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const query = gate(seen, employer(), async (sql) => {
    if (sql.includes("FROM company_invites")) {
      return {
        rows: [{
          id: "inv", company_id: COMPANY, email: "ada@push.app",
          expires_at: "2099-01-01T00:00:00.000Z", accepted_at: null,
          deletion_requested_at: NOW.toISOString(),
        }],
        rowCount: 1,
      };
    }
    return empty;
  });
  const res = await handle(post("/api/v1/companies/invites/dying-token/accept", {}, "33333333-3333-4333-8333-33333333333a"), env(), deps(query));
  assert.equal(res.status, 409);
  assert.equal((await readJson<Err>(res)).error.code, "CONFLICT");
  assert.equal(seen.some((call) => call.sql.startsWith("INSERT INTO company_members")), false);
});

test("accept is 409 when the caller is already in a company", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const token = "invite-token";
  const hash = await sha256Hex(token);
  const query = gate(seen, employer(), async (sql, params = []) => {
    if (sql.includes("FROM company_invites")) {
      assert.equal(params[0], hash);
      return { rows: [{ id: "inv", company_id: COMPANY, email: "ADA@push.app", expires_at: "2099-01-01T00:00:00.000Z", accepted_at: null }], rowCount: 1 };
    }
    if (sql.includes("FROM company_members")) {return { rows: [{ company_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" }], rowCount: 1 };}
    return empty;
  });
  const res = await handle(post(`/api/v1/companies/invites/${token}/accept`, {}, "33333333-3333-4333-8333-333333333333"), env(), deps(query));
  assert.equal(res.status, 409);
  assert.equal((await readJson<Err>(res)).error.code, "CONFLICT");
  assert.equal(seen.some((call) => call.sql.startsWith("INSERT INTO company_members")), false);
});

test("accept joins as MEMBER when the email matches", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const query = gate(seen, employer(), async (sql) => {
    if (sql.includes("FROM company_invites") && sql.includes("token_hash")) {
      return { rows: [{ id: "inv", company_id: COMPANY, email: "ada@push.app", expires_at: "2099-01-01T00:00:00.000Z", accepted_at: null }], rowCount: 1 };
    }
    if (sql.includes("SET accepted_at")) {return { rows: [{ company_id: COMPANY }], rowCount: 1 };}
    if (sql.includes("FROM company_members")) {return empty;}
    return empty;
  });
  const res = await handle(post("/api/v1/companies/invites/fresh-token/accept", {}, "33333333-3333-4333-8333-333333333334"), env(), deps(query));
  assert.equal(res.status, 204);
  assert.equal(await res.text(), "");
  const accepted = seen.find((call) => call.sql.includes("SET accepted_at"));
  assert.ok(accepted);
  assert.match(accepted.sql, /accepted_at IS NULL RETURNING company_id\) INSERT INTO company_members .* 'MEMBER'/);
  assert.deepEqual(accepted.params, ["inv", USER, NOW.toISOString()]);
});

test("an invite accepted concurrently by another request is 409", async () => {
  resetLimits();
  const query = gate([], employer(), async (sql) => {
    if (sql.includes("FROM company_invites") && sql.includes("token_hash")) {
      return { rows: [{ id: "inv", company_id: COMPANY, email: "ada@push.app", expires_at: "2099-01-01T00:00:00.000Z", accepted_at: null }], rowCount: 1 };
    }
    return empty;
  });
  const res = await handle(post("/api/v1/companies/invites/fresh-token/accept", {}, "33333333-3333-4333-8333-333333333335"), env(), deps(query));
  assert.equal(res.status, 409);
});

test("a malformed invite token is 404, not 500", async () => {
  resetLimits();
  const res = await handle(new Request("https://core.example/api/v1/companies/invites/%E0%A4%A"), env(), deps(gate([], employer(), async () => empty)));
  assert.equal(res.status, 404);
});

test("an already accepted invite is 409", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const query = gate(seen, employer(), async (sql) => {
    if (sql.includes("FROM company_invites")) {
      return { rows: [{ id: "inv", company_id: COMPANY, email: "ada@push.app", expires_at: "2020-01-01T00:00:00.000Z", accepted_at: NOW.toISOString() }], rowCount: 1 };
    }
    return empty;
  });
  const res = await handle(post("/api/v1/companies/invites/used-token/accept", {}, "33333333-3333-4333-8333-333333333336"), env(), deps(query));
  assert.equal(res.status, 409);
  assert.equal((await readJson<Err>(res)).error.code, "CONFLICT");
  assert.equal(seen.some((call) => call.sql.startsWith("INSERT INTO company_members")), false);
});

test("accept rejects an invite sent to a different email", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const query = gate(seen, employer(), async (sql) => {
    if (sql.includes("FROM company_invites")) {
      return { rows: [{ id: "inv", company_id: COMPANY, email: "other@push.app", expires_at: "2099-01-01T00:00:00.000Z", accepted_at: null }], rowCount: 1 };
    }
    return empty;
  });
  const res = await handle(post("/api/v1/companies/invites/other-token/accept", {}, "33333333-3333-4333-8333-333333333337"), env(), deps(query));
  assert.equal(res.status, 403);
  assert.equal((await readJson<Err>(res)).error.code, "FORBIDDEN");
  assert.equal(seen.some((call) => call.sql.startsWith("INSERT INTO company_members")), false);
});

test("a personal account cannot accept an invite", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(
    post("/api/v1/companies/invites/tok/accept", {}, "33333333-3333-4333-8333-333333333335"),
    env(),
    deps(gate(seen, employer({ is_employer: false }))),
  );
  assert.equal(res.status, 403);
  assert.equal((await readJson<Err>(res)).error.code, "FORBIDDEN");
  assert.equal(seen.some((call) => call.sql.includes("company_invites")), false);
});

test("transfer promotes the member and demotes the previous admin", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const query = gate(seen, employer(), async (sql) => {
    if (sql.includes("AS member_count")) {return { rows: [seat("PRO", "ADMIN", 1, 0)], rowCount: 1 };}
    if (sql.includes("FROM company_members") && sql.includes("user_id = $2")) {return { rows: [{ user_id: OTHER, role: "MEMBER" }], rowCount: 1 };}
    if (sql.startsWith("UPDATE company_members")) {return { rows: [], rowCount: 2 };}
    return empty;
  });
  const res = await handle(patch(`/api/v1/companies/me/members/${OTHER}`, { role: "ADMIN" }), env(), deps(query));
  assert.equal(res.status, 204);
  const updates = seen.filter((call) => call.sql.startsWith("UPDATE company_members"));
  assert.equal(updates.length, 1);
  assert.match(updates[0]?.sql ?? "", /CASE WHEN user_id = \$2 THEN 'ADMIN' ELSE 'MEMBER' END/);
  assert.match(updates[0]?.sql ?? "", /\(user_id = \$2 OR role = 'ADMIN'\)/);
  assert.deepEqual(updates[0]?.params, [COMPANY, OTHER]);
});

test("transfer rejects a non-admin role", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const query = gate(seen, employer(), async (sql) => {
    if (sql.includes("AS member_count")) {return { rows: [seat("PRO", "ADMIN", 1, 0)], rowCount: 1 };}
    return empty;
  });
  const res = await handle(patch(`/api/v1/companies/me/members/${OTHER}`, { role: "MEMBER" }), env(), deps(query));
  assert.equal(res.status, 400);
  assert.equal((await readJson<Err>(res)).error.code, "VALIDATION_ERROR");
  assert.equal(seen.some((call) => call.sql.includes("SET role")), false);
});

test("removing the last admin is 409 and removing a member is 204", async () => {
  resetLimits();
  const blockedSeen: Array<Call> = [];
  const blocked = gate(blockedSeen, employer(), async (sql) => {
    if (sql.includes("AS admins")) {return { rows: [{ admins: 1 }], rowCount: 1 };}
    if (sql.includes("AS member_count")) {return { rows: [seat("PRO", "ADMIN", 1, 0)], rowCount: 1 };}
    if (sql.includes("user_id = $2")) {return { rows: [{ role: "ADMIN" }], rowCount: 1 };}
    return empty;
  });
  const denied = await handle(del(`/api/v1/companies/me/members/${USER}`), env(), deps(blocked));
  assert.equal(denied.status, 409);
  assert.equal((await readJson<Err>(denied)).error.code, "CONFLICT");
  assert.equal(blockedSeen.some((call) => call.sql.startsWith("DELETE FROM company_members")), false);

  resetLimits();
  const seen: Array<Call> = [];
  const query = gate(seen, employer(), async (sql, params = []) => {
    if (sql.startsWith("DELETE FROM company_members")) {
      assert.deepEqual(params, [COMPANY, OTHER]);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("AS member_count")) {return { rows: [seat("PRO", "ADMIN", 1, 0)], rowCount: 1 };}
    if (sql.includes("user_id = $2")) {return { rows: [{ role: "MEMBER" }], rowCount: 1 };}
    return empty;
  });
  const res = await handle(del(`/api/v1/companies/me/members/${OTHER}`), env(), deps(query));
  assert.equal(res.status, 204);
  assert.equal(seen.some((call) => call.sql.startsWith("DELETE FROM company_members")), true);
});

test("DELETE /me for an admin with other members does not mark deletion", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const stripe: Array<string> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    stripe.push(`${init?.method ?? "GET"} ${String(input)}`);
    return Response.json({ data: [] });
  }) as typeof fetch;
  const query = gate(seen, employer({ stripe_customer_id: "cus_user" }), async (sql) => {
    if (sql.includes("AS others")) {
      return { rows: [{ role: "ADMIN", company_id: COMPANY, stripe_customer_id: "cus_co", others: 1 }], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  });
  const res = await handle(del("/api/v1/me"), env(), deps(query, fetchImpl));
  assert.equal(res.status, 409);
  assert.equal((await readJson<Err>(res)).error.code, "ADMIN_TRANSFER_REQUIRED");
  assert.equal(seen.some((call) => call.sql.includes("deletion_requested_at")), false);
  assert.deepEqual(stripe, []);
});

test("sole admin delete marks the company and calls no payment provider", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const providerCalls: Array<string> = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    providerCalls.push(String(input));
    return Response.json({});
  }) as typeof fetch;
  const query = gate(seen, employer({ stripe_customer_id: "cus_user" }), async (sql) => {
    if (sql.includes("AS others")) {
      return { rows: [{ role: "ADMIN", company_id: COMPANY, stripe_customer_id: "cus_co", others: 0 }], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  });
  const res = await handle(del("/api/v1/me"), env(), deps(query, fetchImpl));
  assert.equal(res.status, 204);
  assert.deepEqual(providerCalls, []);
  assert.ok(seen.some((call) => call.sql.includes("UPDATE users SET deletion_requested_at = $2")));
  const company = seen.find((call) => call.sql.includes("UPDATE companies SET deletion_requested_at = $2"));
  assert.ok(company);
  assert.equal(company.params[0], COMPANY);
  assert.equal(company.params[1], NOW.toISOString());
  assert.ok(seen.some((call) => call.sql.includes("UPDATE refresh_tokens SET revoked_at")));
  assert.equal(seen.some((call) => call.sql.includes("FROM users WHERE id") && call.sql.includes("AS others")), false);
});

test("email login clears the company deletion mark", async () => {
  resetLimits();
  const passwordHash = await hashPassword("secret123");
  const sqls: Array<string> = [];
  const query: Deps["query"] = async (sql) => {
    sqls.push(sql);
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("deletion_requested_at")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("FROM users") && sql.includes("lower(email)")) {
      return {
        rows: [{
          id: USER,
          password_hash: passwordHash,
          email_verified_at: NOW.toISOString(),
          is_employer: true,
          email: "ada@push.app",
        }],
        rowCount: 1,
      };
    }
    if (sql.includes("INSERT INTO refresh_tokens")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("FROM users WHERE id")) {return { rows: [employer()], rowCount: 1 };}
    return empty;
  };
  const res = await handle(
    new Request("https://core.example/api/v1/auth/email/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "ada@push.app", password: "secret123" }),
    }),
    { APP_ENV: "production", MANAGED_AI: "1" },
    { query, now: () => NOW },
  );
  assert.equal(res.status, 200);
  assert.ok(sqls.some((sql) => sql.includes("UPDATE companies SET deletion_requested_at = NULL") && sql.includes("role = 'ADMIN'")));
});

test("admin PATCH sets company profile fields and GET returns logoUrl", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const query = gate(seen, employer(), async (sql) => {
    if (sql.startsWith("UPDATE companies")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("AS member_count")) {return { rows: [profileRow()], rowCount: 1 };}
    return empty;
  });
  const res = await handle(patch("/api/v1/companies/me", PROFILE), env(), deps(query));
  assert.equal(res.status, 200);
  const expected = {
    id: COMPANY,
    bNo: BNO,
    name: "푸시",
    plan: "PRO",
    verifiedAt: "2026-10-21T00:00:00Z",
    role: "ADMIN",
    seats: { used: 0, limit: 2 },
    logoKey: PROFILE.logoKey,
    logoUrl: "/api/v1/uploads/images/" + encodeURIComponent(PROFILE.logoKey),
    industry: PROFILE.industry,
    website: PROFILE.website,
    intro: PROFILE.intro,
    representativeName: PROFILE.representativeName,
    legalName: null,
  };
  assert.deepEqual(await res.json(), { data: expected });
  const update = seen.find((call) => call.sql.startsWith("UPDATE companies"));
  assert.ok(update);
  assert.equal(update.params[0], COMPANY);
  for (const value of Object.values(PROFILE)) {assert.equal(update.params.includes(value), true);}
  assert.match(update.sql, /logo_key/);
  assert.match(update.sql, /representative_name/);
  assert.equal(update.sql.includes("b_no"), false);
  assert.equal(/\bname\s*=/.test(update.sql), false);
  assert.equal(update.sql.includes("verified_at"), false);
  const got = await handle(get("/api/v1/companies/me"), env(), deps(query));
  assert.equal(got.status, 200);
  assert.deepEqual(await got.json(), { data: expected });

  resetLimits();
  const memberSeen: Array<Call> = [];
  const member = gate(memberSeen, employer(), async (sql) => {
    if (sql.startsWith("UPDATE companies")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("AS member_count")) {return { rows: [seat("PRO", "MEMBER", 1, 0)], rowCount: 1 };}
    return empty;
  });
  const denied = await handle(patch("/api/v1/companies/me", PROFILE), env(), deps(member));
  assert.equal(denied.status, 403);
  assert.equal((await readJson<Err>(denied)).error.code, "FORBIDDEN");
  assert.equal(memberSeen.some((call) => call.sql.startsWith("UPDATE companies")), false);

  resetLimits();
  const badSeen: Array<Call> = [];
  const badQuery = gate(badSeen, employer(), async (sql) => {
    if (sql.startsWith("UPDATE companies")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("AS member_count")) {return { rows: [profileRow()], rowCount: 1 };}
    return empty;
  });
  const bad = await handle(patch("/api/v1/companies/me", { bNo: BNO, name: "다른회사" }), env(), deps(badQuery));
  assert.equal(bad.status, 400);
  assert.equal((await readJson<Err>(bad)).error.code, "VALIDATION_ERROR");
  assert.equal(badSeen.some((call) => call.sql.startsWith("UPDATE companies")), false);
});

test("GET /companies/me omits profile keys when the profile columns are missing", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  let profileAttempts = 0;
  const query = gate(seen, employer(), async (sql) => {
    if (sql.includes("logo_key") || sql.includes("representative_name")) {
      profileAttempts += 1;
      throw undefinedColumn("logo_key");
    }
    if (sql.includes("AS member_count")) {
      return {
        rows: [{
          id: COMPANY,
          b_no: null,
          name: "백필",
          plan: null,
          verified_at: null,
          role: "ADMIN",
          member_count: 0,
          invite_count: 0,
        }],
        rowCount: 1,
      };
    }
    return empty;
  });
  const res = await handle(get("/api/v1/companies/me"), env(), deps(query));
  assert.equal(profileAttempts, 1);
  assert.equal(res.status, 200);
  const body = await readJson<{ data: Company }>(res);
  assert.deepEqual(Object.keys(body.data), ["id", "bNo", "name", "plan", "verifiedAt", "role", "seats"]);
  assert.equal(body.data.id, COMPANY);
  assert.equal(body.data.bNo, "");
  assert.equal(body.data.name, "백필");
  assert.equal(body.data.plan, null);
  assert.equal(body.data.verifiedAt, null);
  assert.equal(body.data.role, "ADMIN");
  assert.deepEqual(body.data.seats, { used: 0, limit: 0 });
  assert.equal(seen.some((call) => call.sql.includes("AS member_count") && !call.sql.includes("logo_key")), true);
});

test("GET /companies/me/invites returns pending invites to a member; send, resend and cancel stay admin-only", async () => {
  resetLimits();
  const memberSeen: Array<Call> = [];
  const pendingId = "11111111-1111-4111-8111-1111111111a1";
  const memberRows = [
    { id: "i1", email: "a@push.app", expires_at: "2026-10-22T00:00:00.000Z" },
    { id: "i2", email: "b@push.app", expires_at: "2026-10-28T00:00:00.000Z" },
  ];
  const member = gate(memberSeen, employer(), async (sql) => {
    if (sql.includes("AS member_count")) {return { rows: [seat("PRO", "MEMBER", 1, 2)], rowCount: 1 };}
    if (sql.includes("FROM company_invites") && !sql.includes("AS member_count")) {return { rows: memberRows, rowCount: 2 };}
    return empty;
  });
  const listed = await handle(get("/api/v1/companies/me/invites"), env(), deps(member));
  assert.equal(listed.status, 200);
  assert.deepEqual(await listed.json(), {
    data: [
      { id: "i1", email: "a@push.app", expiresAt: "2026-10-22T00:00:00Z", invitedAt: "2026-10-15T00:00:00Z" },
      { id: "i2", email: "b@push.app", expiresAt: "2026-10-28T00:00:00Z", invitedAt: "2026-10-21T00:00:00Z" },
    ],
  });
  const memberList = memberSeen.find((call) => call.sql.includes("FROM company_invites") && !call.sql.includes("AS member_count"));
  assert.ok(memberList);
  assert.equal(memberList.params[0], COMPANY);

  resetLimits();
  const posted = await handle(post("/api/v1/companies/me/invites", { email: "c@push.app" }, "11111111-1111-4111-8111-1111111111a1"), env(), deps(member));
  assert.equal(posted.status, 403);
  assert.equal((await readJson<Err>(posted)).error.code, "FORBIDDEN");
  const removed = await handle(del(`/api/v1/companies/me/invites/${pendingId}`), env(), deps(member));
  assert.equal(removed.status, 403);
  assert.equal((await readJson<Err>(removed)).error.code, "FORBIDDEN");
  const resent = await handle(post(`/api/v1/companies/me/invites/${pendingId}/resend`, {}, "11111111-1111-4111-8111-1111111111a2"), env(), deps(member));
  assert.equal(resent.status, 403);
  assert.equal((await readJson<Err>(resent)).error.code, "FORBIDDEN");
  assert.equal(memberSeen.some((call) => call.sql.startsWith("INSERT INTO company_invites") || call.sql.startsWith("DELETE FROM company_invites") || call.sql.startsWith("UPDATE company_invites")), false);

  resetLimits();
  const missing = await handle(get("/api/v1/companies/me/invites"), env(), deps(gate([], employer(), async () => empty)));
  assert.equal(missing.status, 404);
  assert.equal((await readJson<Err>(missing)).error.code, "NOT_FOUND");

  resetLimits();
  const seen: Array<Call> = [];
  const query = gate(seen, employer(), async (sql) => {
    if (sql.includes("AS member_count")) {return { rows: [seat("PRO", "ADMIN", 0, 1)], rowCount: 1 };}
    if (sql.includes("FROM company_invites")) {
      return {
        rows: [
          { id: "i1", email: "a@push.app", expires_at: "2026-10-22T00:00:00.000Z", token: "raw-token", token_hash: "hash-1" },
          { id: "i2", email: "b@push.app", expires_at: "2026-10-28T00:00:00.000Z", token: "other-token", token_hash: "hash-2" },
        ],
        rowCount: 2,
      };
    }
    return empty;
  });
  const res = await handle(get("/api/v1/companies/me/invites"), env(), deps(query));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    data: [
      { id: "i1", email: "a@push.app", expiresAt: "2026-10-22T00:00:00Z", invitedAt: "2026-10-15T00:00:00Z" },
      { id: "i2", email: "b@push.app", expiresAt: "2026-10-28T00:00:00Z", invitedAt: "2026-10-21T00:00:00Z" },
    ],
  });
  const list = seen.find((call) => call.sql.includes("FROM company_invites") && !call.sql.includes("AS member_count"));
  assert.ok(list);
  assert.match(list.sql, /accepted_at IS NULL/);
  assert.match(list.sql, /expires_at > /);
  assert.match(list.sql, /ORDER BY expires_at ASC, id ASC/);
  assert.equal(list.sql.includes("token"), false);
  assert.equal(list.params[0], COMPANY);
  assert.equal(list.params[1], NOW.toISOString());
});

test("POST invite resends a pending invite and records the inviter on insert", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const sent: Array<Mail> = [];
  const pendingId = "iiiiiiii-iiii-4iii-8iii-iiiiiiiiiiii";
  const mailer = { send: async (mail: Mail) => { sent.push(mail); } };
  const query = gate(seen, employer(), async (sql) => {
    if (sql.startsWith("UPDATE company_invites")) {
      assert.equal(sent.length, 0, "the new link is stored before it is mailed");
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("INSERT INTO company_invites")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("AS member_count")) {return { rows: [seat("PRO", "ADMIN", 1, 1)], rowCount: 1 };}
    if (sql.includes("FROM company_invites")) {return { rows: [{ id: pendingId, email: "m@push.app" }], rowCount: 1 };}
    if (sql.includes("lower(") && sql.includes("email")) {return empty;}
    return empty;
  });
  const res = await handle(
    post("/api/v1/companies/me/invites", { email: "M@Push.app" }, "11111111-1111-4111-8111-111111111201"),
    env(),
    deps(query, undefined, mailer),
  );
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), { data: { email: "m@push.app" } });
  assert.equal(seen.some((call) => call.sql.startsWith("INSERT INTO company_invites")), false);
  assert.equal(sent.length, 1);
  const token = sent[0].text.split("http://localhost:5174/invites/")[1];
  const hash = await sha256Hex(token);
  const update = seen.find((call) => call.sql.startsWith("UPDATE company_invites"));
  assert.ok(update);
  assert.match(update.sql, /token_hash/);
  assert.match(update.sql, /inviter_user_id/);
  assert.equal(update.params.includes(pendingId), true);
  assert.equal(update.params.includes(hash), true);
  assert.equal(update.params.includes(token), false);
  assert.equal(update.params.includes(WEEK), true);
  assert.equal(update.params.includes(USER), true);

  resetLimits();
  const failSeen: Array<Call> = [];
  const failMail = { send: async () => { throw new Error("smtp down"); } };
  const failQuery = gate(failSeen, employer(), async (sql) => {
    if (sql.startsWith("UPDATE company_invites") || sql.startsWith("DELETE FROM company_invites")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("AS member_count")) {return { rows: [seat("PRO", "ADMIN", 1, 1)], rowCount: 1 };}
    if (sql.includes("FROM company_invites")) {return { rows: [{ id: pendingId }], rowCount: 1 };}
    if (sql.includes("lower(") && sql.includes("email")) {return empty;}
    return empty;
  });
  const failed = await handle(
    post("/api/v1/companies/me/invites", { email: "m@push.app" }, "11111111-1111-4111-8111-111111111202"),
    env(),
    deps(failQuery, undefined, failMail),
  );
  assert.equal(failed.status, 502);
  assert.equal((await readJson<Err>(failed)).error.code, "PROVIDER_ERROR");
  // Stored, then put back as it was.
  assert.equal(failSeen.filter((call) => call.sql.startsWith("UPDATE company_invites")).length, 2);
  assert.equal(failSeen.some((call) => call.sql.startsWith("DELETE FROM company_invites")), false);

  resetLimits();
  const insertSeen: Array<Call> = [];
  const insertSent: Array<Mail> = [];
  const insertQuery = gate(insertSeen, employer(), async (sql) => {
    if (sql.startsWith("INSERT INTO company_invites")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("AS member_count")) {return { rows: [seat("PRO", "ADMIN", 0, 0)], rowCount: 1 };}
    if (sql.includes("FROM company_invites")) {return empty;}
    if (sql.includes("lower(") && sql.includes("email")) {return empty;}
    return empty;
  });
  const created = await handle(
    post("/api/v1/companies/me/invites", { email: "new@push.app" }, "11111111-1111-4111-8111-111111111203"),
    env(),
    deps(insertQuery, undefined, { send: async (mail) => { insertSent.push(mail); } }),
  );
  assert.equal(created.status, 201);
  assert.deepEqual(await created.json(), { data: { email: "new@push.app" } });
  const insert = insertSeen.find((call) => call.sql.startsWith("INSERT INTO company_invites"));
  assert.ok(insert);
  assert.match(insert.sql, /inviter_user_id/);
  assert.equal(insert.params.includes(USER), true);
  assert.equal(insert.params.includes("new@push.app"), true);
  assert.equal(insert.params.includes(WEEK), true);
  const raw = insertSent[0].text.split("http://localhost:5174/invites/")[1];
  assert.equal(insert.params.includes(raw), false);
  assert.equal(insert.params.includes(await sha256Hex(raw)), true);

  resetLimits();
  const legacySeen: Array<Call> = [];
  const legacySent: Array<Mail> = [];
  const legacy = gate(legacySeen, employer(), async (sql) => {
    if (sql.startsWith("INSERT INTO company_invites") && sql.includes("inviter_user_id")) {
      assert.equal(legacySent.length, 0);
      throw undefinedColumn("inviter_user_id");
    }
    if (sql.startsWith("INSERT INTO company_invites")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("AS member_count")) {return { rows: [seat("PRO", "ADMIN", 0, 0)], rowCount: 1 };}
    if (sql.includes("FROM company_invites")) {return empty;}
    if (sql.includes("lower(") && sql.includes("email")) {return empty;}
    return empty;
  });
  const legacyRes = await handle(
    post("/api/v1/companies/me/invites", { email: "old@push.app" }, "11111111-1111-4111-8111-111111111204"),
    env(),
    deps(legacy, undefined, { send: async (mail) => { legacySent.push(mail); } }),
  );
  assert.equal(legacyRes.status, 201);
  const inserts = legacySeen.filter((call) => call.sql.startsWith("INSERT INTO company_invites"));
  assert.equal(inserts.length, 2);
  assert.match(inserts[0].sql, /inviter_user_id/);
  assert.equal(inserts[1].sql.includes("inviter_user_id"), false);
  assert.equal(inserts[1].params.includes(USER), false);
  assert.equal(legacySent.length, 1);
});

test("GET /companies/invites/{token} previews the invite without accepting it", async () => {
  const token = "preview-token";
  const hash = await sha256Hex(token);
  const inviteRow = {
    id: "inv",
    company_id: COMPANY,
    email: "m@push.app",
    expires_at: "2026-11-01T00:00:00.000Z",
    accepted_at: null,
    deletion_requested_at: null,
    company_name: "푸시",
  };
  const previewQuery = (
    seen: Array<Call>,
    row: Row | null,
    inviter: Row | null,
    expectedHash = hash,
  ): Deps["query"] => gate(seen, employer(), async (sql, params = []) => {
    if (sql.includes("token_hash")) {
      assert.equal(params[0], expectedHash);
      return row ? { rows: [row], rowCount: 1 } : empty;
    }
    if (sql.includes("m.user_id = $2")) {return inviter ? { rows: [inviter], rowCount: 1 } : empty;}
    if (sql.includes("m.role = 'ADMIN'") && sql.includes("display_name")) {
      return { rows: [{ display_name: "Ada", role: "ADMIN" }], rowCount: 1 };
    }
    return empty;
  });

  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(bare(`/api/v1/companies/invites/${token}`), env(), deps(previewQuery(seen, {
    ...inviteRow,
    inviter_user_id: OTHER,
  }, { display_name: "민수", role: "MEMBER" })));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    data: {
      companyName: "푸시",
      inviterName: "민수",
      inviterRole: "MEMBER",
      email: "m@push.app",
      expiresAt: "2026-11-01T00:00:00Z",
    },
  });
  assert.equal(seen.some((call) => call.sql.includes("SET accepted_at")), false);
  assert.equal(seen.some((call) => call.sql.startsWith("UPDATE")), false);

  resetLimits();
  const nullSeen: Array<Call> = [];
  const nullRes = await handle(bare(`/api/v1/companies/invites/${token}`), env(), deps(previewQuery(nullSeen, {
    ...inviteRow,
    inviter_user_id: null,
  }, null)));
  assert.equal(nullRes.status, 200);
  assert.deepEqual(await nullRes.json(), {
    data: {
      companyName: "푸시",
      inviterName: "Ada",
      inviterRole: "ADMIN",
      email: "m@push.app",
      expiresAt: "2026-11-01T00:00:00Z",
    },
  });
  const adminSql = nullSeen.find((call) => call.sql.includes("m.role = 'ADMIN'") && call.sql.includes("display_name"));
  assert.ok(adminSql);
  assert.match(adminSql.sql, /ORDER BY m\.created_at ASC, m\.user_id ASC/);
  assert.equal(nullSeen.some((call) => call.sql.startsWith("UPDATE")), false);

  resetLimits();
  const unknown = await handle(
    bare("/api/v1/companies/invites/missing-token"),
    env(),
    deps(previewQuery([], null, null, await sha256Hex("missing-token"))),
  );
  assert.equal(unknown.status, 404);
  assert.equal((await readJson<Err>(unknown)).error.code, "NOT_FOUND");
});

test("an expired invite says who sent it and when it ended", async () => {
  const token = "expired-token";
  const row = {
    id: "inv",
    company_id: COMPANY,
    email: "m@push.app",
    expires_at: "2020-01-01T00:00:00.000Z",
    accepted_at: null,
    deletion_requested_at: null,
    company_name: "푸시",
    inviter_user_id: OTHER,
  };
  type Expired = { error: { code: string; details: { reason: string; companyName: string; inviterName: string; expiresAt: string | null } } };
  const query = (inviter: Row | null, admin: Row | null): Deps["query"] =>
    gate([], employer(), async (sql) => {
      if (sql.includes("token_hash")) {
        assert.equal(sql.includes("inviter_user_id"), true);
        return { rows: [row], rowCount: 1 };
      }
      if (sql.includes("m.user_id = $2")) {return inviter ? { rows: [inviter], rowCount: 1 } : empty;}
      if (sql.includes("m.role = 'ADMIN'") && sql.includes("display_name")) {return admin ? { rows: [admin], rowCount: 1 } : empty;}
      return empty;
    });

  resetLimits();
  const preview = await handle(bare(`/api/v1/companies/invites/${token}`), env(), deps(query({ display_name: "민수", role: "MEMBER" }, null)));
  assert.equal(preview.status, 404);
  assert.deepEqual((await readJson<Expired>(preview)).error.details, {
    reason: "EXPIRED", companyName: "푸시", inviterName: "민수", expiresAt: "2020-01-01T00:00:00Z",
  });

  resetLimits();
  const gone = await handle(bare(`/api/v1/companies/invites/${token}`), env(), deps(query(null, null)));
  assert.equal(gone.status, 404);
  assert.equal((await readJson<Expired>(gone)).error.details.inviterName, "");

  resetLimits();
  const accept = await handle(
    post(`/api/v1/companies/invites/${token}/accept`, {}, "33333333-3333-4333-8333-3333333333e1"),
    env(),
    deps(query({ display_name: "민수", role: "ADMIN" }, null)),
  );
  assert.equal(accept.status, 404);
  const acceptBody = await readJson<Expired>(accept);
  assert.equal(acceptBody.error.code, "NOT_FOUND");
  assert.deepEqual(acceptBody.error.details, {
    reason: "EXPIRED", companyName: "푸시", inviterName: "민수", expiresAt: "2020-01-01T00:00:00Z",
  });
});

test("RESEND_API_KEY uses the invite token as the idempotency key", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const calls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ input, init });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const query = gate(seen, employer(), async (sql) => {
    if (sql.startsWith("INSERT INTO company_invites")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("lower(") && sql.includes("email")) {return empty;}
    if (sql.includes("AS member_count")) {return { rows: [seat("PRO", "ADMIN", 0, 0)], rowCount: 1 };}
    return empty;
  });
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("live fetch");
  });
  try {
    const res = await handle(
      post("/api/v1/companies/me/invites", { email: "m@push.app" }, "11111111-1111-4111-8111-111111111121"),
      env({ RESEND_API_KEY: "re_invite_secret", MAIL_FROM: "Push <no-reply@push.app>" }),
      deps(query, fetchImpl),
    );
    assert.equal(res.status, 201);
    assert.equal(calls.length, 1);
    const request = calls[0].input instanceof Request ? calls[0].input : new Request(calls[0].input, calls[0].init);
    const body = await readJson<{ from: string; to: string; text: string }>(request);
    assert.equal(request.url, "https://api.resend.com/emails");
    assert.equal(request.headers.get("authorization"), "Bearer re_invite_secret");
    assert.equal(body.from, "Push <no-reply@push.app>");
    assert.equal(body.to, "m@push.app");
    assert.match(body.text, /\nhttp:\/\/localhost:5174\/invites\/[^/\s]+$/);
    assert.equal(request.headers.get("idempotency-key"), body.text.split("http://localhost:5174/invites/")[1]);
  } finally {
    globalThis.fetch = original;
  }
});

test("legalName is returned, patched trimmed, cleared by empty text and bounded", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const query = gate(seen, employer(), async (sql) => {
    if (sql.startsWith("UPDATE companies")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("AS member_count")) {return { rows: [{ ...profileRow(), legal_name: "주식회사 푸시" }], rowCount: 1 };}
    return empty;
  });
  const res = await handle(patch("/api/v1/companies/me", { legalName: "  주식회사 푸시  " }), env(), deps(query));
  assert.equal(res.status, 200);
  assert.equal((await readJson<{ data: { legalName: string } }>(res)).data.legalName, "주식회사 푸시");
  const update = seen.find((call) => call.sql.startsWith("UPDATE companies"));
  assert.ok(update);
  assert.match(update.sql, /legal_name = \$2/);
  assert.deepEqual(update.params, [COMPANY, "주식회사 푸시"]);
  assert.match(seen.find((call) => call.sql.includes("AS member_count"))?.sql ?? "", /legal_name/);

  for (const [key, value] of [["empty", "   "], ["null", null]] as const) {
    resetLimits();
    const clearSeen: Array<Call> = [];
    const clear = gate(clearSeen, employer(), async (sql) => sql.includes("AS member_count") ? { rows: [profileRow()], rowCount: 1 } : { rows: [], rowCount: 1 });
    const cleared = await handle(patch("/api/v1/companies/me", { legalName: value }), env(), deps(clear));
    assert.equal(cleared.status, 200, key);
    assert.deepEqual(clearSeen.find((call) => call.sql.startsWith("UPDATE companies"))?.params, [COMPANY, null]);
  }

  for (const bad of ["가".repeat(121), 7]) {
    resetLimits();
    const badSeen: Array<Call> = [];
    const rejected = await handle(patch("/api/v1/companies/me", { legalName: bad }), env(), deps(gate(badSeen, employer(), async (sql) => sql.includes("AS member_count") ? { rows: [profileRow()], rowCount: 1 } : empty)));
    assert.equal(rejected.status, 400);
    assert.equal(badSeen.some((call) => call.sql.startsWith("UPDATE companies")), false);
  }

  resetLimits();
  const oldSeen: Array<Call> = [];
  const old = gate(oldSeen, employer(), async (sql) => {
    if (sql.startsWith("UPDATE companies") && sql.includes("legal_name")) {throw undefinedColumn("legal_name");}
    if (sql.includes("AS member_count")) {return { rows: [profileRow()], rowCount: 1 };}
    return { rows: [], rowCount: 1 };
  });
  const fallback = await handle(patch("/api/v1/companies/me", { legalName: "푸시", industry: "SW" }), env(), deps(old));
  assert.equal(fallback.status, 200);
  const updates = oldSeen.filter((call) => call.sql.startsWith("UPDATE companies"));
  assert.equal(updates.length, 2);
  assert.equal(updates[1].sql.includes("legal_name"), false);
  assert.deepEqual(updates[1].params, [COMPANY, "SW"]);
});

test("verify stores an optional trimmed legalName and returns it", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const { fetchImpl } = ntsFetch("01", "01");
  const query = gate(seen, employer(), async (sql) => sql.startsWith("INSERT INTO") ? { rows: [], rowCount: 1 } : empty);
  const res = await handle(post("/api/v1/companies/verify", { ...VERIFY, legalName: " 주식회사 푸시 " }, "11111111-1111-4111-8111-111111111f01"), env(), deps(query, fetchImpl));
  assert.equal(res.status, 201);
  assert.equal((await readJson<{ data: { legalName: string } }>(res)).data.legalName, "주식회사 푸시");
  const insert = seen.find((call) => call.sql.startsWith("INSERT INTO companies"));
  assert.ok(insert);
  assert.match(insert.sql, /legal_name/);
  assert.equal(insert.params.includes("주식회사 푸시"), true);

  resetLimits();
  const oldSeen: Array<Call> = [];
  const old = gate(oldSeen, employer(), async (sql) => {
    if (sql.startsWith("INSERT INTO companies") && sql.includes("legal_name")) {throw undefinedColumn("legal_name");}
    return sql.startsWith("INSERT INTO") ? { rows: [], rowCount: 1 } : empty;
  });
  const fallback = await handle(post("/api/v1/companies/verify", { ...VERIFY, legalName: "푸시" }, "11111111-1111-4111-8111-111111111f02"), env(), deps(old, ntsFetch("01", "01").fetchImpl));
  assert.equal(fallback.status, 201);
  assert.equal(oldSeen.filter((call) => call.sql.startsWith("INSERT INTO companies")).length, 2);

  resetLimits();
  const longRes = await handle(post("/api/v1/companies/verify", { ...VERIFY, legalName: "가".repeat(121) }, "11111111-1111-4111-8111-111111111f03"), env(), deps(gate([], employer()), ntsFetch("01", "01").fetchImpl));
  assert.equal(longRes.status, 400);
});

const INVITE_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

const SENT_LONG_AGO = "2026-10-15T00:00:00.000Z";
const LIVE_SENT_DAYS_AGO = "2026-10-25T00:00:00.000Z";

test("POST /companies/me/invites/{id}/resend claims the seat and cooldown in one UPDATE, then mails the new link", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const sent: Array<Mail> = [];
  const query = gate(seen, employer(), async (sql) => {
    if (sql.startsWith("UPDATE company_invites")) {
      assert.equal(sent.length, 0);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("AS member_count")) {return { rows: [seat("PRO", "ADMIN", 0, 1)], rowCount: 1 };}
    if (sql.startsWith("SELECT id, email, token_hash, expires_at FROM company_invites")) {
      return { rows: [{ id: INVITE_ID, email: "m@push.app", token_hash: "old", expires_at: "2020-01-01T00:00:00.000Z" }], rowCount: 1 };
    }
    return empty;
  });
  const res = await handle(
    post(`/api/v1/companies/me/invites/${INVITE_ID}/resend`, {}, "11111111-1111-4111-8111-111111111f11"),
    env(),
    deps(query, undefined, { send: async (mail) => { sent.push(mail); } }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { data: { id: INVITE_ID, email: "m@push.app", expiresAt: WEEK.replace(".000Z", "Z"), invitedAt: "2026-10-21T00:00:00Z" } });
  const lookup = seen.find((call) => call.sql.startsWith("SELECT id, email, token_hash, expires_at FROM company_invites"));
  assert.ok(lookup);
  assert.match(lookup.sql, /accepted_at IS NULL/);
  assert.deepEqual(lookup.params, [INVITE_ID, COMPANY]);
  const token = sent[0].text.split("http://localhost:5174/invites/")[1];
  const update = seen.find((call) => call.sql.startsWith("UPDATE company_invites"));
  assert.ok(update);
  assert.match(update.sql, /accepted_at IS NULL AND expires_at <= \$5\s+AND \(expires_at > \$6 OR \(/);
  assert.match(update.sql, /\) < \$7\)/);
  const cutoff = new Date(NOW.getTime() + 7 * 24 * 60 * 60 * 1000 - 60 * 1000).toISOString();
  assert.deepEqual(update.params, [INVITE_ID, COMPANY, await sha256Hex(token), WEEK, cutoff, NOW.toISOString(), 2, USER]);

  resetLimits();
  const failSeen: Array<Call> = [];
  const failQuery = gate(failSeen, employer(), async (sql) => {
    if (sql.includes("AS member_count")) {return { rows: [seat("PRO", "ADMIN", 0, 1)], rowCount: 1 };}
    if (sql.startsWith("UPDATE company_invites")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("FROM company_invites")) {return { rows: [{ id: INVITE_ID, email: "m@push.app", token_hash: "old", expires_at: SENT_LONG_AGO }], rowCount: 1 };}
    return empty;
  });
  const failed = await handle(
    post(`/api/v1/companies/me/invites/${INVITE_ID}/resend`, {}, "11111111-1111-4111-8111-111111111f12"),
    env(),
    deps(failQuery, undefined, { send: async () => { throw new Error("smtp down"); } }),
  );
  assert.equal(failed.status, 502);
  const updates = failSeen.filter((call) => call.sql.startsWith("UPDATE company_invites"));
  assert.equal(updates.length, 2);
  assert.deepEqual(updates[1].params, [INVITE_ID, "old", SENT_LONG_AGO]);

  resetLimits();
  const fullSeen: Array<Call> = [];
  const full = gate(fullSeen, employer(), async (sql) => {
    if (sql.includes("AS member_count")) {return { rows: [seat("PRO", "ADMIN", 1, 1)], rowCount: 1 };}
    if (sql.startsWith("UPDATE company_invites")) {return { rows: [], rowCount: 0 };}
    if (sql.includes("FROM company_invites")) {return { rows: [{ id: INVITE_ID, email: "m@push.app", token_hash: "old", expires_at: "2020-01-01T00:00:00.000Z" }], rowCount: 1 };}
    return empty;
  });
  const sentFull: Array<Mail> = [];
  const limited = await handle(post(`/api/v1/companies/me/invites/${INVITE_ID}/resend`, {}, "11111111-1111-4111-8111-111111111f13"), env(), deps(full, undefined, { send: async (mail) => { sentFull.push(mail); } }));
  assert.equal(limited.status, 403);
  assert.equal((await readJson<Err>(limited)).error.code, "SEAT_LIMIT");
  assert.equal(sentFull.length, 0);
  assert.equal(fullSeen.filter((call) => call.sql.startsWith("UPDATE company_invites")).length, 1);

  resetLimits();
  const raceSeen: Array<Call> = [];
  const race = gate(raceSeen, employer(), async (sql) => {
    if (sql.includes("AS member_count")) {return { rows: [seat("PRO", "ADMIN", 0, 1)], rowCount: 1 };}
    if (sql.startsWith("UPDATE company_invites")) {return { rows: [], rowCount: 0 };}
    if (sql.includes("FROM company_invites")) {return { rows: [{ id: INVITE_ID, email: "m@push.app", token_hash: "old", expires_at: LIVE_SENT_DAYS_AGO }], rowCount: 1 };}
    return empty;
  });
  const raced = await handle(post(`/api/v1/companies/me/invites/${INVITE_ID}/resend`, {}, "11111111-1111-4111-8111-111111111f17"), env(), deps(race, undefined, { send: async () => {} }));
  assert.equal(raced.status, 429);
  assert.deepEqual((await readJson<Err>(raced)).error.details, { retryAfterSec: 60 });

  resetLimits();
  const coolSeen: Array<Call> = [];
  const justSent = new Date(NOW.getTime() + 7 * 24 * 60 * 60 * 1000 - 20 * 1000).toISOString();
  const cool = gate(coolSeen, employer(), async (sql) => {
    if (sql.includes("AS member_count")) {return { rows: [seat("PRO", "ADMIN", 0, 1)], rowCount: 1 };}
    if (sql.includes("FROM company_invites")) {return { rows: [{ id: INVITE_ID, email: "m@push.app", token_hash: "old", expires_at: justSent }], rowCount: 1 };}
    return empty;
  });
  const hot = await handle(post(`/api/v1/companies/me/invites/${INVITE_ID}/resend`, {}, "11111111-1111-4111-8111-111111111f18"), env(), deps(cool, undefined, { send: async () => { throw new Error("must not mail"); } }));
  assert.equal(hot.status, 429);
  assert.equal(hot.headers.get("retry-after"), "40");
  assert.deepEqual((await readJson<Err>(hot)).error.details, { retryAfterSec: 40 });
  assert.equal(coolSeen.some((call) => call.sql.startsWith("UPDATE company_invites")), false);

  resetLimits();
  const oldSeen: Array<Call> = [];
  const old = gate(oldSeen, employer(), async (sql) => {
    if (sql.startsWith("UPDATE company_invites") && sql.includes("inviter_user_id")) {throw undefinedColumn("inviter_user_id");}
    if (sql.startsWith("UPDATE company_invites")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("AS member_count")) {return { rows: [seat("PRO", "ADMIN", 0, 1)], rowCount: 1 };}
    if (sql.includes("FROM company_invites")) {return { rows: [{ id: INVITE_ID, email: "m@push.app", token_hash: "old", expires_at: SENT_LONG_AGO }], rowCount: 1 };}
    return empty;
  });
  const legacy = await handle(post(`/api/v1/companies/me/invites/${INVITE_ID}/resend`, {}, "11111111-1111-4111-8111-111111111f19"), env(), deps(old, undefined, { send: async () => {} }));
  assert.equal(legacy.status, 200);
  const fallbackUpdate = oldSeen.filter((call) => call.sql.startsWith("UPDATE company_invites"))[1];
  assert.equal(fallbackUpdate.params.length, 7);

  resetLimits();
  const gone = gate([], employer(), async (sql) => sql.includes("AS member_count") ? { rows: [seat("PRO", "ADMIN", 0, 0)], rowCount: 1 } : empty);
  const missing = await handle(post(`/api/v1/companies/me/invites/${INVITE_ID}/resend`, {}, "11111111-1111-4111-8111-111111111f14"), env(), deps(gone, undefined, { send: async () => {} }));
  assert.equal(missing.status, 404);
  assert.equal((await readJson<Err>(missing)).error.code, "NOT_FOUND");

  resetLimits();
  const bad = await handle(post("/api/v1/companies/me/invites/not-a-uuid/resend", {}, "11111111-1111-4111-8111-111111111f15"), env(), deps(gone, undefined, { send: async () => {} }));
  assert.equal(bad.status, 404);

  resetLimits();
  const memberQuery = gate([], employer(), async (sql) => sql.includes("AS member_count") ? { rows: [seat("PRO", "MEMBER", 1, 0)], rowCount: 1 } : empty);
  const denied = await handle(post(`/api/v1/companies/me/invites/${INVITE_ID}/resend`, {}, "11111111-1111-4111-8111-111111111f16"), env(), deps(memberQuery, undefined, { send: async () => {} }));
  assert.equal(denied.status, 403);
});

test("DELETE /companies/me/invites/{id} removes an unaccepted invite of my company", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const query = gate(seen, employer(), async (sql) => {
    if (sql.includes("AS member_count")) {return { rows: [seat("PRO", "ADMIN", 0, 1)], rowCount: 1 };}
    if (sql.startsWith("DELETE FROM company_invites")) {return { rows: [], rowCount: 1 };}
    return empty;
  });
  const res = await handle(del(`/api/v1/companies/me/invites/${INVITE_ID}`), env(), deps(query));
  assert.equal(res.status, 204);
  const call = seen.find((c) => c.sql.startsWith("DELETE FROM company_invites"));
  assert.ok(call);
  assert.match(call.sql, /accepted_at IS NULL/);
  assert.match(call.sql, /company_id = \$2/);
  assert.deepEqual(call.params, [INVITE_ID, COMPANY]);

  resetLimits();
  const none = gate([], employer(), async (sql) => sql.includes("AS member_count") ? { rows: [seat("PRO", "ADMIN", 0, 0)], rowCount: 1 } : empty);
  const missing = await handle(del(`/api/v1/companies/me/invites/${INVITE_ID}`), env(), deps(none));
  assert.equal(missing.status, 404);
  assert.equal((await readJson<Err>(missing)).error.code, "NOT_FOUND");

  resetLimits();
  const memberQuery = gate([], employer(), async (sql) => sql.includes("AS member_count") ? { rows: [seat("PRO", "MEMBER", 1, 0)], rowCount: 1 } : empty);
  assert.equal((await handle(del(`/api/v1/companies/me/invites/${INVITE_ID}`), env(), deps(memberQuery))).status, 403);
  resetLimits();
  assert.equal((await handle(del("/api/v1/companies/me/invites/nope"), env(), deps(none))).status, 404);
});

test("invite preview and accept errors carry details.reason", async () => {
  const token = "reason-token";
  const base = {
    id: "inv",
    company_id: COMPANY,
    email: "ada@push.app",
    expires_at: "2026-11-01T00:00:00.000Z",
    accepted_at: null,
    deletion_requested_at: null,
    inviter_user_id: null,
    company_name: "푸시",
  };
  const run = async (kind: "preview" | "accept", row: Row | null, extra: { email?: string; member?: boolean; claim?: boolean } = {}) => {
    resetLimits();
    const query = gate([], employer({ email: extra.email ?? "ada@push.app" }), async (sql) => {
      if (sql.includes("token_hash")) {return row ? { rows: [row], rowCount: 1 } : empty;}
      if (sql.includes("FROM company_members") && sql.includes("user_id = $1")) {return extra.member ? { rows: [{ company_id: COMPANY }], rowCount: 1 } : empty;}
      if (sql.includes("INSERT INTO company_members")) {return extra.claim === false ? empty : { rows: [{ company_id: COMPANY }], rowCount: 1 };}
      return empty;
    });
    const res = kind === "preview"
      ? await handle(bare(`/api/v1/companies/invites/${token}`), env(), deps(query))
      : await handle(post(`/api/v1/companies/invites/${token}/accept`, {}, "11111111-1111-4111-8111-111111111f21"), env(), deps(query));
    const body = await readJson<{ error?: { details: Record<string, string> | null } }>(res);
    return { status: res.status, details: body.error?.details };
  };
  const expired = { ...base, expires_at: "2020-01-01T00:00:00.000Z" };
  assert.deepEqual(await run("preview", null), { status: 404, details: { reason: "INVALID" } });
  assert.deepEqual(await run("preview", { ...base, accepted_at: "2026-10-20T00:00:00Z" }), { status: 404, details: { reason: "ACCEPTED" } });
  assert.deepEqual(await run("preview", { ...base, deletion_requested_at: "2026-10-20T00:00:00Z" }), { status: 404, details: { reason: "COMPANY_DELETING" } });
  assert.deepEqual(await run("preview", expired), { status: 404, details: { reason: "EXPIRED", companyName: "푸시", inviterName: "", expiresAt: "2020-01-01T00:00:00Z" } });
  assert.deepEqual(await run("accept", null), { status: 404, details: { reason: "INVALID" } });
  assert.deepEqual(await run("accept", { ...base, accepted_at: "2026-10-20T00:00:00Z" }), { status: 409, details: { reason: "ACCEPTED" } });
  assert.deepEqual(await run("accept", { ...base, deletion_requested_at: "2026-10-20T00:00:00Z" }), { status: 409, details: { reason: "COMPANY_DELETING" } });
  assert.deepEqual(await run("accept", expired), { status: 404, details: { reason: "EXPIRED", companyName: "푸시", inviterName: "", expiresAt: "2020-01-01T00:00:00Z" } });
  assert.deepEqual(await run("accept", base, { email: "other@push.app" }), { status: 403, details: { reason: "EMAIL_MISMATCH" } });
  assert.deepEqual(await run("accept", base, { member: true }), { status: 409, details: { reason: "ALREADY_MEMBER" } });
  assert.deepEqual(await run("accept", base, { claim: false }), { status: 409, details: { reason: "ACCEPTED" } });
});

// Verify and accept on a migrated Postgres (BILLING_PG_URL), signed in with the dev token.
const PG_URL = process.env.BILLING_PG_URL;
const PG_SKIP = PG_URL ? false : "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
const made: Array<string> = [];
const businesses: Array<string> = [];
before(async () => { if (PG_URL) {db = await botsPg(PG_URL);} });
after(async () => {
  await db?.pg.query("DELETE FROM companies WHERE b_no = ANY($1::text[]) OR id IN (SELECT company_id FROM company_members WHERE user_id = ANY($2::uuid[]))", [businesses, made]);
  await db?.pg.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [made]);
  await db?.close();
});

const boss = async (): Promise<{ id: string; email: string }> => {
  const { id } = await db!.person("FREE");
  const email = `${id.slice(0, 8)}@work.example`;
  made.push(id);
  await db!.pg.query("UPDATE users SET is_employer = true, email = $2 WHERE id = $1", [id, email]);
  return { id, email };
};

const business = (): string => {
  const bNo = String(Math.floor(Math.random() * 1e10)).padStart(10, "0");
  businesses.push(bNo);
  return bNo;
};

/** Holds each caller until all of them arrived, so two requests are past the same check at the same moment. */
const meet = (n: number): (() => Promise<void>) => {
  let waiting = n;
  let go: () => void;
  const all = new Promise<void>((resolve) => { go = resolve; });
  return () => {
    waiting -= 1;
    if (waiting <= 0) {go();}
    return all;
  };
};

const nts = (arrived: () => Promise<void> = async () => {}): typeof fetch => async (input) => {
  if (String(input).includes("/validate")) {
    await arrived();
    return Response.json({ data: [{ valid: "01" }] });
  }
  return Response.json({ data: [{ b_stt_cd: "01" }] });
};

const as = (userId: string, request: Request, extra: Partial<Deps> = {}): Promise<Response> => {
  resetLimits();
  return handle(request, env({ DEV_USER_ID: userId }), { query: db!.pg.query, transaction: db!.pg.transaction, now: () => new Date(), fetch: nts(), ...extra });
};

const verifyAs = (userId: string, bNo: string, extra: Partial<Deps> = {}, body: Row = {}): Promise<Response> =>
  as(userId, post("/api/v1/companies/verify", { ...VERIFY, bNo, ...body }, crypto.randomUUID()), extra);

const answer = async (res: Response): Promise<string> =>
  (res.status < 300 ? String(res.status) : `${res.status} ${(await readJson<Err>(res)).error.code}`);

const companiesOf = async (userId: string): Promise<Array<Row>> => (await db!.pg.query(
  "SELECT c.id, c.b_no, c.legal_name, m.role FROM company_members m JOIN companies c ON c.id = m.company_id WHERE m.user_id = $1", [userId])).rows;

const companiesWith = async (numbers: Array<string>): Promise<number> => Number((await db!.pg.query(
  "SELECT count(*)::int AS n FROM companies WHERE b_no = ANY($1::text[])", [numbers])).rows[0]?.n);

test("two verifications by one account at the same moment leave one company and one membership", { skip: PG_SKIP }, async () => {
  const { id } = await boss();
  const numbers = [business(), business()];
  const both = meet(2);
  const results = await Promise.all(numbers.map((bNo) => verifyAs(id, bNo, { fetch: nts(both) })));
  assert.deepEqual((await Promise.all(results.map(answer))).sort(), ["201", "409 CONFLICT"]);
  assert.equal((await companiesOf(id)).length, 1);
  assert.equal(await companiesWith(numbers), 1, "the company of the refused request is removed");
});

/** The database, except that the statement starting like this fails. */
const failingAt = (statement: string): Deps["query"] => async (sql, params) => {
  if (sql.startsWith(statement)) {throw new Error("db down");}
  return db!.pg.query(sql, params);
};

const shellFor = async (userId: string): Promise<string> => {
  const companyId = crypto.randomUUID();
  await db!.pg.query("INSERT INTO companies (id, name) VALUES ($1, 'shell')", [companyId]);
  await db!.pg.query("INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, 'ADMIN')", [companyId, userId]);
  return companyId;
};

test("two verifications of one unverified company at the same moment fill it once", { skip: PG_SKIP }, async () => {
  const { id } = await boss();
  const companyId = await shellFor(id);
  const bNo = business();
  const both = meet(2);
  const results = await Promise.all([1, 2].map(() => verifyAs(id, bNo, { fetch: nts(both) }, { legalName: "푸시 주식회사" })));
  assert.deepEqual((await Promise.all(results.map(answer))).sort(), ["201", "409 CONFLICT"]);
  assert.deepEqual(await companiesOf(id), [{ id: companyId, b_no: bNo, legal_name: "푸시 주식회사", role: "ADMIN" }]);
});

test("an unverified company is left as it was when the number is taken or the save fails", { skip: PG_SKIP }, async () => {
  const taken = business();
  assert.equal(await answer(await verifyAs((await boss()).id, taken)), "201");
  const { id } = await boss();
  const companyId = await shellFor(id);
  assert.equal(await answer(await verifyAs(id, taken)), "409 COMPANY_EXISTS");
  assert.equal(await answer(await verifyAs(id, business(), { query: failingAt("UPDATE companies SET b_no") })), "500 INTERNAL");
  assert.deepEqual(await companiesOf(id), [{ id: companyId, b_no: null, legal_name: null, role: "ADMIN" }]);
});

test("a failed save of the company or of its first member leaves no company", { skip: PG_SKIP }, async () => {
  for (const statement of ["INSERT INTO companies", "INSERT INTO company_members"]) {
    const { id } = await boss();
    const bNo = business();
    assert.equal(await answer(await verifyAs(id, bNo, { query: failingAt(statement) })), "500 INTERNAL", statement);
    assert.deepEqual(await companiesOf(id), [], statement);
    assert.equal(await companiesWith([bNo]), 0, statement);
  }
});

test("two invites accepted at the same moment leave one membership", { skip: PG_SKIP }, async () => {
  const joiner = await boss();
  const tokens: Array<string> = [];
  for (let i = 0; i < 2; i += 1) {
    const admin = await boss();
    const companyId = await shellFor(admin.id);
    const token = crypto.randomUUID();
    tokens.push(token);
    await db!.pg.query("INSERT INTO company_invites (id, company_id, email, token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 day')",
      [crypto.randomUUID(), companyId, joiner.email, await sha256Hex(token)]);
  }
  const both = meet(2);
  const together: Deps["query"] = async (sql, params) => {
    const result = await db!.pg.query(sql, params);
    if (sql.startsWith("SELECT company_id FROM company_members WHERE user_id")) {await both();}
    return result;
  };
  const results = await Promise.all(tokens.map((token) =>
    as(joiner.id, post(`/api/v1/companies/invites/${token}/accept`, {}, crypto.randomUUID()), { query: together })));
  assert.deepEqual((await Promise.all(results.map(answer))).sort(), ["204", "409 CONFLICT"]);
  assert.equal((await companiesOf(joiner.id)).length, 1);
  const open = (await db!.pg.query("SELECT count(*)::int AS n FROM company_invites WHERE email = $1 AND accepted_at IS NULL", [joiner.email])).rows[0];
  assert.equal(open?.n, 1, "the refused invite stays open");
});

test("company input that is refused changes nothing", { skip: PG_SKIP }, async () => {
  const { id } = await boss();
  assert.equal(await answer(await verifyAs(id, business())), "201");
  const profile = async () => (await db!.pg.query("SELECT website, logo_key, name FROM companies c JOIN company_members m ON m.company_id = c.id WHERE m.user_id = $1", [id])).rows[0];
  const before = await profile();
  const cases: Array<[string, () => Promise<Response>]> = [
    ["a website that is no URL", () => as(id, patch("/api/v1/companies/me", { website: "http://[" }))],
    ["a website with a password", () => as(id, patch("/api/v1/companies/me", { website: "https://user:pw@example.com" }))],
    ["a logo key with ..", () => as(id, patch("/api/v1/companies/me", { logoKey: "a/../b" }))],
    ["an empty field", () => verifyAs(id, business(), {}, { pNm: " " })],
    ["a mail that is none", () => as(id, post("/api/v1/companies/me/invites", { email: "nobody" }, crypto.randomUUID()))],
    ["a member id that is no UUID", () => as(id, del("/api/v1/companies/me/members/1234"))],
  ];
  for (const [name, call] of cases) {
    assert.equal(await answer(await call()), "400 VALIDATION_ERROR", name);
  }
  assert.deepEqual(await profile(), before);
});

test("a tax office that cannot be reached is a 502 and no company", { skip: PG_SKIP }, async () => {
  const { id } = await boss();
  const res = await verifyAs(id, business(), { fetch: async () => { throw new Error("offline"); } });
  assert.equal(await answer(res), "502 PROVIDER_ERROR");
  assert.deepEqual(await companiesOf(id), []);
});
