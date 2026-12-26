import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";

import { bytesToBase64, encryptAes, masterKey } from "../src/crypto.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import type { QueryResult } from "../src/db.ts";
import type { Json, JsonObject } from "../src/json.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { checksOf } from "../src/routes/code-actions.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const SESSION = "0f3c2a1b-1111-4222-8333-444455556666";
const SECRET = "[REDACTED-SECRET-5d3f1d20]";
const NOW = "2026-12-16T00:00:00.000Z";
const APP_TOKEN = "[REDACTED-SECRET-fdefdbb7]";
const USER_TOKEN = "ghu_UserTokenABCDEFGHIJKLMNOPQRSTUVWXYZ0123";
const REFRESH_TOKEN = "ghr_RefreshABCDEFGHIJKLMNOPQRSTUVWXYZ012345";
const SECRETS = [APP_TOKEN, USER_TOKEN, REFRESH_TOKEN];
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

const ENV: CoreEnv = {
  APP_ENV: "production",
  INTERNAL_API_SECRET: SECRET,
  GITHUB_APP_ID: "123",
  GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
};
const USER_ENV: CoreEnv = { ...ENV, GITHUB_APP_CLIENT_ID: "Iv1.client", GITHUB_APP_CLIENT_SECRET: "client-secret", TOKEN_ENCRYPTION_KEY: "enc-key" };

type Row = QueryResult["rows"][number];

interface Envelope {
  data?: JsonObject;
  error?: { code: string; message: string; details?: JsonObject };
}
type Fetched = { url: string; method: string; body: string; auth: string };

interface World {
  /** null: no such session for this user. */
  session?: Row | null;
  installation?: boolean;
  userToken?: Row;
  /** access_tokens status: 422 when the app lacks a permission. */
  mint?: number;
  pull?: Row;
  runs?: Array<Row>;
  statuses?: Array<Row>;
  checksStatus?: number;
  merge?: Response;
  issue?: Response;
  comment?: Response;
  /** What the issue or comment list holds. */
  listed?: Array<Json>;
  listStatus?: number;
}

const userTokenRow = async (): Promise<Row> => {
  const key = await masterKey("enc-key");
  const access = await encryptAes(key, USER_TOKEN, USER, "github_user");
  const refresh = await encryptAes(key, REFRESH_TOKEN, USER, "github_user");
  return {
    github_login: "ada-gh", access_ciphertext: bytesToBase64(access.ciphertext), access_nonce: bytesToBase64(access.nonce),
    access_expires_at: "2026-12-16T08:00:00Z", refresh_ciphertext: bytesToBase64(refresh.ciphertext), refresh_nonce: bytesToBase64(refresh.nonce),
    refresh_expires_at: "2027-06-01T00:00:00Z",
  };
};

const rows = (list: Array<Row>): QueryResult => ({ rows: list, rowCount: list.length });

const SESSION_ROW = { repo_full_name: "ada/app", pr_url: "https://github.com/ada/app/pull/7" };
const OPEN_PULL = { number: 7, state: "open", merged: false, draft: false, mergeable_state: "clean", head: { sha: "head1" }, html_url: "https://github.com/ada/app/pull/7" };

const answer = (world: World) => async (sql: string, params: Array<unknown> = []): Promise<QueryResult> => {
  if (sql.includes("rate_limits")) {return rows([{ hits: 1 }]);}
  if (sql.includes("FROM users") && sql.includes("display_name")) {
    return rows([{ id: USER, display_name: "Ada", locale: "ko", plan: "ULTRA", subscription_status: "ACTIVE", created_at: NOW, is_employer: false }]);
  }
  if (sql.startsWith("SELECT repo_full_name, pr_url FROM code.code_sessions")) {
    assert.deepEqual(params, [SESSION, USER]);
    const session = world.session === undefined ? SESSION_ROW : world.session;
    return rows(session ? [session] : []);
  }
  if (sql.startsWith("SELECT installation_id")) {return rows(world.installation === false ? [] : [{ installation_id: "42" }]);}
  if (sql.startsWith("SELECT github_login")) {return rows(world.userToken ? [world.userToken] : []);}
  return rows([]);
};

const fetcher = (world: World, fetched: Array<Fetched>) => async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = String(input);
  const method = init?.method ?? "GET";
  const headers = new Headers(init?.headers);
  fetched.push({ url, method, body: typeof init?.body === "string" ? init.body : "", auth: headers.get("authorization") ?? "" });
  if (url.endsWith("/access_tokens")) {
    return world.mint ? Response.json({ message: "permissions" }, { status: world.mint }) : Response.json({ token: APP_TOKEN });
  }
  if (url === "https://api.github.com/repos/ada/app/pulls/7") {return Response.json(world.pull ?? OPEN_PULL);}
  if (url.includes("/check-runs")) {
    return world.checksStatus ? Response.json({ message: "Resource not accessible by integration" }, { status: world.checksStatus }) : Response.json({ check_runs: world.runs ?? [] });
  }
  if (url.endsWith("/status")) {return Response.json({ statuses: world.statuses ?? [] });}
  if (url.endsWith("/pulls/7/merge")) {return world.merge ?? Response.json({ sha: "merged1", merged: true });}
  if (url.endsWith("/issues") && method === "POST") {return world.issue ?? Response.json({ number: 13, html_url: "https://github.com/ada/app/issues/13" }, { status: 201 });}
  if (url.endsWith("/comments") && method === "POST") {
    return world.comment ?? Response.json({ id: 456, html_url: "https://github.com/ada/app/pull/7#issuecomment-456" }, { status: 201 });
  }
  if (method === "GET" && /\/issues(\/\d+\/comments)?\?/.test(url)) {
    return world.listStatus ? Response.json({ message: "down" }, { status: world.listStatus }) : Response.json(world.listed ?? []);
  }
  return new Response("not found", { status: 404 });
};

/** Every call checks that no token reached the answer or any console output. */
const call = async (op: string, body: unknown, world: World = {}, env: CoreEnv = ENV, headers: Record<string, string> = { "x-push-internal-secret": SECRET, "x-push-act-as": USER }) => {
  resetLimits();
  const fetched: Array<Fetched> = [];
  const logged: Array<string> = [];
  const originals = { error: console.error, log: console.log, warn: console.warn, info: console.info };
  const capture = (...args: Array<unknown>) => { logged.push(args.map(String).join(" ") + JSON.stringify(args)); };
  console.error = capture;
  console.log = capture;
  console.warn = capture;
  console.info = capture;
  try {
    const deps: Deps = { query: answer(world), now: () => new Date(NOW), fetch: fetcher(world, fetched) };
    const res = await handle(new Request(`https://core.internal/api/v1/internal/code-actions/${SESSION}/${op}`, {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
    }), env, deps);
    const text = await res.text();
    const leaked = SECRETS.filter((secret) => text.includes(secret) || logged.some((line) => line.includes(secret)));
    assert.deepEqual(leaked, [], "a token reached the answer or a log");
    const json: Envelope = JSON.parse(text);
    return { res, json, fetched };
  } finally {
    Object.assign(console, originals);
  }
};

const scopes = (fetched: Array<Fetched>): Array<Json | undefined> => fetched.flatMap((item) => {
  if (!item.url.endsWith("/access_tokens")) {return [];}
  const body: JsonObject = JSON.parse(item.body);
  return [body.permissions];
});

test("code action routes refuse a user's bearer token", async () => {
  const { res, fetched } = await call("issue", { title: "t" }, {}, ENV, { authorization: "Bearer t" });
  assert.equal(res.status, 401);
  assert.equal(fetched.length, 0);
});

test("pull-state reads the session pull request with a read-only token: mergeable and checks", async () => {
  const { res, json, fetched } = await call("pull-state", { number: 7 }, {
    runs: [{ status: "completed", conclusion: "success" }, { status: "in_progress", conclusion: null }],
    statuses: [{ state: "success" }],
  });
  assert.equal(res.status, 200);
  assert.deepEqual(json.data, {
    number: 7, url: "https://github.com/ada/app/pull/7", state: "open", mergeable: "clean",
    checks: { state: "pending", passed: 2, failed: 0, pending: 1 },
  });
  assert.deepEqual(scopes(fetched), [{ pull_requests: "read", checks: "read", statuses: "read", metadata: "read" }]);
  assert.ok(fetched.every((item) => item.method === "GET" || item.url.endsWith("/access_tokens")), "a read writes nothing");
});

test("pull-state and merge refuse a pull request the session did not open", async () => {
  for (const op of ["pull-state", "merge"]) {
    const { res, json, fetched } = await call(op, { number: 8 });
    assert.equal(res.status, 409);
    assert.equal(json.error?.code, "PR_NOT_FROM_SESSION");
    assert.equal(fetched.length, 0);
  }
  const none = await call("merge", { number: 7 }, { session: { repo_full_name: "ada/app", pr_url: null } });
  assert.equal(none.json.error?.code, "PR_NOT_FROM_SESSION");
});

test("merge squash-merges the head it checked, reading with one scoped token and writing with another", async () => {
  const { res, json, fetched } = await call("merge", { number: 7, title: "Rename the flag (#7)", body: "Squashed." });
  assert.equal(res.status, 200);
  assert.deepEqual(json.data, { url: "https://github.com/ada/app/pull/7", number: 7, sha: "merged1", as: "app" });
  assert.deepEqual(scopes(fetched), [
    { pull_requests: "read", checks: "read", statuses: "read", metadata: "read" },
    { contents: "write", pull_requests: "write", metadata: "read" },
  ]);
  const put = fetched.find((item) => item.method === "PUT");
  assert.deepEqual(JSON.parse(put?.body ?? "{}"), { merge_method: "squash", sha: "head1", commit_title: "Rename the flag (#7)", commit_message: "Squashed." });
  assert.equal(put?.auth, `Bearer ${APP_TOKEN}`);
});

test("merge acts as the user when they authorized the app, minting no installation token", async () => {
  const { res, json, fetched } = await call("merge", { number: 7, title: null, body: null }, { userToken: await userTokenRow() }, USER_ENV);
  assert.equal(res.status, 200);
  assert.equal(json.data?.as, "user");
  assert.deepEqual(scopes(fetched), []);
  const put = fetched.find((item) => item.method === "PUT");
  assert.equal(put?.auth, `Bearer ${USER_TOKEN}`);
  assert.deepEqual(JSON.parse(put?.body ?? "{}"), { merge_method: "squash", sha: "head1" });
});

test("merge refuses what is not mergeable before writing anything", async () => {
  const cases: Array<[Partial<typeof OPEN_PULL>, World, string]> = [
    [{ mergeable_state: "dirty" }, {}, "PR_NOT_MERGEABLE"],
    [{ mergeable_state: "behind" }, {}, "PR_NOT_MERGEABLE"],
    [{ draft: true }, {}, "PR_NOT_MERGEABLE"],
    [{ mergeable_state: "unknown" }, {}, "PR_NOT_MERGEABLE"],
    [{ state: "closed", merged: true }, {}, "PR_NOT_MERGEABLE"],
    [{ mergeable_state: "blocked" }, { runs: [{ status: "completed", conclusion: "failure" }] }, "CHECKS_FAILING"],
    [{ mergeable_state: "blocked" }, { statuses: [{ state: "pending" }] }, "CHECKS_FAILING"],
    [{ mergeable_state: "blocked" }, {}, "BRANCH_PROTECTED"],
  ];
  for (const [pull, world, code] of cases) {
    const { res, json, fetched } = await call("merge", { number: 7 }, { ...world, pull: { ...OPEN_PULL, ...pull } });
    assert.equal(res.status, 409, code);
    assert.equal(json.error?.code, code);
    assert.ok(!fetched.some((item) => item.method === "PUT"), "no merge was tried");
  }
});

test("merge maps GitHub's refusals: 405 protection or checks, 409 head moved, other errors 502 scrubbed", async () => {
  const protectedMerge = await call("merge", { number: 7 }, { merge: Response.json({ message: "At least 1 approving review is required" }, { status: 405 }) });
  assert.equal(protectedMerge.json.error?.code, "BRANCH_PROTECTED");
  const checks = await call("merge", { number: 7 }, { merge: Response.json({ message: "Required status check \"ci\" is failing." }, { status: 405 }) });
  assert.equal(checks.json.error?.code, "CHECKS_FAILING");
  const moved = await call("merge", { number: 7 }, { merge: Response.json({ message: "Head branch was modified" }, { status: 409 }) });
  assert.equal(moved.json.error?.code, "PR_NOT_MERGEABLE");
  const broken = await call("merge", { number: 7 }, { merge: Response.json({ message: `Server Error near ${APP_TOKEN}` }, { status: 500 }) });
  assert.equal(broken.res.status, 502);
  assert.equal(broken.json.error?.code, "GITHUB_CALL_FAILED");
  assert.match(broken.json.error?.message ?? "", /^GitHub 500: Server Error near \[redacted\]$/);
});

test("issue opens an issue with an issues-only token", async () => {
  const { res, json, fetched } = await call("issue", { title: "Flaky test", body: "Seen twice." });
  assert.equal(res.status, 201);
  assert.deepEqual(json.data, { url: "https://github.com/ada/app/issues/13", number: 13, as: "app" });
  assert.deepEqual(scopes(fetched), [{ issues: "write", metadata: "read" }]);
  assert.deepEqual(JSON.parse(fetched.find((item) => item.url.endsWith("/issues"))?.body ?? "{}"), { title: "Flaky test", body: "Seen twice." });
});

test("an app without the permission an action needs gets GITHUB_PERMISSION_REQUIRED, never a wider token", async () => {
  const issue = await call("issue", { title: "Flaky test" }, { mint: 422 });
  assert.equal(issue.res.status, 403);
  assert.equal(issue.json.error?.code, "GITHUB_PERMISSION_REQUIRED");
  assert.deepEqual(issue.json.error?.details, { permissions: { issues: "write", metadata: "read" } });
  assert.deepEqual(scopes(issue.fetched), [{ issues: "write", metadata: "read" }]);
  const comment = await call("comment", { kind: "issue", number: 3, body: "Hi" }, {
    comment: Response.json({ message: "Resource not accessible by integration" }, { status: 403 }),
  });
  assert.equal(comment.res.status, 403);
  assert.equal(comment.json.error?.code, "GITHUB_PERMISSION_REQUIRED");
  const checks = await call("pull-state", { number: 7 }, { checksStatus: 403 });
  assert.equal(checks.json.error?.code, "GITHUB_PERMISSION_REQUIRED");
});

test("comment posts on a pull request with pull_requests write, on an issue with issues write", async () => {
  const pr = await call("comment", { kind: "pull_request", number: 7, body: "LGTM" });
  assert.equal(pr.res.status, 201);
  assert.deepEqual(pr.json.data, { url: "https://github.com/ada/app/pull/7#issuecomment-456", number: 7, commentId: 456, as: "app" });
  assert.deepEqual(scopes(pr.fetched), [{ pull_requests: "write", metadata: "read" }]);
  assert.ok(pr.fetched.some((item) => item.url === "https://api.github.com/repos/ada/app/issues/7/comments"));
  const issue = await call("comment", { kind: "issue", number: 3, body: "Fixed in #7" });
  assert.equal(issue.json.data?.number, 3);
  assert.deepEqual(scopes(issue.fetched), [{ issues: "write", metadata: "read" }]);
  const bad = await call("comment", { kind: "repo", number: 3, body: "x" });
  assert.equal(bad.res.status, 400);
});

test("another user's session, a session without a repository, or no installation is refused before GitHub", async () => {
  const other = await call("issue", { title: "t" }, { session: null });
  assert.equal(other.res.status, 404);
  assert.equal(other.fetched.length, 0);
  const bare = await call("issue", { title: "t" }, { session: { repo_full_name: null, pr_url: null } });
  assert.equal(bare.json.error?.code, "REPO_REQUIRED");
  const disconnected = await call("issue", { title: "t" }, { installation: false });
  assert.equal(disconnected.res.status, 409);
  assert.equal(disconnected.json.error?.code, "GITHUB_NOT_CONNECTED");
  assert.equal(disconnected.fetched.length, 0);
});

test("checksOf counts check runs and commit statuses", () => {
  assert.deepEqual(checksOf([], []), { state: "none", passed: 0, failed: 0, pending: 0 });
  assert.deepEqual(checksOf([{ status: "completed", conclusion: "skipped" }], [{ state: "error" }]), { state: "failure", passed: 1, failed: 1, pending: 0 });
});

const posts = (fetched: Array<Fetched>) => fetched.filter((item) => item.method === "POST" && /\/(issues|comments)$/.test(item.url)).length;
const FIRST_TRY = "2026-12-15T23:00:00.000Z";
const mine = (over: JsonObject = {}): JsonObject => ({
  number: 9, id: 77, html_url: "https://github.com/ada/app/issues/9", title: "Flaky", body: "Twice.",
  created_at: "2026-12-15T22:59:30Z", performed_via_github_app: { id: 123 }, ...over,
});

test("a repeated issue or comment takes what an earlier try posted and posts nothing", async () => {
  const issue = await call("issue", { title: "Flaky", body: "Twice.", since: FIRST_TRY }, { listed: [mine()] });
  assert.deepEqual([issue.res.status, issue.json.data?.number, posts(issue.fetched)], [201, 9, 0]);
  assert.ok(issue.fetched.some((item) => item.url.includes("/issues?state=all&sort=created&direction=desc&since=2026-12-15T22:59:00.000Z")));
  const said = await call("comment", { kind: "issue", number: 3, body: "Twice.", since: FIRST_TRY }, { listed: [mine()] });
  assert.deepEqual([said.res.status, said.json.data?.commentId, posts(said.fetched)], [201, 77, 0]);
});

test("another app's post, another text or an older one is not the earlier try: the post goes out", async () => {
  const others = [
    mine({ performed_via_github_app: { id: 999 } }), mine({ performed_via_github_app: null }), mine({ title: "Flaky " }),
    mine({ body: "Once." }), mine({ created_at: "2026-12-15T22:58:00Z" }), mine({ pull_request: {} }),
  ];
  const answer = await call("issue", { title: "Flaky", body: "Twice.", since: FIRST_TRY }, { listed: others });
  assert.deepEqual([answer.res.status, answer.json.data?.number, posts(answer.fetched)], [201, 13, 1]);
});

test("a failed look for an earlier post answers as a GitHub failure and posts nothing", async () => {
  for (const [op, body] of [["issue", { title: "Flaky", body: "Twice." }], ["comment", { kind: "issue", number: 3, body: "Twice." }]] as const) {
    const answer = await call(op, { ...body, since: FIRST_TRY }, { listStatus: 500 });
    assert.deepEqual([answer.res.status, answer.json.error?.code, posts(answer.fetched)], [502, "GITHUB_CALL_FAILED", 0]);
  }
});
