// GitHub Actions runs that nothing else closes, on a migrated Postgres (BILLING_PG_URL) with a fake GitHub.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";

import { hmacSha256Hex } from "../src/crypto.ts";
import type { Query } from "../src/db.ts";
import type { CoreEnv } from "../src/handler.ts";
import { closeStrandedRuns } from "../src/project-run-close.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";
import { turnForRunJobs } from "../test-support/run-jobs.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = URL_ ? false : "set BILLING_PG_URL to a migrated Postgres";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ENV: CoreEnv = {
  GITHUB_APP_ID: "123",
  GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  GITHUB_APP_WEBHOOK_SECRET: "hook",
  OPENROUTER_PROVISIONING_KEY: "provisioning",
};
// A repository of its own: a run another file left going in the same one would keep the secret.
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

let db: BotsPg | undefined;
let endTurn: (() => Promise<void>) | undefined;
before(async () => {
  if (!URL_) {return;}
  db = await botsPg(URL_);
  endTurn = await turnForRunJobs(db.pg);
});
after(async () => {
  await endTurn?.();
  await db?.close();
});
// The job reads every run of the database: each test starts without the runs of the one before. Other test files use the
// same database at the same moment, so theirs stay.
const made: Array<string> = [];
beforeEach(async () => { await db?.pg.query("DELETE FROM cli_runs WHERE id = ANY($1::uuid[])", [made]); });

const rows = async (sql: string, params: Array<unknown>) => (await db!.pg.query(sql, params)).rows;
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();

type Seed = { state?: string; workflow?: boolean; hold?: "open" | "ended" | null; age?: number; key?: string; repo?: string };

const seeded = async ({ state = "RUNNING", workflow = false, hold = "open", age = HOUR, key, repo = "ada/close" }: Seed = {}) => {
  const user = await db!.person("PRO");
  const [project, id] = [randomUUID(), randomUUID()];
  made.push(id);
  const workflowRunId = workflow ? Math.floor(Math.random() * 1e12) : null;
  const hash = key ?? `key-${id}`;
  await db!.pg.query("INSERT INTO github_installations (user_id, installation_id) VALUES ($1, $2)", [user.id, Math.floor(Math.random() * 1e12)]);
  await db!.pg.query(
    "INSERT INTO project_blueprints (id, user_id, title, source, state, access_path, repo_full_name) VALUES ($1, $2, 'Plan', 'GRAPH', 'IN_PROGRESS', 'CREDIT', 'ada/close')",
    [project, user.id]);
  await db!.pg.query(
    `INSERT INTO cli_runs (id, user_id, project_id, provider, prompt, payload_hash, state, runner, repo_full_name, workflow_run_id, started_at, key_mode)
     VALUES ($1, $2, $3, 'PUSH', 'p', 'h', $4, 'GITHUB_ACTIONS', $8, $5, $6, $7)`,
    [id, user.id, project, state, workflowRunId, state === "APPROVAL_REQUIRED" ? null : ago(age), workflow ? "CREDIT" : null, repo]);
  if (hold) {
    await db!.pg.query(
      `INSERT INTO project_run_credits (run_id, user_id, amount_micro, status, managed_key_hash, ended_at, created_at, updated_at)
       VALUES ($1, $2, 100, 'RESERVED', $3, $4, $5, $5)`, [id, user.id, hash, hold === "ended" ? ago(age) : null, ago(age)]);
  }
  return { id, user, hash, workflowRunId };
};
type Seeded = Awaited<ReturnType<typeof seeded>>;

const read = async ({ id }: Seeded) => {
  const run = (await rows("SELECT state, failure_reason FROM cli_runs WHERE id = $1", [id]))[0];
  const hold = (await rows("SELECT status, key_revoked FROM project_run_credits WHERE run_id = $1", [id]))[0];
  const evidence = (await rows("SELECT count(*)::int AS n FROM project_evidence WHERE run_id = $1", [id]))[0];
  return [run.state, run.failure_reason, hold?.status ?? null, hold?.key_revoked ?? null, evidence.n];
};

type Github = { status?: string; conclusion?: string; http?: number };

/** GitHub and OpenRouter. `dieAfter` ends the process once a call or a statement with that text is done. */
const world = (runs: (workflowRunId: number) => Github = () => ({ status: "completed", conclusion: "failure" }), dieAfter = "", refused: Array<number> = []) => {
  const calls: Array<string> = [];
  let dead = false;
  const step = <T>(what: string, done: T): T => {
    if (dead) {throw new Error("process is gone");}
    calls.push(what);
    dead = dieAfter !== "" && what.includes(dieAfter);
    return done;
  };
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const what = `${init?.method ?? "GET"} ${url}`;
    if (url.includes("/access_tokens")) {
      return step(what, refused.some((id) => url.includes(`/installations/${id}/`))
        ? new Response(null, { status: 422 })
        : Response.json({ token: "installation-token" }));
    }
    if (url.includes("/actions/secrets/") || url.includes("/api/v1/keys/")) {return step(what, new Response(null, { status: 204 }));}
    if (url.endsWith("/artifacts")) {return step(what, Response.json({ artifacts: [] }));}
    const id = Number(url.split("/actions/runs/")[1]);
    const run = runs(id);
    return step(what, Response.json({
      id, status: run.status, conclusion: run.conclusion, head_sha: "abc", html_url: `https://github.com/ada/close/actions/runs/${id}`,
      pull_requests: [], repository: { full_name: "ada/close", html_url: "https://github.com/ada/close" },
    }, { status: run.http ?? 200 }));
  };
  const query: Query = async (sql, params) => {
    if (dead) {throw new Error("process is gone");}
    const out = await db!.pg.query(sql, params);
    return step(sql, out);
  };
  const deps = { query, transaction: db!.pg.transaction, fetch };
  const said = (part: string) => calls.filter((call) => call.includes(part)).length;
  return { calls, said, deps, close: () => closeStrandedRuns({ env: ENV, deps, now: new Date() }) };
};

test("a held run that never started gets its hold released and its key deleted", { skip }, async () => {
  const run = await seeded({ state: "APPROVAL_REQUIRED" });
  const young = await seeded({ state: "APPROVAL_REQUIRED", age: 60_000 });
  const fake = world();
  await fake.close();
  assert.deepEqual(await read(run), ["APPROVAL_REQUIRED", null, "RELEASED", true, 0]);
  assert.deepEqual(await read(young), ["APPROVAL_REQUIRED", null, "RESERVED", false, 0]);
  assert.equal(fake.said(`DELETE https://openrouter.ai/api/v1/keys/${run.hash}`), 1);
});

for (const hold of ["open", null] as const) {
  test(`a run without a workflow id is failed, ${hold ? "with" : "without"} a hold`, { skip }, async () => {
    const run = await seeded({ hold });
    // Its own repository: a run going in the same one would keep the secret.
    const young = await seeded({ hold, age: 60_000, repo: "ada/other" });
    const fake = world();
    await fake.close();
    assert.deepEqual(await read(run), ["FAILED", "workflow start failed", hold && "RELEASED", hold && true, 0]);
    assert.deepEqual(await read(young), ["RUNNING", null, hold && "RESERVED", hold && false, 0]);
    assert.equal(fake.said("/actions/secrets/"), 1);
    assert.equal(fake.said("PATCH https://openrouter.ai"), hold ? 1 : 0);
  });
}

for (const after_ of ["DELETE https://openrouter.ai", "/actions/secrets/", "SET status = 'RELEASED'"]) {
  test(`stopped after ${after_}, the next pass closes everything`, { skip }, async () => {
    const run = await seeded();
    const first = world(undefined, after_);
    await first.close();
    assert.equal((await read(run))[0], "RUNNING");
    const second = world();
    await second.close();
    assert.deepEqual(await read(run), ["FAILED", "workflow start failed", "RELEASED", true, 0]);
  });
}

test("a run GitHub ended is closed as its report would have", { skip }, async () => {
  const failed = await seeded({ workflow: true });
  const passed = await seeded({ workflow: true });
  const unheld = await seeded({ workflow: true, state: "VERIFIED" });
  const going = await seeded({ workflow: true });
  const ended = await seeded({ workflow: true, state: "VERIFIED", hold: "ended" });
  const answers = new Map<number | null, Github>([
    [passed.workflowRunId, { status: "completed", conclusion: "success" }],
    [unheld.workflowRunId, { status: "completed", conclusion: "success" }],
    [going.workflowRunId, { status: "in_progress" }],
  ]);
  const fake = world((id) => answers.get(id) ?? { status: "completed", conclusion: "failure" });
  await fake.close();
  assert.deepEqual(await read(failed), ["FAILED", "failure", "RELEASED", true, 0]);
  assert.deepEqual(await read(passed), ["VERIFIED", null, "RELEASED", true, 1]);
  assert.deepEqual(await read(unheld), ["VERIFIED", null, "RELEASED", true, 1]);
  assert.deepEqual(await read(going), ["RUNNING", null, "RESERVED", false, 0]);
  assert.deepEqual(await read(ended), ["VERIFIED", null, "RESERVED", false, 0]);
  assert.equal(fake.said(`/actions/runs/${ended.workflowRunId}`), 0);
});

test("a run GitHub does not know is failed after seven days, and another error waits", { skip }, async () => {
  const young = await seeded({ workflow: true, age: 6 * DAY });
  const old = await seeded({ workflow: true, age: 8 * DAY });
  const broken = await seeded({ workflow: true, age: 2 * DAY });
  const gone = await seeded({ workflow: true, age: 8 * DAY });
  await db!.pg.query("UPDATE github_installations SET deleted_at = now() WHERE user_id = $1", [gone.user.id]);
  await world((id) => ({ http: id === broken.workflowRunId ? 500 : 404 })).close();
  assert.deepEqual(await read(young), ["RUNNING", null, "RESERVED", false, 0]);
  assert.deepEqual(await read(broken), ["RUNNING", null, "RESERVED", false, 0]);
  assert.deepEqual(await read(old), ["FAILED", "workflow run not found", "RELEASED", true, 0]);
  assert.deepEqual(await read(gone), ["FAILED", "workflow run not found", "RELEASED", true, 0]);
});

test("a finished run GitHub forgot loses its hold and keeps its result and the repository secret", { skip }, async () => {
  const run = await seeded({ workflow: true, state: "VERIFIED", age: 8 * DAY });
  const fake = world(() => ({ http: 404 }));
  await fake.close();
  assert.deepEqual(await read(run), ["VERIFIED", null, "RELEASED", true, 0]);
  assert.equal(fake.said("/actions/secrets/"), 0);
});

test("one pass takes the twenty oldest runs", { skip }, async () => {
  const made: Array<Seeded> = [];
  await Array.from({ length: 21 }, (_, at) => at).reduce(
    async (before_, at) => { await before_; made.push(await seeded({ hold: null, age: (30 - at) * HOUR })); }, Promise.resolve());
  await world().close();
  const states = await Promise.all(made.map(async (run) => (await read(run))[0]));
  assert.deepEqual(states, [...Array.from({ length: 20 }, () => "FAILED"), "RUNNING"]);
});

/** The webhook for a run, as GitHub sends it. */
const report = async (run: Seeded, deps: ReturnType<typeof world>["deps"]) => {
  const payload = JSON.stringify({
    action: "completed",
    workflow_run: { id: run.workflowRunId, conclusion: "success", head_sha: "abc", pull_requests: [] },
    repository: { full_name: "ada/close" },
  });
  return db!.call(run.user, "POST", "/webhooks/github", JSON.parse(payload), deps, {
    env: ENV,
    headers: { "x-github-event": "workflow_run", "x-hub-signature-256": `sha256=${await hmacSha256Hex("hook", new TextEncoder().encode(payload))}` },
  });
};

test("the job and the webhook at the same moment write one evidence", { skip }, async () => {
  const run = await seeded({ workflow: true });
  const fake = world(() => ({ status: "completed", conclusion: "success" }));
  const [, answer] = await Promise.all([fake.close(), report(run, fake.deps)]);
  assert.equal(answer.status, 202);
  assert.deepEqual(await read(run), ["VERIFIED", null, "RELEASED", true, 1]);
});

test("a second report without the artifact leaves an ended hold and its key for the charge", { skip }, async () => {
  const run = await seeded({ workflow: true, state: "VERIFIED", hold: "ended" });
  const fake = world();
  assert.equal((await report(run, fake.deps)).status, 202);
  assert.deepEqual((await read(run)).slice(2, 4), ["RESERVED", false]);
  assert.equal(fake.said("DELETE https://openrouter.ai"), 0);
});

const installationOf = async (run: Seeded) => Number((await rows("SELECT installation_id::text AS id FROM github_installations WHERE user_id = $1", [run.user.id]))[0].id);

test("a run whose token GitHub refuses is given up after seven days, and a younger one holds up no other", { skip }, async () => {
  const old = await seeded({ workflow: true, age: 8 * DAY });
  const young = await seeded({ workflow: true, age: DAY });
  const after_ = await seeded({ workflow: true, age: 2 * HOUR });
  await world(undefined, "", [await installationOf(old), await installationOf(young)]).close();
  assert.deepEqual(await read(old), ["FAILED", "workflow run not found", "RELEASED", true, 0]);
  assert.deepEqual(await read(young), ["RUNNING", null, "RESERVED", false, 0]);
  assert.deepEqual(await read(after_), ["FAILED", "failure", "RELEASED", true, 0]);
});

for (const [name, newer] of [["keeps the secret a newer run of the repository uses", true], ["deletes the secret when no other run is going", false]] as const) {
  test(`the end of a run ${name}, from the job and from the webhook`, { skip }, async () => {
    const byJob = await seeded({ workflow: true });
    const byHook = await seeded({ workflow: true, age: 60_000 });
    await db!.pg.query("UPDATE cli_runs SET state = 'VERIFIED' WHERE id = $1", [byHook.id]);
    // Young, so the job leaves it alone.
    if (newer) {await seeded({ age: 60_000, hold: null });}
    const job = world();
    await job.close();
    const hook = world();
    assert.equal((await report(byHook, hook.deps)).status, 202);
    assert.equal(job.said("/actions/secrets/"), newer ? 0 : 1);
    assert.equal(hook.said("/actions/secrets/"), newer ? 0 : 1);
    const failed = await rows("SELECT secret_delete_failed FROM cli_runs WHERE id = ANY($1::uuid[])", [[byJob.id, byHook.id]]);
    assert.ok(failed.every((row) => row.secret_delete_failed !== true));
  });
}
