import assert from "node:assert/strict";
import { generateKeyPairSync, } from "node:crypto";
import { readFileSync } from "node:fs";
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
  OPENROUTER_PROVISIONING_KEY: "provisioning",
};
let recipientPublic: string | null = null;
const repoPublicKey = async (): Promise<string> => {
  if (!recipientPublic) {
    const pair = await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]);
    assert.ok("publicKey" in pair);
    recipientPublic = Buffer.from(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))).toString("base64");
  }
  return recipientPublic;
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
let zipResponse: (() => Response) | null = null;
let secretDeleteStatus = 204;
// docs/ai-providers.json is what the privacy policy is written from.
const providerTable: { uses: Array<{ use: string; providers: Array<string> }> } =
  JSON.parse(readFileSync(new URL("../../../docs/ai-providers.json", import.meta.url), "utf8"));
const projectProviders = providerTable.uses.find((row) => row.use === "project runs")?.providers;
let guardrails: Array<unknown> = [{ id: "g1", name: "push-project-runs", allowed_providers: projectProviders }];
let assignStatus = 200;
const secretCalls: Array<{ method: string; url: string }> = [];
const outbound: Array<{ method: string; url: string; body: unknown }> = [];

const fetchFor = (answer: Parameters<typeof recorder>[0]) => async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = String(input);
  const method = init?.method ?? "GET";
  outbound.push({ method, url, body: init?.body });
  if (url.includes("/access_tokens")) {return Response.json({ token: "installation-token" });}
  if (url.endsWith("/actions/secrets/public-key")) {return Response.json({ key_id: "k1", key: await repoPublicKey() });}
  if (url.includes("/actions/secrets/")) {
    secretCalls.push({ method, url });
    return new Response(null, { status: method === "DELETE" ? secretDeleteStatus : 204 });
  }
  if (url.endsWith("/zip") && zipResponse) {return zipResponse();}
  if (url.includes("/artifacts")) {return artifactResponse();}
  if (url.includes("/dispatches")) {return dispatchResponse();}
  if (url.endsWith("/api/v1/keys") && method === "POST") {return Response.json({ key: "sk-or-run-1234567890", data: { hash: "h1" } });}
  if (url.endsWith("/api/v1/guardrails")) {return Response.json({ data: guardrails });}
  if (url.endsWith("/api/v1/guardrails/g1/assignments/keys")) {return Response.json({}, { status: assignStatus });}
  if (url.includes("/api/v1/keys/") && method === "DELETE") {return new Response(null, { status: 204 });}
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
  stderr_hash: null, input_tokens: null, output_tokens: null, credit_used: null, key_mode: null,
  created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
});

const startAnswer = (approval: Row | null, accessPath = "CREDIT", agreed = true) => (sql: string, params: Array<unknown>): Array<Row> | null => {
  if (sql.includes("ai_transfer_at")) {return [{ reference_data: agreed }];}
  if (sql.startsWith("SELECT ") && sql.includes("FROM cli_runs WHERE id = $1 AND user_id = $2")) {return [{ ...actionRunRow(), provider: accessPath === "BYOK" ? "ANTHROPIC" : "PUSH", prompt: "p" }];}
  if (sql.startsWith("SELECT ") && sql.includes("FROM project_blueprints WHERE id = $1") && sql.includes("source = 'GRAPH'")) {
    return [{ id: BP, title: "Plan", content: {}, state: "IN_PROGRESS", access_path: accessPath, repo_full_name: "ada/proj", repo_default_branch: "main", repo_registered_at: "2026-01-02T00:00:00Z" }];
  }
  if (sql.startsWith("SELECT installation_id")) {return [{ installation_id: "42", account_login: "ada", created_at: "2026-01-01T00:00:00Z" }];}
  if (sql.startsWith("SELECT revision, kind, target_id")) {return approval ? [approval] : [];}
  if (sql.startsWith("SELECT 1 AS busy")) {return null;}
  if (sql.startsWith("SELECT count(*)::int AS n")) {return [{ n: 0 }];}
  if (sql.startsWith("SELECT state FROM cli_runs")) {return null;}
  if (sql.startsWith("SELECT 1 AS used FROM project_blueprints")) {return null;}
  if (sql.startsWith("SELECT balance_after FROM billing_ledger")) {return [{ balance_after: "30000000" }];}
  if (sql.startsWith("SELECT COALESCE(SUM(cost_micro_credits)")) {return [{ settled: "0" }];}
  if (sql.includes("credit_reservations")) {return [{ reserved: "0" }];}
  if (sql.startsWith("INSERT INTO project_run_credits")) {return [{ amount_micro: String(params[2]) }];}
  if (sql.startsWith("UPDATE project_run_credits")) {return [];}
  if (sql.includes("status = 'CONSUMED'")) {return [{ id: RUN }];}
  if (sql.startsWith("UPDATE cli_runs SET revision = revision + 1, workflow_run_id")) {return [{ id: RUN }];}
  if (sql.startsWith("UPDATE cli_runs SET revision = revision + 1, state = 'FAILED'")) {return [];}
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

test("a credit start without the AI transfer agreement makes no key and dispatches nothing", async () => {
  dispatchResponse = () => { throw new Error("dispatched"); };
  const approval = { revision: 1, kind: "PROJECT_RUN", target_id: RUN, payload_hash: "h", status: "APPROVED", expires_at: "2099-01-01T00:00:00Z" };
  const { res, calls } = await call(`/api/v1/projects/runs/${RUN}/start`, { approvalId: APPROVAL }, startAnswer(approval, "CREDIT", false));
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error.code, "CONSENT_REQUIRED");
  assert.ok(!calls.some((c) => c.sql.startsWith("INSERT INTO project_run_credits")));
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
    if (sql.startsWith("SELECT id, user_id, revision, project_id, state, key_mode")) {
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
    if (sql.startsWith("SELECT id, user_id, revision, project_id, state, key_mode")) {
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

const storedZip = (name: string, content: string): Uint8Array => {
  const nameBytes = Buffer.from(name);
  const data = Buffer.from(content);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04_03_4b_50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 8);
  local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBytes.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02_01_4b_50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
  central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBytes.length, 28); central.writeUInt32LE(0, 42);
  const cdOffset = local.length + nameBytes.length + data.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06_05_4b_50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length + nameBytes.length, 12); eocd.writeUInt32LE(cdOffset, 16);
  return new Uint8Array(Buffer.concat([local, nameBytes, data, central, nameBytes, eocd]));
};

const approvalRow = (): Row => ({ revision: 1, kind: "PROJECT_RUN", target_id: RUN, payload_hash: "h", status: "APPROVED", expires_at: "2099-01-01T00:00:00Z" });

test("the fallback price of a project run uses the Sonnet rates, cache reads and writes included", async () => {
  const { projectRunCostMicro: costMicro } = await import("../src/code-run-prices.ts");
  assert.equal(costMicro({ input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }), 2_000_000n);
  assert.equal(costMicro({ input: 0, output: 0, cacheRead: 1_000_000, cacheWrite: 0 }), 100_000n);
  assert.equal(costMicro({ input: 0, output: 100_000, cacheRead: 0, cacheWrite: 0 }), 1_000_000n);
  assert.equal(costMicro({ input: 0, output: 0, cacheRead: 0, cacheWrite: 1_000_000 }), 2_500_000n);
});

test("the credit path reserves, seals the issued key into the Secret, and dispatches", async () => {
  dispatchResponse = () => Response.json({ workflow_run_id: 777, run_url: "https://github.com/ada/proj/actions/runs/777" });
  const { res, calls } = await call(`/api/v1/projects/runs/${RUN}/start`, { approvalId: APPROVAL }, startAnswer(approvalRow()));
  assert.equal(res.status, 200);
  assert.ok(calls.some((c) => c.sql.startsWith("UPDATE project_run_credits SET managed_key_hash") && c.params[1] === "h1"), "the key can be turned off later");
  const started = calls.find((c) => c.sql.startsWith("UPDATE cli_runs SET revision = revision + 1, workflow_run_id"));
  assert.equal(started?.params[5], "CREDIT");
  const reserved = calls.find((c) => c.sql.startsWith("INSERT INTO project_run_credits"));
  assert.equal(reserved?.params[2], "1800000");
  const issued = outbound.find((c) => c.url.endsWith("/api/v1/keys") && c.method === "POST");
  assert.match(String(issued?.body), /"limit":0\.6/);
  const pinned = outbound.findIndex((c) => c.url.endsWith("/guardrails/g1/assignments/keys") && String(c.body) === '{"key_hashes":["h1"]}');
  assert.ok(pinned !== -1 && pinned < outbound.findIndex((c) => c.url.includes("/actions/secrets/PUSH_USER_ANTHROPIC_KEY") && c.method === "PUT"),
    "the key is held to the provider before the workflow gets it");
  const secretPut = secretCalls.find((c) => c.method === "PUT");
  assert.ok(secretPut);
  const put = outbound.find((c) => c.url.includes("/actions/secrets/PUSH_USER_ANTHROPIC_KEY") && c.method === "PUT");
  assert.match(String(put?.body), /encrypted_value/);
  assert.ok(!String(put?.body).includes("sk-or-run-1234567890"));
  assert.ok(!calls.some((c) => c.params.some((p) => String(p).includes("sk-or-run-1234567890"))));
});

for (const [what, listed, status] of [
  ["the provider list is missing", [], 200],
  ["the provider list allows more", [{ id: "g1", name: "push-project-runs", allowed_providers: ["anthropic", "other"] }], 200],
  ["the key cannot be put on the list", [{ id: "g1", name: "push-project-runs", allowed_providers: ["anthropic"] }], 500],
] as const) {
  test(`a project run does not start and its key is deleted when ${what}`, async () => {
    const before = guardrails;
    guardrails = [...listed];
    assignStatus = status;
    outbound.length = 0;
    try {
      const { res } = await call(`/api/v1/projects/runs/${RUN}/start`, { approvalId: APPROVAL }, startAnswer(approvalRow()));
      assert.equal(res.status, 502);
      assert.ok(outbound.some((c) => c.url.endsWith("/api/v1/keys/h1") && c.method === "DELETE"));
      assert.ok(!outbound.some((c) => c.url.includes("/actions/secrets/") && c.method === "PUT"));
      assert.ok(!outbound.some((c) => c.url.includes("/dispatches")));
    } finally {
      guardrails = before;
      assignStatus = 200;
    }
  });
}

test("the BYOK path writes the user's key only to the Secret", async () => {
  dispatchResponse = () => Response.json({ workflow_run_id: 777, run_url: "https://github.com/ada/proj/actions/runs/777" });
  outbound.length = 0;
  const key = "sk-ant-api03-user-key-1234567890";
  const { res, calls } = await call(`/api/v1/projects/runs/${RUN}/start`, { approvalId: APPROVAL, key }, startAnswer(approvalRow(), "BYOK"));
  assert.equal(res.status, 200);
  const body = await res.json();
  const started = calls.find((c) => c.sql.startsWith("UPDATE cli_runs SET revision = revision + 1, workflow_run_id"));
  assert.equal(started?.params[5], "BYOK");
  assert.ok(!JSON.stringify(body).includes(key));
  assert.ok(!calls.some((c) => c.params.some((p) => String(p).includes(key))));
  assert.ok(!outbound.some((c) => c.url.endsWith("/api/v1/keys")));
  const put = outbound.find((c) => c.url.includes("/actions/secrets/PUSH_USER_ANTHROPIC_KEY") && c.method === "PUT");
  assert.ok(!String(put?.body).includes(key));
});

test("a failed dispatch deletes the Secret, releases the reservation, and fails the run", async () => {
  dispatchResponse = () => new Response(null, { status: 500 });
  secretCalls.length = 0;
  const { res, calls } = await call(`/api/v1/projects/runs/${RUN}/start`, { approvalId: APPROVAL }, startAnswer(approvalRow()));
  assert.equal(res.status, 502);
  assert.ok(secretCalls.some((c) => c.method === "DELETE"));
  assert.ok(calls.some((c) => c.sql.startsWith("UPDATE project_run_credits") && c.sql.includes("'RELEASED'")));
  assert.ok(calls.some((c) => c.sql.startsWith("UPDATE cli_runs SET revision = revision + 1, state = 'FAILED'")));
});

const noCreditAnswer = (sql: string): Array<Row> | null => {
  if (sql.includes("ai_transfer_at")) {return [{ reference_data: true }];}
  if (sql.startsWith("SELECT ") && sql.includes("FROM project_blueprints WHERE id = $1")) {
    return [{ id: BP, title: "Plan", content: {}, state: "IN_PROGRESS", access_path: "CREDIT", repo_full_name: "ada/proj", repo_default_branch: "main" }];
  }
  if (sql.startsWith("SELECT ") && sql.includes("FROM cli_runs WHERE id = $1")) {return [actionRunRow()];}
  if (sql.startsWith("SELECT installation_id")) {return [{ installation_id: "42" }];}
  if (sql.startsWith("SELECT revision, kind")) {return [approvalRow()];}
  if (sql.startsWith("SELECT balance_after FROM billing_ledger")) {return [{ balance_after: "0" }];}
  return null;
};

test("no available credits refuses the credit start before any key is issued", async () => {
  outbound.length = 0;
  const { res } = await call(`/api/v1/projects/runs/${RUN}/start`, { approvalId: APPROVAL }, noCreditAnswer);
  assert.equal(res.status, 402);
  assert.ok(!outbound.some((c) => c.url.endsWith("/api/v1/keys")));
});

const webhookRunAnswer = (keyMode: string | null, extra: (sql: string, params: Array<unknown>) => Array<Row> | null = () => null) =>
  (sql: string, params: Array<unknown>): Array<Row> | null => {
    const fromExtra = extra(sql, params);
    if (fromExtra) {return fromExtra;}
    if (sql.startsWith("SELECT id, user_id, revision, project_id, state, key_mode")) {
      return [{ id: RUN, user_id: USER, revision: 2, project_id: BP, state: "RUNNING", key_mode: keyMode, secret_name: "PUSH_USER_ANTHROPIC_KEY" }];
    }
    if (sql.startsWith("SELECT installation_id")) {return [{ installation_id: "42" }];}
    if (sql.startsWith("SELECT managed_key_hash")) {return [{ managed_key_hash: "h1", key_revoked: false }];}
    if (sql.startsWith("UPDATE cli_runs SET revision")) {return [{ id: RUN }];}
    return null;
  };

test("a successful credit run ends with its token counts, turns its key off, and is not charged before the key's number is final", async () => {
  artifactResponse = () => Response.json({ artifacts: [{ id: 9, name: "push-evidence", digest: "sha256:abc", expired: false }] });
  const zip = storedZip("push-evidence.json", JSON.stringify({
    runId: RUN, conclusion: "success", usage: { inputTokens: 10_000_000, outputTokens: 1_000_000, cacheReadTokens: 10_000_000, cacheWriteTokens: 0 },
  }));
  const zipBytes = new Uint8Array(zip.length);
  zipBytes.set(zip);
  zipResponse = () => new Response(zipBytes.buffer);
  secretCalls.length = 0;
  outbound.length = 0;
  const db = recorder(webhookRunAnswer("CREDIT", (sql) => {
    if (sql.includes("SET ended_at = $3")) {return [{ run_id: RUN }];}
    if (sql.startsWith("UPDATE project_blueprints")) {return [{ id: BP }];}
    return null;
  }));
  const res = await handle(await webhook({
    action: "completed",
    workflow_run: { id: 777, conclusion: "success", head_sha: "abc123", html_url: "https://github.com/ada/proj/actions/runs/777", pull_requests: [] },
    repository: { full_name: "ada/proj", html_url: "https://github.com/ada/proj" },
  }), ENV, { query: db.query, now: () => NOW, fetch: fetchFor(() => null) });
  assert.equal(res.status, 202);
  // 10M x 2 + 1M x 10 + 10M x 0.1 = 31,000,000 micro-USD by the table.
  const end = db.calls.find((c) => c.sql.includes("UPDATE project_run_credits SET ended_at = $3"));
  assert.deepEqual(end?.params.slice(4), ["31000000", "0", 10_000_000, 1_000_000, 10_000_000, 0, "155000000"]);
  assert.ok(!db.calls.some((c) => c.sql.includes("'SETTLED'") || c.sql.includes("'RELEASED'")));
  assert.ok(secretCalls.some((c) => c.method === "DELETE"));
  const keyCalls = outbound.filter((c) => c.url.endsWith("/api/v1/keys/h1"));
  assert.deepEqual(keyCalls.map((c) => [c.method, c.body]), [["PATCH", JSON.stringify({ disabled: true })]]);
});

test("a failed credit run releases the reservation and deletes the Secret", async () => {
  secretCalls.length = 0;
  const db = recorder(webhookRunAnswer("CREDIT", (sql) => {
    if (sql.startsWith("UPDATE cli_runs SET revision = revision + 1, state")) {return [{ id: RUN }];}
    return null;
  }));
  const res = await handle(await webhook({
    action: "completed",
    workflow_run: { id: 777, conclusion: "failure", head_sha: "abc", html_url: "https://github.com/ada/proj/actions/runs/777" },
    repository: { full_name: "ada/proj" },
  }), ENV, { query: db.query, now: () => NOW, fetch: fetchFor(() => null) });
  assert.equal(res.status, 202);
  assert.ok(db.calls.some((c) => c.sql.startsWith("UPDATE project_run_credits") && c.sql.includes("'RELEASED'")));
  assert.ok(secretCalls.some((c) => c.method === "DELETE"));
});

test("a second concurrent run is refused", async () => {
  const base = startAnswer(approvalRow());
  const answer = (sql: string, params: Array<unknown>): Array<Row> | null =>
    sql.startsWith("SELECT 1 AS busy") ? [{ busy: 1 }] : base(sql, params);
  const { res } = await call(`/api/v1/projects/runs/${RUN}/start`, { approvalId: APPROVAL }, answer);
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error.code, "RUN_IN_PROGRESS");
});

test("a sixth BYOK dispatch in a day is refused", async () => {
  const base = startAnswer(approvalRow(), "BYOK");
  const answer = (sql: string, params: Array<unknown>): Array<Row> | null =>
    sql.startsWith("SELECT count(*)::int AS n") ? [{ n: 5, oldest: "2026-12-06T12:00:00.000Z" }] : base(sql, params);
  const { res } = await call(`/api/v1/projects/runs/${RUN}/start`, { approvalId: APPROVAL, key: "sk-ant-api03-user-key-1234567890" }, answer);
  assert.equal(res.status, 429);
  const body = await res.json();
  assert.equal(body.error.code, "BYOK_DAILY_LIMIT");
  assert.equal(body.error.details.retryAfterSec, 43_200);
});

test("a Secret deletion that keeps failing is retried and recorded", async () => {
  secretDeleteStatus = 500;
  secretCalls.length = 0;
  const db = recorder(webhookRunAnswer("BYOK"));
  try {
    const res = await handle(await webhook({
      action: "completed",
      workflow_run: { id: 777, conclusion: "success", head_sha: "abc", html_url: "https://github.com/ada/proj/actions/runs/777" },
      repository: { full_name: "ada/proj" },
    }), ENV, { query: db.query, now: () => NOW, fetch: fetchFor(() => null) });
    assert.equal(res.status, 202);
  } finally {
    secretDeleteStatus = 204;
  }
  assert.equal(secretCalls.filter((c) => c.method === "DELETE").length, 2);
  assert.ok(db.calls.some((c) => c.sql.includes("secret_delete_failed = true")));
});

test("a Secret deletion that throws is recorded and the webhook still succeeds", async () => {
  const db = recorder(webhookRunAnswer("BYOK"));
  const github = fetchFor(() => null);
  const down: typeof fetch = async (input, init) => {
    if (init?.method === "DELETE" && String(input).includes("/actions/secrets/")) {throw new Error("network down");}
    return github(input, init);
  };
  const res = await handle(await webhook({
    action: "completed",
    workflow_run: { id: 777, conclusion: "failure", head_sha: "abc", html_url: "https://github.com/ada/proj/actions/runs/777" },
    repository: { full_name: "ada/proj" },
  }), ENV, { query: db.query, now: () => NOW, fetch: down });
  assert.equal(res.status, 202);
  assert.ok(db.calls.some((c) => c.sql.includes("secret_delete_failed = true")));
});
