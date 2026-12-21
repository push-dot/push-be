import assert from "node:assert/strict";
import { test } from "node:test";

import { handle } from "../src/handler.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const OFFER = "31313131-3131-4131-8131-313131313131";
const APPROVAL = "51515151-5151-4151-8151-515151515151";
const KEY = "61616161-6161-4161-8161-616161616161";
const OTHER_KEY = "62626262-6262-4262-8262-626262626262";
const NOW = "2026-10-21T00:00:00.000Z";
const SECRET = "internal-secret";

const env = (): CoreEnv => ({ APP_ENV: "production", INTERNAL_API_SECRET: SECRET });
const deps = (query: Deps["query"]): Deps => ({ query, now: () => new Date(NOW) });
type Row = Awaited<ReturnType<Deps["query"]>>["rows"][number];
type Result = { rows: Array<Row>; rowCount: number };

const empty: Result = { rows: [], rowCount: 0 };

const jsonOf = async <T>(res: Response): Promise<T> => {
  const value: T = await res.json();
  return value;
};

const code = async (res: Response) => (await jsonOf<{ error?: { code?: string } }>(res)).error?.code;

const userRow = () => ({
  id: USER, display_name: "Ada", locale: "ko", plan: "PRO", subscription_status: "NONE",
  stripe_customer_id: null, period_ends_at: null, created_at: NOW, is_employer: false,
  email: "ada@push.app", provider: "email", company_id: null, company_role: null,
});

const profileRow = () => ({
  user_id: USER, display_name: "Ada", avatar_key: null, headline: "", job_category: null, tenure_years: null,
  career_status: null, career_status_visibility: "everyone", profile_public: true, hide_from_current_company: false,
  email_domain: "", verified_company_name: null, same_company_as_viewer: false, following: false,
  follower_count: 0, following_count: 0, post_count: 0, contact_visibility: "accepted", contact: null,
  offer_accepted: false, offered: false, open_to_offers: false, intro: "", careers: [], skills: [],
  resume_source_id: null, updated_at: NOW,
});

const isGenericConsume = (sql: string) =>
  sql.includes("UPDATE approvals SET consumed_at = COALESCE") && sql.includes("consumed_key = $3::uuid");

const profileQuery = (seen: Array<string>, onConsume: (params: Array<unknown>) => Result) =>
  async (sql: string, params: Array<unknown> = []): Promise<Result> => {
    seen.push(sql);
    if (isGenericConsume(sql)) {return onConsume(params);}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("FROM users") && sql.includes("display_name")) {return { rows: [userRow()], rowCount: 1 };}
    if (sql.includes("FROM profiles p")) {return { rows: [profileRow()], rowCount: 1 };}
    if (sql.includes("count(*)")) {return { rows: [{ total: 0 }], rowCount: 1 };}
    return empty;
  };

const patchProfile = (query: Deps["query"], headers: Record<string, string> = {}) => {
  resetLimits();
  return handle(new Request("https://core.example/api/v1/me/profile", {
    method: "PATCH",
    headers: {
      "content-type": "application/json", "idempotency-key": KEY,
      "x-push-internal-secret": SECRET, "x-push-act-as": USER, ...headers,
    },
    body: JSON.stringify({ displayName: "Ada Lovelace" }),
  }), env(), deps(query));
};

test("an AI write with a random approval id is refused before the handler", async () => {
  const seen: Array<string> = [];
  const res = await patchProfile(profileQuery(seen, () => empty), { "x-push-approval": APPROVAL });
  assert.equal(res.status, 403);
  assert.equal(await code(res), "APPROVAL_REQUIRED");
  assert.equal(seen.some((sql) => sql.includes("INSERT INTO profiles")), false, "the profile handler ran no query");
  assert.equal(seen.some((sql) => sql.includes("FROM users")), false, "the act-as user was never loaded");
});

test("an AI write with a real approved card passes it to the handler and consumes it", async () => {
  const seen: Array<string> = [];
  const consumed: Array<Array<unknown>> = [];
  const res = await patchProfile(profileQuery(seen, (params) => {
    consumed.push(params);
    return { rows: [{ id: APPROVAL }], rowCount: 1 };
  }), { "x-push-approval": APPROVAL });
  assert.equal(res.status, 200);
  assert.deepEqual(consumed, [[APPROVAL, USER, KEY]]);
  assert.equal(seen.some((sql) => sql.includes("INSERT INTO profiles")), true, "the profile handler ran");
});

test("a consumed card only retries with the same idempotency key", async () => {
  const seen: Array<string> = [];
  let consumedKey: string | null = null;
  const query = profileQuery(seen, (params) => {
    const key = typeof params[2] === "string" ? params[2] : null;
    if (consumedKey !== null && consumedKey !== key) {return empty;}
    consumedKey = key;
    return { rows: [{ id: APPROVAL }], rowCount: 1 };
  });

  assert.equal((await patchProfile(query, { "x-push-approval": APPROVAL })).status, 200);

  const replay = await patchProfile(query, {
    "x-push-approval": APPROVAL, "idempotency-key": OTHER_KEY,
  });
  assert.equal(replay.status, 403);
  assert.equal(await code(replay), "APPROVAL_REQUIRED");

  assert.equal((await patchProfile(query, { "x-push-approval": APPROVAL })).status, 200);
});

test("an AI write with no approval header runs no consume query", async () => {
  const seen: Array<string> = [];
  const res = await patchProfile(profileQuery(seen, () => empty));
  assert.equal(res.status, 200);
  assert.equal(seen.some((sql) => sql.includes("UPDATE approvals")), false);
});

test("a tool-bound approval route still consumes the tool-bound card, not the generic one", async () => {
  const consumes: Array<{ sql: string; params: Array<unknown> }> = [];
  const query = async (sql: string, params: Array<unknown> = []): Promise<Result> => {
    if (sql.includes("UPDATE approvals SET consumed_at = COALESCE")) {
      consumes.push({ sql, params });
      return { rows: [{ id: APPROVAL, fresh: true }], rowCount: 1 };
    }
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("FROM users") && sql.includes("display_name")) {return { rows: [userRow()], rowCount: 1 };}
    if (sql.includes("count(*)")) {return { rows: [{ total: 0 }], rowCount: 1 };}
    return empty;
  };
  resetLimits();
  const res = await handle(new Request(`https://core.example/api/v1/me/offers/${OFFER}/accept`, {
    method: "POST",
    headers: {
      "content-type": "application/json", "idempotency-key": KEY,
      "x-push-internal-secret": SECRET, "x-push-act-as": USER, "x-push-approval": APPROVAL,
    },
    body: "{}",
  }), env(), deps(query));

  assert.notEqual(await code(res), "APPROVAL_REQUIRED");
  assert.equal(consumes.length, 1);
  assert.match(consumes[0].sql, /tool_name = \$3/);
  assert.match(consumes[0].sql, /tool_args/);
  assert.equal(consumes[0].sql.includes("consumed_key = $3::uuid"), false, "not the generic consume");
  assert.deepEqual(consumes[0].params, [APPROVAL, USER, "accept_offer", JSON.stringify({ offer_id: OFFER }), KEY]);
});