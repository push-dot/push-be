// A published Code project returns as a career evidence draft, on a migrated Postgres (BILLING_PG_URL).
// The card is written the way the AI harness writes one: an approvals row plus a finished chat job
// whose 'choice' event the bot transcript query reads.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import type { Row } from "../src/db.ts";
import { transferState } from "../../code-api/src/transfer.ts";
import { asJsonObject } from "../src/json.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";
import { everyOrder } from "../test-support/orders.ts";
import type { Side } from "../test-support/orders.ts";
import { stopBefore } from "../test-support/stop.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";
const SECRET = "code-evidence-pg-secret";
const TITLE = "프로젝트를 경력에 넣을까요?";
const OPTIONS = [
  { id: "add", label: "넣기" },
  { id: "edit", label: "고치기" },
  { id: "skip", label: "안 넣기" },
];

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const rows = async (sql: string, params: Array<unknown>): Promise<Array<Row>> => (await db!.pg.query(sql, params)).rows;
const count = async (sql: string, params: Array<unknown>): Promise<number> => Number((await rows(sql, params))[0].n);

const botWithThread = async (user: Person): Promise<{ bot: string; thread: string }> => {
  const created = await db!.call(user, "POST", "/bots", { postingId: await db!.posting("모아페이") });
  assert.ok(created.status === 200 || created.status === 201);
  const thread = crypto.randomUUID();
  await rows("INSERT INTO conversations (id, user_id, title, bot_id) VALUES ($1::uuid, $2::uuid, $3, $4::uuid)",
    [thread, user.id, "모아페이", created.data.id]);
  return { bot: String(created.data.id), thread };
};

const codeSession = async (user: Person, conversationId: string, title = "로그인 고치기"): Promise<string> => {
  const id = crypto.randomUUID();
  await rows(
    `INSERT INTO code.code_sessions (id, owner_user_id, title, status, repo_full_name, conversation_id)
     VALUES ($1::uuid, $2::uuid, $3, 'completed', 'ada/app', $4::uuid)`,
    [id, user.id, title, conversationId]);
  return id;
};

const draftBody = (user: Person, sessionId: string, publishId = crypto.randomUUID()) => ({
  userId: user.id,
  sessionId,
  publishId,
  repo: "ada/app",
  prUrl: "https://github.com/ada/app/pull/7",
  title: "Add tests",
  summary: "Added the test.",
  files: ["src/a.ts", "src/b.ts"],
});

const publish = async (user: Person, sessionId: string, body: unknown) => db!.call(
  user, "POST", `/internal/code-sessions/${sessionId}/published`, body, {},
  { env: { INTERNAL_API_SECRET: SECRET }, headers: { "x-push-internal-secret": SECRET, "x-push-act-as": user.id } },
);

const openDraft = async (user: Person): Promise<{ bot: string; thread: string; evidenceId: string; approvalId: string; body: ReturnType<typeof draftBody> }> => {
  const { bot, thread } = await botWithThread(user);
  const sessionId = await codeSession(user, thread);
  const body = draftBody(user, sessionId);
  const res = await publish(user, sessionId, body);
  assert.equal(res.status, 201);
  return { bot, thread, evidenceId: String(res.data.evidenceId), approvalId: String(res.data.approvalId), body };
};

const card = async (id: string): Promise<Row> =>
  (await rows("SELECT status, option_id FROM approvals WHERE id = $1::uuid", [id]))[0];

test("a published project creates one PENDING PROJECT evidence and one bot card; a second call is idempotent", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const { thread, evidenceId, approvalId, body } = await openDraft(user);

  const evidence = (await rows(
    "SELECT kind, title, source_text, source_url, verification_status, provenance FROM career_evidence WHERE id = $1::uuid",
    [evidenceId]))[0];
  assert.deepEqual(
    [evidence.kind, evidence.title, evidence.source_url, evidence.verification_status],
    ["PROJECT", "Add tests", "https://github.com/ada/app/pull/7", "PENDING"],
  );
  assert.deepEqual(evidence.provenance, {
    codeSessionId: body.sessionId, publishId: body.publishId, repo: "ada/app", prUrl: "https://github.com/ada/app/pull/7",
  });
  assert.match(String(evidence.source_text), /Added the test\./);
  assert.match(String(evidence.source_text), /ada\/app/);
  assert.match(String(evidence.source_text), /2/);
  assert.deepEqual(String(evidence.source_text).split("\n"), [
    "Added the test.",
    "저장소: ada/app",
    "PR: https://github.com/ada/app/pull/7",
    "바뀐 파일 2개: src/a.ts, src/b.ts",
  ]);

  const approval = (await rows(
    "SELECT kind, status, conversation_id, title, options, tool_args, job_id FROM approvals WHERE id = $1::uuid",
    [approvalId]))[0];
  assert.deepEqual(
    [approval.kind, approval.status, approval.conversation_id, approval.title, approval.job_id],
    ["EVIDENCE_DRAFT", "PENDING", thread, TITLE, null],
  );
  assert.deepEqual(approval.options, OPTIONS);
  assert.deepEqual(approval.tool_args, { evidenceId, summary: evidence.source_text });

  const jobs = await rows("SELECT id, status FROM chat_jobs WHERE conversation_id = $1::uuid", [thread]);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].status, "DONE");
  const events = await rows("SELECT type, payload FROM chat_events WHERE job_id = $1::uuid", [jobs[0].id]);
  assert.deepEqual(events, [{
    type: "choice",
    payload: {
      type: "choice", id: approvalId, kind: "EVIDENCE_DRAFT", title: TITLE, options: OPTIONS, evidenceId, summary: evidence.source_text,
    },
  }]);

  const transcriptJobs = await rows(
    `SELECT j.id, j.status, j.created_at, j.payload->'resume' AS resume FROM chat_jobs j
     WHERE j.conversation_id = $1::uuid AND ($2::boolean OR j.user_id = $3::uuid)
     ORDER BY j.created_at DESC, j.id DESC LIMIT $4`,
    [thread, false, user.id, 31]);
  assert.equal(transcriptJobs.length, 1);
  const transcriptEvents = await rows(
    "SELECT id, job_id, type, payload, created_at FROM chat_events WHERE job_id = ANY($1::uuid[]) ORDER BY id",
    [transcriptJobs.map((job) => job.id)]);
  assert.equal(transcriptEvents.length, 1);
  const cards = await rows(
    `SELECT a.id, a.option_id, a.created_at AS opened_at,
       CASE WHEN a.status = 'PENDING' AND a.expires_at <= now() THEN 'EXPIRED' ELSE a.status END AS status
     FROM approvals a WHERE a.conversation_id = $1::uuid AND a.id = ANY($2::uuid[])`,
    [thread, [approvalId]]);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].status, "PENDING");

  const second = await publish(user, body.sessionId, body);
  assert.equal(second.status, 200);
  assert.deepEqual(second.data, { evidenceId, approvalId });
  assert.equal(await count("SELECT count(*)::int AS n FROM career_evidence WHERE user_id = $1::uuid", [user.id]), 1);
  assert.equal(await count("SELECT count(*)::int AS n FROM approvals WHERE conversation_id = $1::uuid", [thread]), 1);
  assert.equal(await count("SELECT count(*)::int AS n FROM chat_jobs WHERE conversation_id = $1::uuid", [thread]), 1);
});

test("a session outside a bot thread gets the evidence and no card", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const conversation = crypto.randomUUID();
  await rows("INSERT INTO conversations (id, user_id, title) VALUES ($1::uuid, $2::uuid, 'code')", [conversation, user.id]);
  const sessionId = await codeSession(user, conversation);
  const res = await publish(user, sessionId, draftBody(user, sessionId));
  assert.equal(res.status, 201);
  assert.equal(res.data.approvalId, null);
  assert.equal(await count("SELECT count(*)::int AS n FROM career_evidence WHERE user_id = $1::uuid", [user.id]), 1);
  assert.equal(await count("SELECT count(*)::int AS n FROM approvals WHERE conversation_id = $1::uuid", [conversation]), 0);
  assert.equal(await count("SELECT count(*)::int AS n FROM chat_jobs WHERE conversation_id = $1::uuid", [conversation]), 0);
});

test("a session owned by someone else is 404, and a body userId mismatch is 403", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const owner = await db.person("PRO");
  const other = await db.person("PRO");
  const { thread } = await botWithThread(owner);
  const sessionId = await codeSession(owner, thread);
  const body = draftBody(owner, sessionId);

  const missing = await publish(other, sessionId, { ...body, userId: other.id });
  assert.equal(missing.status, 404);
  const mismatch = await publish(other, sessionId, body);
  assert.equal(mismatch.status, 403);
});

test("add keeps the evidence as USER_PROVIDED and queues one resume turn", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const { thread, evidenceId, approvalId } = await openDraft(user);
  const before = await count("SELECT count(*)::int AS n FROM chat_jobs WHERE conversation_id = $1::uuid", [thread]);

  const answered = await db.call(
    user, "POST", `/conversations/${thread}/approvals/${approvalId}`, { optionId: "add" },
    { fetch: async () => new Response("{}") },
    { env: { AI_ORIGIN: "https://ai.example.test" } },
  );
  assert.equal(answered.status, 202);
  assert.deepEqual(
    { id: answered.data.id, status: answered.data.status, optionId: answered.data.optionId },
    { id: approvalId, status: "APPROVED", optionId: "add" },
  );
  assert.match(String(answered.data.jobId), /^[0-9a-f-]{36}$/);
  assert.equal((await rows("SELECT verification_status FROM career_evidence WHERE id = $1::uuid", [evidenceId]))[0].verification_status, "USER_PROVIDED");
  assert.deepEqual(await card(approvalId), { status: "APPROVED", option_id: "add" });
  assert.equal(await count("SELECT count(*)::int AS n FROM chat_jobs WHERE conversation_id = $1::uuid", [thread]), before + 1);
  const job = (await rows("SELECT payload FROM chat_jobs WHERE id = $1::uuid", [String(answered.data.jobId)]))[0];
  assert.deepEqual(asJsonObject(job.payload).resume, { approvalId, optionId: "add" });
});

test("skip deletes the still-PENDING evidence and edit leaves it for the editor", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const skipped = await openDraft(user);
  const skipBefore = await count("SELECT count(*)::int AS n FROM chat_jobs WHERE conversation_id = $1::uuid", [skipped.thread]);
  const skip = await db.call(user, "POST", `/bots/${skipped.bot}/approvals/${skipped.approvalId}`, { optionId: "skip" });
  assert.equal(skip.status, 200);
  assert.deepEqual(skip.data, { id: skipped.approvalId, status: "APPROVED", optionId: "skip" });
  assert.equal(await count("SELECT count(*)::int AS n FROM career_evidence WHERE id = $1::uuid", [skipped.evidenceId]), 0);
  assert.deepEqual(await card(skipped.approvalId), { status: "APPROVED", option_id: "skip" });
  assert.equal(await count("SELECT count(*)::int AS n FROM chat_jobs WHERE conversation_id = $1::uuid", [skipped.thread]), skipBefore);

  const editedUser = await db.person("PRO");
  const edited = await openDraft(editedUser);
  const editBefore = await count("SELECT count(*)::int AS n FROM chat_jobs WHERE conversation_id = $1::uuid", [edited.thread]);
  const edit = await db.call(editedUser, "POST", `/bots/${edited.bot}/approvals/${edited.approvalId}`, { optionId: "edit" });
  assert.equal(edit.status, 200);
  assert.deepEqual(edit.data, { id: edited.approvalId, status: "APPROVED", optionId: "edit" });
  assert.equal((await rows("SELECT verification_status FROM career_evidence WHERE id = $1::uuid", [edited.evidenceId]))[0].verification_status, "PENDING");
  assert.deepEqual(await card(edited.approvalId), { status: "APPROVED", option_id: "edit" });
  assert.equal(await count("SELECT count(*)::int AS n FROM chat_jobs WHERE conversation_id = $1::uuid", [edited.thread]), editBefore);
});

test("answering add twice is 409 and queues only one resume turn", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const { thread, approvalId } = await openDraft(user);
  const before = await count("SELECT count(*)::int AS n FROM chat_jobs WHERE conversation_id = $1::uuid", [thread]);
  const answer = () => db!.call(
    user, "POST", `/conversations/${thread}/approvals/${approvalId}`, { optionId: "add" },
    { fetch: async () => new Response("{}") },
    { env: { AI_ORIGIN: "https://ai.example.test" } },
  );

  assert.equal((await answer()).status, 202);
  const second = await answer();
  assert.equal(second.status, 409);
  assert.equal(second.error?.code, "APPROVAL_ALREADY_RESOLVED");
  assert.equal(await count("SELECT count(*)::int AS n FROM chat_jobs WHERE conversation_id = $1::uuid", [thread]), before + 1);
});

test("a new message does not auto-reject the EVIDENCE_DRAFT card", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const { thread, approvalId } = await openDraft(user);
  const sent = await db.call(
    user, "POST", `/conversations/${thread}/messages`, { text: "안녕" },
    { fetch: async () => new Response("{}") },
    { env: { AI_ORIGIN: "https://ai.example.test" } },
  );
  assert.equal(sent.status, 202);
  assert.deepEqual(await card(approvalId), { status: "PENDING", option_id: null });
});
test("Code reads the stored AI transfer agreement", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const state = async () => transferState(rows, user.id);
  await rows("DELETE FROM user_consents WHERE user_id = $1::uuid", [user.id]);
  assert.deepEqual(await state(), { agreed: false, needs: null });
  await rows("INSERT INTO user_consents (user_id, ai_transfer_at, ai_transfer_version) VALUES ($1::uuid, now(), '1.0')", [user.id]);
  assert.deepEqual(await state(), { agreed: true, needs: "2.0" });
  await rows("UPDATE user_consents SET ai_transfer_version = '2.0' WHERE user_id = $1::uuid", [user.id]);
  assert.deepEqual(await state(), { agreed: true, needs: null });
});

for (const [optionId, marker, status, kept, resumes] of [
  ["add", "INSERT INTO chat_jobs", 202, ["USER_PROVIDED"], 1],
  ["skip", "DELETE FROM career_evidence", 200, [], 0],
] as const) {
  test(`a stop after the ${optionId} answer leaves the card and the draft as they were`, async (t) => {
    if (!db) {return t.skip(SKIP);}
    const user = await db.person("PRO");
    const { thread, approvalId } = await openDraft(user);
    const jobs = () => count("SELECT count(*)::int AS n FROM chat_jobs WHERE conversation_id = $1::uuid", [thread]);
    const drafts = async () => (await rows("SELECT verification_status FROM career_evidence WHERE user_id = $1::uuid", [user.id])).map((row) => row.verification_status);
    const before = await jobs();
    const answer = (extra: Parameters<BotsPg["call"]>[4]) => db!.call(
      user, "POST", `/conversations/${thread}/approvals/${approvalId}`, { optionId },
      { fetch: async () => new Response("{}"), ...extra }, { env: { AI_ORIGIN: "https://ai.example.test" } },
    );

    assert.equal((await answer({ ...stopBefore(marker, db.queryAs(user), db.pg.transaction!), capture: () => {} })).status, 500);
    assert.deepEqual([(await card(approvalId)).status, await drafts(), await jobs()], ["PENDING", ["PENDING"], before]);
    assert.equal((await answer({})).status, status);
    assert.deepEqual([(await card(approvalId)).status, await drafts(), await jobs()], ["APPROVED", kept, before + resumes]);
  });
}

test("two notices of one publish at the same moment make one draft and one card", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const prepare = async () => {
    const user = await db!.person("PRO");
    const { thread } = await botWithThread(user);
    const sessionId = await codeSession(user, thread);
    return { user, thread, sessionId, body: draftBody(user, sessionId) };
  };
  const notice = (made: Awaited<ReturnType<typeof prepare>>, on: Side) => db!.call(
    made.user, "POST", `/internal/code-sessions/${made.sessionId}/published`, made.body,
    { ...on.deps, query: on.wrap(db!.queryAs(made.user)) },
    { env: { INTERNAL_API_SECRET: SECRET }, headers: { "x-push-internal-secret": SECRET, "x-push-act-as": made.user.id } },
  );
  const orders = await everyOrder(db.pg, prepare, notice, notice);
  assert.ok(orders.length > 3);
  for (const { at, statement, held, free, errors, made } of orders) {
    const line = `held before ${at} "${statement}": ${held.status} and ${free.status}; server: ${errors.join(" | ") || "no error"}`;
    assert.deepEqual([held.status, free.status].sort((a, b) => a - b), [200, 201], line);
    assert.deepEqual(held.data, free.data, line);
    assert.equal(await count("SELECT count(*)::int AS n FROM career_evidence WHERE user_id = $1::uuid", [made.user.id]), 1, line);
    assert.equal(await count("SELECT count(*)::int AS n FROM approvals WHERE conversation_id = $1::uuid", [made.thread]), 1, line);
  }
});
