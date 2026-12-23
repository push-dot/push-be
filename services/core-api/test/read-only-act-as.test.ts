import assert from "node:assert/strict";
import { test } from "node:test";

import { ACT_AS_ROUTES, AI_WRITE_ROUTES } from "../src/internal-auth.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const NOW = "2026-10-21T00:00:00.000Z";
const SECRET = "internal-secret";
const MODE_QUERY = "SELECT to_jsonb(s) ->> 'ai_access_mode' AS mode FROM user_settings s WHERE s.user_id = $1";

const env = (): CoreEnv => ({ APP_ENV: "production", INTERNAL_API_SECRET: SECRET });
const deps = (query: Deps["query"]): Deps => ({ query, now: () => new Date(NOW) });
type Row = Awaited<ReturnType<Deps["query"]>>["rows"][number];

const emptyRows: Array<Row> = [];
const empty = { rows: emptyRows, rowCount: 0 };

const userRow = () => ({
  id: USER, display_name: "Ada", locale: "ko", plan: "PRO", subscription_status: "NONE",
  stripe_customer_id: null, period_ends_at: null, created_at: NOW, is_employer: false,
  email: "ada@push.app", provider: "email", company_id: null, company_role: null,
});

const jsonOf = async <T>(res: Response): Promise<T> => {
  const value: T = await res.clone().json().catch(() => null);
  return value;
};

const codeOf = async (res: Response): Promise<string | undefined> => {
  const body = await jsonOf<{ error?: { code?: string } } | null>(res);
  return body?.error?.code;
};

const isModeQuery = (sql: string) => sql === MODE_QUERY;

const queryFor = (memberOf: string | null) => async (sql: string, params: Array<unknown> = []) => {
  if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
  if (sql.includes("SELECT 1") && sql.includes("company_members")) {
    return memberOf !== null && params[0] === USER && params[1] === memberOf ? { rows: [{ ok: 1 }], rowCount: 1 } : empty;
  }
  if (sql.includes("FROM users") && sql.includes("display_name")) {return { rows: [userRow()], rowCount: 1 };}
  if (sql.includes("count(*)")) {return { rows: [{ total: 0 }], rowCount: 1 };}
  return empty;
};

const readOnlyQuery = (seen: Array<string>) => async (sql: string, params: Array<unknown> = []) => {
  seen.push(sql);
  if (isModeQuery(sql)) {return { rows: [{ mode: "READ_ONLY" }], rowCount: 1 };}
  return queryFor(null)(sql, params);
};

const UUID = "12345678-1234-5678-1234-567812345678";

// Turns an ACT_AS_ROUTES regex into concrete paths: [^/]+ becomes a uuid and each (a|b) option its own path.
const concretePaths = (pattern: RegExp): Array<string> => {
  const source = pattern.source.replace(/^\^/, "").replace(/\$$/, "").replaceAll(String.raw`\/`, "/");
  const expand = (text: string): Array<string> => {
    const group = /\(([^()]+)\)/.exec(text);
    if (!group) {return [text.replaceAll("[^/]+", UUID)];}
    return group[1].split("|").flatMap((option) =>
      expand(`${text.slice(0, group.index)}${option}${text.slice(group.index + group[0].length)}`));
  };
  return expand(source);
};

const writeCases = AI_WRITE_ROUTES.flatMap(([pattern, methods]) =>
  [...methods].flatMap((method) => concretePaths(pattern).map((path) => [method, path] as const)));

const actAsHeaders = { "content-type": "application/json", "x-push-internal-secret": SECRET, "x-push-act-as": USER };

test("a READ_ONLY account is refused every AI write before the handler or an approval card", async () => {
  for (const [method, path] of writeCases) {
    resetLimits();
    const seen: Array<string> = [];
    const res = await handle(new Request(`https://core.example${path}`, {
      method, headers: actAsHeaders, body: "{}",
    }), env(), deps(readOnlyQuery(seen)));
    assert.equal(res.status, 403, `${method} ${path}`);
    assert.equal(await codeOf(res), "READ_ONLY", `${method} ${path}`);
    assert.deepEqual(seen, [MODE_QUERY], `${method} ${path}: only the settings lookup ran`);
  }
});

test("an AUTO account passes the READ_ONLY gate on every AI write route", async () => {
  for (const [method, path] of writeCases) {
    resetLimits();
    const res = await handle(new Request(`https://core.example${path}`, {
      method, headers: actAsHeaders, body: "{}",
    }), env(), deps(async (sql, params: Array<unknown> = []) => {
      if (isModeQuery(sql)) {return { rows: [{ mode: "AUTO" }], rowCount: 1 };}
      return queryFor(null)(sql, params);
    }));
    assert.notEqual(await codeOf(res), "READ_ONLY", `${method} ${path}`);
  }
});

test("a READ_ONLY account can still use act-as reads", async () => {
  resetLimits();
  const seen: Array<string> = [];
  const res = await handle(new Request("https://core.example/api/v1/me/profile", {
    headers: { "x-push-internal-secret": SECRET, "x-push-act-as": USER },
  }), env(), deps(readOnlyQuery(seen)));
  assert.notEqual(await codeOf(res), "READ_ONLY");
  assert.equal(seen.some(isModeQuery), false, "reads never look up the AI access mode");
});

test("a READ_ONLY account can still use internal act-as infrastructure routes", async () => {
  resetLimits();
  const seen: Array<string> = [];
  const res = await handle(new Request("https://core.example/api/v1/internal/code-runs", {
    method: "POST", headers: actAsHeaders, body: "{}",
  }), env(), deps(readOnlyQuery(seen)));
  assert.notEqual(await codeOf(res), "READ_ONLY");
  assert.equal(seen.some(isModeQuery), false, "internal infrastructure never looks up the AI access mode");
});

// Non-internal act-as writes that are infrastructure, not the user's AI writing their data.
const AI_NON_WRITE_POSTS: ReadonlyArray<readonly [RegExp, ReadonlySet<string>]> = [
  [/^\/api\/v1\/integrations\/google\/sync$/, new Set(["POST"])],
  [/^\/api\/v1\/integrations\/google\/calendar\/watch$/, new Set(["POST"])],
  // The current text of a Drive file or Notion page the user picked: a read that also refreshes Push's own copy.
  [/^\/api\/v1\/integrations\/drive\/import$/, new Set(["POST"])],
  [/^\/api\/v1\/integrations\/notion\/import$/, new Set(["POST"])],
];

const covers = (routes: ReadonlyArray<readonly [RegExp, ReadonlySet<string>]>, pattern: RegExp, writes: Array<string>) =>
  routes.some(([candidate, methods]) => candidate.source === pattern.source && writes.every((method) => methods.has(method)));

test("every act-as write route is classified as an AI write or an explicit non-write", () => {
  const writeMethods = new Set(["POST", "PATCH", "PUT", "DELETE"]);
  for (const [pattern, methods] of ACT_AS_ROUTES) {
    const writes = [...methods].filter((method) => writeMethods.has(method));
    if (writes.length === 0 || pattern.source.startsWith(String.raw`^\/api\/v1\/internal\/`)) {continue;}
    assert.ok(
      covers(AI_WRITE_ROUTES, pattern, writes) || covers(AI_NON_WRITE_POSTS, pattern, writes),
      `classify ${pattern.source} ${writes.join("|")} as an AI write or an AI_NON_WRITE_POSTS entry`,
    );
  }
});

test("a READ_ONLY account's Bot still reads a file or page the user picked", async () => {
  for (const path of ["/api/v1/integrations/drive/import", "/api/v1/integrations/notion/import"]) {
    resetLimits();
    const seen: Array<string> = [];
    const res = await handle(new Request(`https://core.example${path}`, { method: "POST", headers: actAsHeaders, body: "{}" }), env(), deps(readOnlyQuery(seen)));
    assert.notEqual(await codeOf(res), "READ_ONLY", path);
    assert.equal(seen.some(isModeQuery), false, `${path} is a read`);
  }
});
