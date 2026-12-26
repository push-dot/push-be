// The start of a GitHub Actions project run with a PROJECT_RUN approval, on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { after, before, test } from "node:test";

import type { CoreEnv, Deps } from "../src/handler.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = URL_ ? false : "set BILLING_PG_URL to a migrated Postgres";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ENV: Partial<CoreEnv> = {
  PROJECT_RUNS_ENABLED: "true",
  GITHUB_APP_ID: "123",
  GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  OPENROUTER_PROVISIONING_KEY: "provisioning",
};

let db: BotsPg | undefined;
let repoKey = "";
before(async () => {
  if (!URL_) {return;}
  db = await botsPg(URL_);
  const pair = await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]);
  assert.ok("publicKey" in pair);
  repoKey = Buffer.from(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))).toString("base64");
});
const made: Array<string> = [];
after(async () => {
  for (const table of ["project_run_credits", "cli_runs", "approvals", "project_blueprints"]) {
    await db?.pg.query(`DELETE FROM ${table} WHERE user_id = ANY($1::uuid[])`, [made]);
  }
  await db?.close();
});

const rows = async (sql: string, params: Array<unknown>) => (await db!.pg.query(sql, params)).rows;

/** GitHub and OpenRouter. Every call is kept; a dispatch answers with `dispatch`. */
const outsideFake = (dispatch = 200) => {
  const calls: Array<string> = [];
  // GitHub gives every workflow run its own id, and the database holds it to that.
  const workflowRunId = Math.floor(Math.random() * 1e12);
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url}`);
    if (url.includes("/access_tokens")) {return Response.json({ token: "installation-token" });}
    if (url.endsWith("/actions/secrets/public-key")) {return Response.json({ key_id: "k1", key: repoKey });}
    if (url.includes("/actions/secrets/")) {return new Response(null, { status: 204 });}
    if (url.includes("/dispatches")) {
      return dispatch === 200
        ? Response.json({ workflow_run_id: workflowRunId, run_url: `https://github.com/ada/proj/actions/runs/${workflowRunId}` })
        : new Response(null, { status: dispatch });
    }
    if (url.endsWith("/api/v1/keys")) {return Response.json({ key: "[REDACTED-SECRET-ab24bfd2]", data: { hash: "h1" } });}
    if (url.endsWith("/api/v1/guardrails")) {return Response.json({ data: [{ id: "g1", name: "push-project-runs", allowed_providers: ["anthropic"] }] });}
    if (url.endsWith("/assignments/keys")) {return Response.json({});}
    if (url.includes("/api/v1/keys/")) {return new Response(null, { status: 204 });}
    throw new Error(`unexpected call: ${method} ${url}`);
  };
  return { calls, fetch, workflowRunId, dispatches: () => calls.filter((call) => call.includes("/dispatches")).length };
};

type Approval = { user?: Person; status?: string; expiresAt?: string | null; target?: string; hash?: string };

const person = async (): Promise<Person> => {
  const user = await db!.person("PRO");
  made.push(user.id);
  return user;
};

/** A person with a project on the credit path, a run that waits for approval, and an approval for it. */
const waitingRun = async (change: Approval = {}) => {
  const user = await person();
  const [project, runId, approvalId] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  await db!.pg.query("INSERT INTO github_installations (user_id, installation_id) VALUES ($1, $2)", [user.id, Math.floor(Math.random() * 1e12)]);
  await db!.pg.query(
    "INSERT INTO project_blueprints (id, user_id, title, source, state, access_path, repo_full_name, repo_default_branch) VALUES ($1, $2, 'Plan', 'GRAPH', 'IN_PROGRESS', 'CREDIT', 'ada/proj', 'main')",
    [project, user.id]);
  await db!.pg.query(
    "INSERT INTO cli_runs (id, user_id, project_id, provider, prompt, payload_hash, state, runner, repo_full_name) VALUES ($1, $2, $3, 'PUSH', 'p', 'h', 'APPROVAL_REQUIRED', 'GITHUB_ACTIONS', 'ada/proj')",
    [runId, user.id, project]);
  await db!.pg.query(
    "INSERT INTO approvals (id, user_id, kind, target_id, payload_hash, status, expires_at) VALUES ($1, $2, 'PROJECT_RUN', $3, $4, $5, $6)",
    [approvalId, (change.user ?? user).id, change.target ?? runId, change.hash ?? "h", change.status ?? "APPROVED", change.expiresAt ?? null]);
  return { user, runId, approvalId };
};

type Waiting = Awaited<ReturnType<typeof waitingRun>>;

const start = ({ user, runId, approvalId }: Waiting, fake: ReturnType<typeof outsideFake>, extra: Partial<Deps> = {}) =>
  db!.call(user, "POST", `/projects/runs/${runId}/start`, { approvalId }, { fetch: fake.fetch, ...extra }, { env: ENV });

/** What the start of a run writes: the run, the approval and the held credits. */
const written = async ({ runId, approvalId }: Waiting) => ({
  run: (await rows("SELECT state, revision::int AS revision, approval_id, workflow_run_id::text AS workflow_run_id, key_mode, failure_reason FROM cli_runs WHERE id = $1", [runId]))[0],
  approval: (await rows("SELECT status, revision::int AS revision FROM approvals WHERE id = $1", [approvalId]))[0],
  credits: await rows("SELECT status, amount_micro::text AS amount_micro, managed_key_hash FROM project_run_credits WHERE run_id = $1", [runId]),
});

const startedOnce = async (waiting: Waiting, workflowRunId: number) => {
  assert.deepEqual(await written(waiting), {
    run: { state: "RUNNING", revision: 3, approval_id: waiting.approvalId, workflow_run_id: String(workflowRunId), key_mode: "CREDIT", failure_reason: null },
    approval: { status: "CONSUMED", revision: 2 },
    credits: [{ status: "RESERVED", amount_micro: "12000000", managed_key_hash: "h1" }],
  });
};

/**
 * Deps for requests that must all pass every check before any of them reserves: each waits at its first
 * transaction until `count` requests are there.
 */
const barrier = (count: number) => {
  const waiting: Array<() => void> = [];
  return (): Partial<Deps> => {
    let first = true;
    return {
      transaction: async (work) => {
        if (first) {
          first = false;
          await new Promise<void>((resolve) => {
            waiting.push(resolve);
            if (waiting.length === count) {for (const release of waiting) {release();}}
          });
        }
        return db!.pg.transaction!(work);
      },
    };
  };
};

test("an approved approval starts the run once", { skip }, async () => {
  const waiting = await waitingRun();
  const fake = outsideFake();
  const first = await start(waiting, fake);
  assert.deepEqual([first.status, first.data.state, first.data.workflowRunId], [200, "RUNNING", fake.workflowRunId], JSON.stringify(first.body));
  assert.equal(fake.dispatches(), 1);
  await startedOnce(waiting, fake.workflowRunId);
  const again = await start(waiting, fake);
  assert.deepEqual([again.status, again.error?.code], [409, "INVALID_TRANSITION"]);
  assert.equal(fake.dispatches(), 1);
  await startedOnce(waiting, fake.workflowRunId);
});

test("the same start sent twice at the same moment starts one run", { skip }, async () => {
  const waiting = await waitingRun();
  const fake = outsideFake();
  const together = barrier(2);
  const answers = await Promise.all([start(waiting, fake, together()), start(waiting, fake, together())]);
  const [winner, loser] = answers[0].status === 200 ? answers : [answers[1], answers[0]];
  assert.deepEqual([winner.status, loser.status, loser.error?.code], [200, 409, "RUN_ALREADY_RESERVED"], JSON.stringify([winner.body, loser.body]));
  assert.equal(fake.dispatches(), 1);
  await startedOnce(waiting, fake.workflowRunId);
});

const refusals: Array<[string, () => Promise<Approval>, string]> = [
  ["of another person", async () => ({ user: await person() }), "APPROVAL_REQUIRED"],
  ["still pending", async () => ({ status: "PENDING" }), "APPROVAL_REQUIRED"],
  ["expired", async () => ({ expiresAt: "2020-01-01T00:00:00Z" }), "APPROVAL_REQUIRED"],
  ["for another target", async () => ({ target: crypto.randomUUID() }), "APPROVAL_REQUIRED"],
  ["of a changed payload", async () => ({ hash: "changed" }), "APPROVAL_STALE"],
];

for (const [what, change, code] of refusals) {
  test(`an approval ${what} starts nothing and writes nothing`, { skip }, async () => {
    const waiting = await waitingRun(await change());
    const before = await written(waiting);
    const fake = outsideFake();
    const refused = await start(waiting, fake);
    assert.deepEqual([refused.status, refused.error?.code], [409, code], JSON.stringify(refused.body));
    assert.deepEqual(fake.calls, []);
    assert.deepEqual(await written(waiting), before);
    assert.deepEqual(before.credits, []);
  });
}

test("a refused dispatch leaves the run failed, the approval used and no credits held", { skip }, async () => {
  const waiting = await waitingRun();
  const fake = outsideFake(422);
  const refused = await start(waiting, fake);
  assert.deepEqual([refused.status, refused.error?.code], [502, "GITHUB_API_ERROR"], JSON.stringify(refused.body));
  assert.equal(fake.dispatches(), 1);
  assert.deepEqual(await written(waiting), {
    run: { state: "FAILED", revision: 3, approval_id: waiting.approvalId, workflow_run_id: null, key_mode: null, failure_reason: "workflow start failed" },
    approval: { status: "CONSUMED", revision: 2 },
    credits: [{ status: "RELEASED", amount_micro: "12000000", managed_key_hash: "h1" }],
  });
  assert.ok(fake.calls.some((call) => call.startsWith("DELETE ") && call.includes("/actions/secrets/")), "the secret is taken back");
  assert.ok(fake.calls.some((call) => call.startsWith("DELETE ") && call.endsWith("/api/v1/keys/h1")), "the run key is taken back");
});

/** A released hold with everything a finished first try can leave on it. */
const releasedHold = async ({ user, runId }: Waiting) => {
  await db!.pg.query(
    `INSERT INTO project_run_credits (run_id, user_id, amount_micro, settled_micro, status, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
       managed_key_hash, key_revoked, ended_at, limit_micro, table_micro, container_micro, charge_rule, created_at, updated_at)
     VALUES ($1, $2, 5, 5, 'RELEASED', 1, 1, 1, 1, 'old', true, '2020-01-01', 5, 5, 5, 1, '2020-01-01', '2020-01-01')`,
    [runId, user.id]);
};
const retaken = async ({ runId }: Waiting) => (await rows(
  `SELECT status, managed_key_hash, key_revoked, created_at > '2021-01-01' AS fresh,
     num_nulls(settled_micro, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, ended_at, limit_micro, table_micro, container_micro) AS empty
   FROM project_run_credits WHERE run_id = $1`, [runId]));
const TAKEN = [{ status: "RESERVED", managed_key_hash: "h1", key_revoked: false, fresh: true, empty: 9 }];

test("a run whose hold was released starts again, with nothing left of the first hold", { skip }, async () => {
  const waiting = await waitingRun();
  await releasedHold(waiting);
  const fake = outsideFake();
  assert.equal((await start(waiting, fake)).status, 200);
  assert.deepEqual(await retaken(waiting), TAKEN);
});

test("two starts at once of a released run give one hold", { skip }, async () => {
  const waiting = await waitingRun();
  await releasedHold(waiting);
  const fake = outsideFake();
  const together = barrier(2);
  const answers = await Promise.all([start(waiting, fake, together()), start(waiting, fake, together())]);
  assert.deepEqual(answers.map((answer) => answer.status).sort((a, b) => a - b), [200, 409]);
  assert.equal(answers.find((answer) => answer.status === 409)?.error?.code, "RUN_ALREADY_RESERVED");
  assert.equal(fake.dispatches(), 1);
  assert.deepEqual(await retaken(waiting), TAKEN);
});
