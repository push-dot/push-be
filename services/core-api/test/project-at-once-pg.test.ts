// Two requests at the same moment on project runs, on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { hmacSha256Hex } from "../src/crypto.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";
import { whileHeld } from "../test-support/held.ts";
import { livePg } from "./parity/pg.ts";
import type { LivePg } from "./parity/pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
let other: LivePg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_); other = await livePg(URL_);} });
after(async () => {
  // Projects and runs hold their users; take them out first.
  for (const table of ["project_evidence", "cli_runs", "approvals", "project_blueprints"]) {
    await db?.pg.query(`DELETE FROM ${table} WHERE user_id = ANY($1::uuid[])`, [made]);
  }
  await db?.close();
  await other?.close();
});

const made: Array<string> = [];
const rows = async (sql: string, params: Array<unknown>) => (await db!.pg.query(sql, params)).rows;

const person = async (): Promise<Person> => {
  const user = await db!.person("FREE");
  made.push(user.id);
  return user;
};

const blueprint = async (user: Person, graph: boolean): Promise<string> => {
  const id = crypto.randomUUID();
  await db!.pg.query("INSERT INTO project_blueprints (id, user_id, title, state, source) VALUES ($1::uuid, $2::uuid, 't', 'IN_PROGRESS', $3)", [id, user.id, graph ? "GRAPH" : "GAP"]);
  if (graph) {await db!.pg.query("UPDATE project_blueprints SET access_path = 'BYOK', repo_full_name = 'o/r' WHERE id = $1::uuid", [id]);}
  return id;
};

const approved = async (user: Person, kind: string, target: string, applicationId: string | null = null): Promise<string> => {
  const id = crypto.randomUUID();
  await db!.pg.query(
    "INSERT INTO approvals (id, user_id, kind, target_id, application_id, payload_hash, status) VALUES ($1::uuid, $2::uuid, $3, $4::uuid, $5::uuid, 'h', 'APPROVED')",
    [id, user.id, kind, target, applicationId]);
  return id;
};

const statusOf = async (approvalId: string): Promise<string> => String((await rows("SELECT status FROM approvals WHERE id = $1::uuid", [approvalId]))[0].status);

const edit = (runId: string) => (q: LivePg["query"]) => q("UPDATE cli_runs SET revision = revision + 1 WHERE id = $1::uuid", [runId]);

test("the same workflow result delivered twice at once records one evidence", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await person();
  const project = await blueprint(user, true);
  const [runId, workflowRunId] = [crypto.randomUUID(), Math.floor(Math.random() * 1e12)];
  await db.pg.query(
    "INSERT INTO cli_runs (id, user_id, project_id, provider, prompt, payload_hash, state, runner, repo_full_name, workflow_run_id) VALUES ($1::uuid, $2::uuid, $3::uuid, 'PUSH', 'p', 'h', 'VERIFIED', 'GITHUB_ACTIONS', 'o/r', $4)",
    [runId, user.id, project, workflowRunId]);
  const payload = { action: "completed", workflow_run: { id: workflowRunId, conclusion: "success", head_sha: "abc" }, repository: { full_name: "o/r" } };
  const signature = "sha256=" + await hmacSha256Hex("secret", new TextEncoder().encode(JSON.stringify(payload)));
  const deliver = () => db!.call(user, "POST", "/webhooks/github", payload, {},
    { env: { GITHUB_APP_WEBHOOK_SECRET: "secret" }, headers: { "x-github-event": "workflow_run", "x-hub-signature-256": signature } });

  // Both deliveries stop where the evidence row checks its project.
  const answers = await whileHeld(other!, (q) => q("SELECT 1 FROM project_blueprints WHERE id = $1::uuid FOR UPDATE", [project]), [deliver, deliver]);

  assert.ok(answers.every((answer) => answer.status < 300), JSON.stringify(answers.map((answer) => answer.error)));
  assert.equal((await rows("SELECT id FROM project_evidence WHERE run_id = $1::uuid", [runId])).length, 1);
});

test("a change of a device run during its start refuses the start and keeps the approval", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await person();
  const project = await blueprint(user, false);
  const [job, application, runId] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  await db.pg.query("INSERT INTO jobs (id, user_id, company, title, source_kind, source_text) VALUES ($1::uuid, $2::uuid, 'c', 't', 'TEXT', '')", [job, user.id]);
  await db.pg.query("INSERT INTO applications (id, user_id, job_id, company, title, stage) VALUES ($1::uuid, $2::uuid, $3::uuid, 'c', 't', 'PREPARING')", [application, user.id, job]);
  await db.pg.query(
    "INSERT INTO cli_runs (id, user_id, project_id, application_id, provider, working_directory, executable, prompt, payload_hash, state) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'CODEX', '/w', 'codex', 'p', 'h', 'APPROVAL_REQUIRED')",
    [runId, user.id, project, application]);
  const approval = await approved(user, "CLI_EXECUTE", runId, application);

  const [answer] = await whileHeld(other!, edit(runId),
    [() => db!.call(user, "POST", `/projects/${project}/runs/${runId}/start`, { expectedRevision: 1, approvalId: approval, detectedVersion: "1", deviceId: "d" })]);

  assert.equal(answer.status, 409, JSON.stringify(answer.error));
  assert.equal(await statusOf(approval), "APPROVED");
});
