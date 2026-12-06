import assert from "node:assert/strict";
import { generateKeyPairSync, } from "node:crypto";
import { test } from "node:test";

import { hmacSha256Hex } from "../src/crypto.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv } from "../src/handler.ts";
import { USER, recorder } from "../test-support/recorder.ts";
import type { Row } from "../test-support/recorder.ts";

const NOW = new Date("2026-12-07T00:00:00Z");
const BP = "44444444-4444-4444-8444-444444444444";
const RUN = "55555555-5555-4555-8555-555555555555";
const APPROVAL = "66666666-6666-4666-8666-666666666666";
const SECRET = "webhook-secret";
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ENV: CoreEnv = {
  APP_ENV: "production",
  GITHUB_APP_ID: "123",
  GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  GITHUB_APP_WEBHOOK_SECRET: SECRET,
};
const AUTH = { authorization: "Bearer t", "idempotency-key": "00000000-0000-4000-8000-000000000099", "content-type": "application/json" };

const call = async (path: string, body: unknown, answer: Parameters<typeof recorder>[0], env: CoreEnv = ENV, method = "POST") => {
  const db = recorder(answer);
  const res = await handle(new Request("https://core.example" + path, {
    method,
    headers: method === "GET" ? { authorization: "Bearer t" } : AUTH,
    body: method === "GET" ? undefined : JSON.stringify(body),
  }), env, { query: db.query, now: () => NOW, fetch: fetchFor(answer) });
  return { res, calls: db.calls };
};

let repoResponse: () => Response = () => Response.json({});
let dispatchResponse: () => Response = () => Response.json({});
let artifactResponse: () => Response = () => Response.json({ artifacts: [] });

const fetchFor = (answer: Parameters<typeof recorder>[0]) => async (input: RequestInfo | URL): Promise<Response> => {
  const url = String(input);
  if (url.includes("/access_tokens")) {return Response.json({ token: "installation-token" });}
  if (url.includes("/artifacts")) {return artifactResponse();}
  if (url.includes("/dispatches")) {return dispatchResponse();}
  if (url.includes("/contents/")) {return Response.json({ content: {} });}
  if (url.includes("api.github.com/repos/")) {return repoResponse();}
  const rows = answer?.(url, []) ?? null;
  return Response.json(rows ?? {});
};

const repoRow = (): Row => ({
  id: BP, title: "Plan", content: { problem: "p", solution: "s", tasks: [{ title: "t", description: "d", acceptance: ["a"] }] },
  state: "DRAFT", access_path: "CREDIT", repo_id: null, repo_full_name: null, repo_visibility: null, repo_default_branch: null, repo_registered_at: null,
});

const graphAnswer = (sql: string, params: Array<unknown>): Array<Row> | null => {
  if (sql.startsWith("SELECT ") && sql.includes("FROM project_blueprints WHERE id = $1") && sql.includes("source = 'GRAPH'")) {return [repoRow()];}
  if (sql.startsWith("SELECT installation_id")) {return [{ installation_id: "42", account_login: "ada", created_at: "2026-01-01T00:00:00Z" }];}
  if (sql.startsWith("UPDATE project_blueprints SET repo_id")) {
    return [{ id: BP, repo_id: 7, repo_full_name: String(params[3]), repo_visibility: String(params[4]), repo_default_branch: String(params[5]), repo_registered_at: String(params[6]) }];
  }
  return null;
};

test("a device's repository is verified and initialized", async () => {
  repoResponse = () => Response.json({ id: 7, owner: { login: "ada" }, created_at: "2026-01-02T00:00:00Z", visibility: "public", default_branch: "main" });
  const { res, calls } = await call(`/api/v1/projects/blueprints/${BP}/repo`, { repoFullName: "ada/proj" }, graphAnswer);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.data.repoFullName, "ada/proj");
  assert.equal(body.data.visibility, "PUBLIC");
  assert.ok(calls.some((c) => c.sql.startsWith("UPDATE project_blueprints SET repo_id")));
});

test("a repository owned by another account is refused", async () => {
  repoResponse = () => Response.json({ id: 7, owner: { login: "someone" }, created_at: "2026-01-02T00:00:00Z" });
  const { res } = await call(`/api/v1/projects/blueprints/${BP}/repo`, { repoFullName: "ada/proj" }, graphAnswer);
  assert.equal(res.status, 403);
});

test("a repository GitHub does not have is 404", async () => {
  repoResponse = () => new Response(null, { status: 404 });
  const { res } = await call(`/api/v1/projects/blueprints/${BP}/repo`, { repoFullName: "ada/proj" }, graphAnswer);
  assert.equal(res.status, 404);
});

const actionRunRow = (): Row => ({
  id: RUN, revision: 1, project_id: BP, application_id: null, provider: "PUSH", runner: "GITHUB_ACTIONS",
  repo_full_name: "ada/proj", working_directory: null, executable: null, arguments: [], prompt: "p", payload_hash: "h",
  state: "APPROVAL_REQUIRED", launch_status: "NOT_CLAIMED", approval_id: null, device_id: null, detected_version: null,
  started_at: null, finished_at: null, failure_reason: null, exit_code: null, commit_sha: null, stdout_hash: null,
  stderr_hash: null, input_tokens: null, output_tokens: null, credit_used: null,
  created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
});

const startAnswer = (approval: Row | null) => (sql: string): Array<Row> | null => {
  if (sql.startsWith("SELECT ") && sql.includes("FROM cli_runs WHERE id = $1 AND user_id = $2")) {return [actionRunRow()];}
  if (sql.startsWith("SELECT ") && sql.includes("FROM project_blueprints WHERE id = $1") && sql.includes("source = 'GRAPH'")) {
    return [{ id: BP, title: "Plan", content: {}, state: "IN_PROGRESS", access_path: "CREDIT", repo_full_name: "ada/proj", repo_default_branch: "main", repo_registered_at: "2026-01-02T00:00:00Z" }];
  }
  if (sql.startsWith("SELECT installation_id")) {return [{ installation_id: "42", account_login: "ada", created_at: "2026-01-01T00:00:00Z" }];}
  if (sql.startsWith("SELECT revision, kind, target_id")) {return approval ? [approval] : [];}
  if (sql.includes("status = 'CONSUMED'")) {return [{ id: RUN }];}
  if (sql.startsWith("UPDATE cli_runs SET revision = revision + 1, workflow_run_id")) {return [{ id: RUN }];}
  return null;
};

test("start consumes the approval and dispatches the workflow", async () => {
  dispatchResponse = () => Response.json({ workflow_run_id: 777, run_url: "https://github.com/ada/proj/actions/runs/777" });
  const approval = { revision: 1, kind: "PROJECT_RUN", target_id: RUN, payload_hash: "h", status: "APPROVED", expires_at: "2099-01-01T00:00:00Z" };
  const { res } = await call(`/api/v1/projects/runs/${RUN}/start`, { approvalId: APPROVAL }, startAnswer(approval));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.data.state, "RUNNING");
  assert.equal(body.data.workflowRunId, 777);
});

test("start without an approval is refused", async () => {
  const { res } = await call(`/api/v1/projects/runs/${RUN}/start`, { approvalId: APPROVAL }, startAnswer(null));
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.equal(body.error.code, "APPROVAL_REQUIRED");
});

test("a failed dispatch marks the run failed", async () => {
  dispatchResponse = () => new Response(null, { status: 500 });
  const approval = { revision: 1, kind: "PROJECT_RUN", target_id: RUN, payload_hash: "h", status: "APPROVED", expires_at: "2099-01-01T00:00:00Z" };
  const { res, calls } = await call(`/api/v1/projects/runs/${RUN}/start`, { approvalId: APPROVAL }, startAnswer(approval));
  assert.equal(res.status, 502);
  assert.ok(calls.some((c) => c.sql.startsWith("UPDATE cli_runs SET revision = revision + 1, state = 'FAILED'")));
});

const webhook = async (payload: unknown): Promise<Request> => {
  const body = JSON.stringify(payload);
  return new Request("https://core.example/api/v1/webhooks/github", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": "workflow_run",
      "x-hub-signature-256": "sha256=" + await hmacSha256Hex(SECRET, new TextEncoder().encode(body)),
    },
    body,
  });
};

test("a completed workflow run records verified evidence", async () => {
  artifactResponse = () => Response.json({ artifacts: [{ id: 9, name: "push-evidence", digest: "sha256:abc", expired: false }] });
  let inserted = false;
  const db = recorder((sql) => {
    if (sql.startsWith("SELECT id, user_id, revision, project_id, state FROM cli_runs")) {
      return [{ id: RUN, user_id: USER, revision: 2, project_id: BP, state: "RUNNING" }];
    }
    if (sql.startsWith("SELECT installation_id")) {return [{ installation_id: "42" }];}
    if (sql.startsWith("UPDATE cli_runs SET revision")) {return [{ id: RUN }];}
    if (sql.startsWith("INSERT INTO project_evidence")) {inserted = true; return [];}
    if (sql.startsWith("UPDATE project_blueprints")) {return [{ id: BP }];}
    return null;
  });
  const res = await handle(await webhook({
    action: "completed",
    workflow_run: { id: 777, conclusion: "success", head_sha: "abc123", html_url: "https://github.com/ada/proj/actions/runs/777", pull_requests: [] },
    repository: { full_name: "ada/proj", html_url: "https://github.com/ada/proj" },
  }), ENV, { query: db.query, now: () => NOW, fetch: fetchFor(() => null) });
  assert.equal(res.status, 202);
  assert.ok(db.calls.some((c) => c.sql.startsWith("UPDATE cli_runs SET revision") && c.params[2] === "VERIFIED"));
  assert.ok(inserted);
});

test("a failed workflow run records the conclusion and no evidence", async () => {
  let inserted = false;
  const db = recorder((sql) => {
    if (sql.startsWith("SELECT id, user_id, revision, project_id, state FROM cli_runs")) {
      return [{ id: RUN, user_id: USER, revision: 2, project_id: BP, state: "RUNNING" }];
    }
    if (sql.startsWith("UPDATE cli_runs SET revision")) {return [{ id: RUN }];}
    if (sql.startsWith("INSERT INTO project_evidence")) {inserted = true; return [];}
    return null;
  });
  const res = await handle(await webhook({
    action: "completed",
    workflow_run: { id: 777, conclusion: "failure", head_sha: "abc123", html_url: "https://github.com/ada/proj/actions/runs/777" },
    repository: { full_name: "ada/proj" },
  }), ENV, { query: db.query, now: () => NOW, fetch: fetchFor(() => null) });
  assert.equal(res.status, 202);
  const update = db.calls.find((c) => c.sql.startsWith("UPDATE cli_runs SET revision"));
  assert.equal(update?.params[2], "FAILED");
  assert.equal(update?.params[4], "failure");
  assert.equal(inserted, false);
});
