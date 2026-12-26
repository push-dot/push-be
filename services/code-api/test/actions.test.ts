import assert from "node:assert/strict";
import { test } from "node:test";

import type { ActionDraft } from "../src/actions.ts";
import { handle } from "../src/handler.ts";
import type { CodeDeps } from "../src/handler.ts";
import type { JsonObject } from "../src/http.ts";
import { MemoryNonceStore } from "../src/nonce.ts";
import type { AgentRunner, Proposal, RunInput, RunOutcome, RunnerEvent } from "../src/runner.ts";
import { SessionRuntime, localHost } from "../src/session.ts";
import type { ToolEnv } from "../src/session-values.ts";
import { MemoryStore } from "../src/store.ts";
import type { CodeEnv } from "../src/types.ts";
import { NOW, SECRET, USER, signedRequest } from "./sign.ts";

const STRANGER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
/** Anything shaped like a GitHub token. Core never hands one to code-api for an action, so none may show up. */
const TOKEN_SHAPE = /gh[pousr]_[A-Za-z0-9]{8,}/;

/** Proposes the drafts it is given, as the container runner does with what push-action wrote. */
class ProposingRunner implements AgentRunner {
  drafts: Array<ActionDraft> = [];
  readonly proposals: Array<Proposal> = [];

  async run(input: RunInput, emit: (event: RunnerEvent) => Promise<void>): Promise<RunOutcome> {
    for (const draft of this.drafts) {
      if (input.proposeAction) {this.proposals.push(await input.proposeAction(draft));}
    }
    await emit({ kind: "done", payload: { summary: "ok" } });
    return "completed";
  }
}

interface CoreCall {
  path: string;
  body: JsonObject;
  actAs: string;
}

/** core-api's internal code-actions routes, as the CORE binding answers them. */
class FakeCore {
  readonly calls: Array<CoreCall> = [];
  mergeable = "clean";
  /** Error answers by route: merge, issue, comment, pull-state. */
  errors: Record<string, { status: number; code: string; message: string }> = {};
  as: "user" | "app" = "app";

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    const body: JsonObject = await request.json();
    this.calls.push({ path, body, actAs: request.headers.get("x-push-act-as") ?? "" });
    const op = path.split("/").pop() ?? "";
    const error = this.errors[op];
    if (error) {return Response.json({ error: { code: error.code, message: error.message } }, { status: error.status });}
    if (op === "pull-state") {
      return Response.json({ data: { number: body.number, url: `https://github.com/push/app/pull/${String(body.number)}`, state: "open", mergeable: this.mergeable, checks: { state: "success", passed: 2, failed: 0, pending: 0 } } });
    }
    if (op === "merge") {return Response.json({ data: { url: "https://github.com/push/app/pull/7", number: 7, sha: "merged1", as: this.as } });}
    if (op === "issue") {return Response.json({ data: { url: "https://github.com/push/app/issues/13", number: 13, as: this.as } }, { status: 201 });}
    if (op === "comment") {
      return Response.json({ data: { url: "https://github.com/push/app/pull/7#issuecomment-456", number: body.number, commentId: 456, as: this.as } }, { status: 201 });
    }
    return Response.json({ error: { code: "NOT_FOUND", message: "nope" } }, { status: 404 });
  }
}

interface Envelope {
  data?: JsonObject & Array<JsonObject>;
  error?: { code: string; message: string };
}

async function setup(prUrl: string | null = "https://github.com/push/app/pull/7") {
  const store = new MemoryStore();
  const core = new FakeCore();
  const runner = new ProposingRunner();
  const tools: ToolEnv = { secret: "core-secret", origin: "", binding: { fetch: (request) => core.fetch(request) }, fetchImpl: fetch, nowMs: () => NOW.getTime() };
  const runs: Array<Promise<unknown>> = [];
  const runtime = new SessionRuntime(store, runner, () => NOW, tools, (promise) => { runs.push(promise); });
  const deps: CodeDeps = { store, termsOf: async () => "1.4", transferOf: async () => ({ agreed: true, needs: null }), keyStateOf: async () => null, host: localHost(runtime), now: () => NOW, nowMs: () => NOW.getTime(), nonces: new MemoryNonceStore(), tools };
  const env: CodeEnv = { CODE_HMAC_SECRET: SECRET, CODE_ENABLED: "true" };
  const seen: Array<string> = [];
  const call = async (method: string, path: string, body = "", extra: { key?: string; userId?: string } = {}) => {
    const res = await handle(await signedRequest(method, path, body, extra), env, deps);
    const text = await res.text();
    seen.push(text);
    const json: Envelope = JSON.parse(text);
    return { status: res.status, json };
  };
  const id = crypto.randomUUID();
  await store.insertSession({ id, ownerUserId: USER, title: "t", repoFullName: "push/app", conversationId: null, approvalId: null, botId: null, model: null, idempotencyKey: null, at: NOW.toISOString() });
  if (prUrl) {await store.setPrUrl(id, prUrl, NOW.toISOString());}
  /** One run that proposes these drafts. */
  const propose = async (drafts: Array<ActionDraft>, sent: JsonObject = {}): Promise<Array<Proposal>> => {
    runner.drafts = drafts;
    const before = runner.proposals.length;
    await runtime.fetch(new Request("https://code-session/start", {
      method: "POST", headers: { "x-push-act-as": USER, "x-code-session": id, "content-type": "application/json" }, body: JSON.stringify({ text: "go", ...sent }),
    }));
    await Promise.all(runs.splice(0));
    return runner.proposals.slice(before);
  };
  const base = `/api/v1/code/sessions/${id}/actions`;
  /** Nothing on the wire, in the store's events or in the console looks like a token. */
  const clean = async () => {
    const events = await store.eventsAfter(id, 0);
    assert.ok(!seen.some((text) => TOKEN_SHAPE.test(text)), "a token reached a response");
    assert.ok(!events.some((event) => TOKEN_SHAPE.test(JSON.stringify(event.payload))), "a token reached an event");
  };
  return { store, core, id, base, call, propose, clean };
}

const created = (proposal: Proposal | undefined) => {
  assert.ok(proposal && "action" in proposal, `refused: ${JSON.stringify(proposal)}`);
  return { id: proposal.action.id, created: proposal.created };
};

test("a run's proposals become pending actions; repeats collapse; GET lists them newest first and refreshes pending merges", async () => {
  const api = await setup();
  const proposals = await api.propose([
    { type: "merge", title: "Rename the flag", body: null, target: null },
    { type: "issue", title: "Flaky test", body: "Seen twice.", target: null },
    { type: "comment", title: null, body: "Ready for review.", target: null },
    { type: "comment", title: null, body: "Fixed in #7", target: { kind: "issue", number: 3 } },
    { type: "issue", title: "Flaky test", body: "Different body, same title.", target: null },
    { type: "comment", title: "ignored", body: "Ready for review.", target: { kind: "pull_request", number: 7 } },
  ]);
  const [merge, issue, comment, onIssue, repeatIssue, repeatComment] = proposals.map(created);
  assert.deepEqual([merge, issue, comment, onIssue].map((item) => item?.created), [true, true, true, true]);
  assert.deepEqual(repeatIssue, { id: issue?.id, created: false });
  assert.deepEqual(repeatComment, { id: comment?.id, created: false });
  assert.deepEqual(api.core.calls.map((item) => item.path), [`/api/v1/internal/code-actions/${api.id}/pull-state`], "proposing reads, never writes");

  const listed = await api.call("GET", api.base);
  assert.equal(listed.status, 200);
  const list = listed.json.data ?? [];
  assert.deepEqual(list.map((item) => item.id), [onIssue?.id, comment?.id, issue?.id, merge?.id]);
  assert.deepEqual(list[3], {
    id: merge?.id, type: "merge", status: "PENDING", repo: "push/app",
    target: { kind: "pull_request", number: 7, url: "https://github.com/push/app/pull/7" },
    title: "Rename the flag", body: null,
    merge: { pr: { number: 7, url: "https://github.com/push/app/pull/7" }, method: "squash", mergeable: "clean", checks: { state: "success", passed: 2, failed: 0, pending: 0 } },
    result: null, actedAs: null, error: null, createdAt: NOW.toISOString(), decidedAt: null,
  });
  assert.deepEqual(list[2]?.target, { kind: "repo", number: null, url: null });
  assert.equal(list[1]?.title, null);
  assert.deepEqual(list[0]?.target, { kind: "issue", number: 3, url: "https://github.com/push/app/issues/3" });

  api.core.mergeable = "blocked";
  const refreshed = await api.call("GET", `${api.base}?status=PENDING`);
  assert.deepEqual(refreshed.json.data?.[3]?.merge, {
    pr: { number: 7, url: "https://github.com/push/app/pull/7" }, method: "squash", mergeable: "blocked", checks: { state: "success", passed: 2, failed: 0, pending: 0 },
  });
  const stored = await api.store.getAction(api.id, merge?.id ?? "");
  assert.equal(stored?.merge?.mergeable, "clean", "the proposal keeps the state it was made with");
  const done = await api.call("GET", `${api.base}?status=DONE`);
  assert.deepEqual(done.json.data, []);
  const bad = await api.call("GET", `${api.base}?status=nope`);
  assert.equal(bad.status, 400);
  await api.clean();
});

test("a merge, an issue and a comment wait for the user in every access mode", async () => {
  for (const accessMode of ["ALWAYS_ASK", "AUTO", "BYPASS", "READ_ONLY"]) {
    const api = await setup();
    await api.propose([
      { type: "merge", title: "Rename the flag", body: null, target: null },
      { type: "issue", title: "Flaky test", body: "Seen twice.", target: null },
      { type: "comment", title: null, body: "Ready for review.", target: null },
    ], { accessMode, access_mode: accessMode });
    const listed = await api.call("GET", `${api.base}?status=PENDING`);
    assert.equal(listed.json.data?.length, 3, accessMode);
    assert.deepEqual(api.core.calls.map((item) => item.path.split("/").pop()).filter((op) => op !== "pull-state"), [], accessMode);
  }
});

test("proposals that cannot be actions are refused: merge without the session's pull request, a comment without text", async () => {
  const api = await setup(null);
  const proposals = await api.propose([
    { type: "merge", title: null, body: null, target: null },
    { type: "comment", title: null, body: "hi", target: null },
    { type: "issue", title: "  ", body: "x", target: null },
    { type: "comment", title: null, body: " ", target: { kind: "issue", number: 2 } },
  ]);
  assert.deepEqual(proposals, [{ refused: "PR_NOT_FROM_SESSION" }, { refused: "TARGET_REQUIRED" }, { refused: "TITLE_REQUIRED" }, { refused: "BODY_REQUIRED" }]);
  const other = await setup();
  assert.deepEqual(await other.propose([{ type: "merge", title: null, body: null, target: { kind: "pull_request", number: 8 } }]), [{ refused: "PR_NOT_FROM_SESSION" }]);
  other.core.errors["pull-state"] = { status: 409, code: "GITHUB_NOT_CONNECTED", message: "connect GitHub first" };
  assert.deepEqual(await other.propose([{ type: "merge", title: null, body: null, target: null }]), [{ refused: "GITHUB_NOT_CONNECTED" }]);
  assert.deepEqual((await other.call("GET", other.base)).json.data, []);
});

test("approve runs each action once through core and records the result and who acted", async () => {
  const api = await setup();
  const [merge, issue, comment] = (await api.propose([
    { type: "merge", title: "Rename the flag", body: "Squashed.", target: null },
    { type: "issue", title: "Flaky test", body: "Seen twice.", target: null },
    { type: "comment", title: null, body: "Ready.", target: null },
  ])).map(created);
  api.core.calls.length = 0;

  const noKey = await api.call("POST", `${api.base}/${issue?.id}/approve`, "{}");
  assert.equal(noKey.status, 400);

  const issued = await api.call("POST", `${api.base}/${issue?.id}/approve`, "{}", { key: "a-1" });
  assert.equal(issued.status, 200);
  assert.equal(issued.json.data?.status, "DONE");
  assert.deepEqual(issued.json.data?.result, { url: "https://github.com/push/app/issues/13", number: 13, sha: null, commentId: null });
  assert.equal(issued.json.data?.actedAs, "app");
  assert.equal(issued.json.data?.decidedAt, NOW.toISOString());

  api.core.as = "user";
  const merged = await api.call("POST", `${api.base}/${merge?.id}/approve`, "{}", { key: "a-2" });
  assert.deepEqual(merged.json.data?.result, { url: "https://github.com/push/app/pull/7", number: 7, sha: "merged1", commentId: null });
  assert.equal(merged.json.data?.actedAs, "user");
  const commented = await api.call("POST", `${api.base}/${comment?.id}/approve`, "{}", { key: "a-3" });
  assert.deepEqual(commented.json.data?.result, { url: "https://github.com/push/app/pull/7#issuecomment-456", number: 7, sha: null, commentId: 456 });

  assert.deepEqual(api.core.calls.map((item) => [item.path.split("/").pop(), item.body, item.actAs]), [
    ["issue", { title: "Flaky test", body: "Seen twice." }, USER],
    ["merge", { number: 7, title: "Rename the flag", body: "Squashed." }, USER],
    ["comment", { kind: "pull_request", number: 7, body: "Ready." }, USER],
  ]);

  // The same approve again answers what it stored; another approve is refused. Neither reaches GitHub.
  const replay = await api.call("POST", `${api.base}/${issue?.id}/approve`, "{}", { key: "a-1" });
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.json.data, issued.json.data);
  const again = await api.call("POST", `${api.base}/${issue?.id}/approve`, "{}", { key: "a-9" });
  assert.equal(again.status, 409);
  assert.equal(again.json.error?.code, "ACTION_NOT_PENDING");
  assert.equal(api.core.calls.length, 3);
  await api.clean();
});

test("approve: a refusal before GitHub acted keeps the action pending; a failed GitHub call marks it FAILED", async () => {
  const api = await setup();
  const [merge, issue] = (await api.propose([
    { type: "merge", title: null, body: null, target: null },
    { type: "issue", title: "Flaky", body: null, target: null },
  ])).map(created);
  for (const code of ["CHECKS_FAILING", "BRANCH_PROTECTED", "PR_NOT_MERGEABLE", "GITHUB_NOT_CONNECTED"]) {
    api.core.errors.merge = { status: 409, code, message: "refused" };
    const refused = await api.call("POST", `${api.base}/${merge?.id}/approve`, "{}", { key: `m-${code}` });
    assert.equal(refused.status, 409);
    assert.equal(refused.json.error?.code, code);
    assert.equal((await api.store.getAction(api.id, merge?.id ?? ""))?.status, "PENDING");
  }
  api.core.errors.issue = { status: 403, code: "GITHUB_PERMISSION_REQUIRED", message: "the GitHub App is missing a permission to open the issue" };
  const permission = await api.call("POST", `${api.base}/${issue?.id}/approve`, "{}", { key: "i-1" });
  assert.equal(permission.status, 403);
  assert.equal(permission.json.error?.code, "GITHUB_PERMISSION_REQUIRED");
  assert.equal((await api.store.getAction(api.id, issue?.id ?? ""))?.status, "PENDING");

  api.core.errors.issue = { status: 502, code: "GITHUB_CALL_FAILED", message: "GitHub 500: Server Error" };
  const failed = await api.call("POST", `${api.base}/${issue?.id}/approve`, "{}", { key: "i-2" });
  assert.equal(failed.status, 502);
  assert.equal(failed.json.error?.code, "GITHUB_CALL_FAILED");
  const stored = await api.store.getAction(api.id, issue?.id ?? "");
  assert.equal(stored?.status, "FAILED");
  assert.deepEqual(stored?.error, { code: "GITHUB_CALL_FAILED", message: "GitHub 500: Server Error" });
  const retry = await api.call("POST", `${api.base}/${issue?.id}/approve`, "{}", { key: "i-3" });
  assert.equal(retry.json.error?.code, "ACTION_NOT_PENDING");
  await api.clean();
});

test("discard closes a pending action without reaching GitHub; a decided action cannot be discarded or approved", async () => {
  const api = await setup();
  const [comment] = (await api.propose([{ type: "comment", title: null, body: "hi", target: null }])).map(created);
  api.core.calls.length = 0;
  const discarded = await api.call("POST", `${api.base}/${comment?.id}/discard`, "{}");
  assert.equal(discarded.status, 200);
  assert.equal(discarded.json.data?.status, "DISCARDED");
  assert.equal(discarded.json.data?.decidedAt, NOW.toISOString());
  const twice = await api.call("POST", `${api.base}/${comment?.id}/discard`, "{}");
  assert.equal(twice.json.error?.code, "ACTION_NOT_PENDING");
  const approve = await api.call("POST", `${api.base}/${comment?.id}/approve`, "{}", { key: "d-1" });
  assert.equal(approve.json.error?.code, "ACTION_NOT_PENDING");
  assert.equal(api.core.calls.length, 0);
  await api.clean();
});

test("another user, another session's action, or an unknown action id is NOT_FOUND", async () => {
  const api = await setup();
  const [issue] = (await api.propose([{ type: "issue", title: "Flaky", body: null, target: null }])).map(created);
  const other = await setup();
  api.core.calls.length = 0;
  for (const [method, path, key] of [
    ["GET", api.base, ""], ["POST", `${api.base}/${issue?.id}/approve`, "x-1"], ["POST", `${api.base}/${issue?.id}/discard`, ""],
  ] as const) {
    const res = await api.call(method, path, method === "GET" ? "" : "{}", { key, userId: STRANGER });
    assert.equal(res.status, 404, `${method} ${path}`);
  }
  const elsewhere = await other.call("POST", `${other.base}/${issue?.id}/approve`, "{}", { key: "x-2" });
  assert.equal(elsewhere.status, 404);
  assert.equal(elsewhere.json.error?.code, "NOT_FOUND");
  const unknown = await api.call("POST", `${api.base}/${crypto.randomUUID()}/discard`, "{}");
  assert.equal(unknown.json.error?.code, "NOT_FOUND");
  const malformed = await api.call("POST", `${api.base}/not-a-uuid/approve`, "{}", { key: "x-3" });
  assert.equal(malformed.status, 404);
  assert.equal(api.core.calls.length + other.core.calls.length, 0);
  assert.equal((await api.store.getAction(api.id, issue?.id ?? ""))?.status, "PENDING");
});

test("a pending merge whose pull request cannot be read keeps the state it was proposed with", async () => {
  const api = await setup();
  await api.propose([{ type: "merge", title: "Rename the flag", body: null, target: null }]);
  api.core.mergeable = "blocked";
  api.core.errors["pull-state"] = { status: 502, code: "GITHUB_UNAVAILABLE", message: "down" };
  const listed = await api.call("GET", api.base);
  assert.equal(listed.status, 200);
  assert.match(JSON.stringify(listed.json.data?.[0]?.merge), /"mergeable":"clean"/);
});

const stoppedBeforeDone = async (draft: ActionDraft) => {
  const api = await setup();
  const [action] = (await api.propose([draft])).map(created);
  const write = api.store.updateAction.bind(api.store);
  let armed = true;
  api.store.updateAction = async (next, from) => {
    if (armed && next.status === "DONE") {armed = false; throw new Error("stopped");}
    return write(next, from);
  };
  return { api, approve: () => api.call("POST", `${api.base}/${action?.id}/approve`, "{}", { key: "a-1" }), sent: () => api.core.calls.map((item) => item.body.since ?? null) };
};

test("an issue or comment approved again after a stop asks core to look from the first try", async () => {
  const drafts: Array<ActionDraft> = [
    { type: "issue", title: "Flaky test", body: "Seen twice.", target: null },
    { type: "comment", title: null, body: "Ready.", target: null },
  ];
  for (const draft of drafts) {
    const { api, approve, sent } = await stoppedBeforeDone(draft);
    assert.equal((await approve()).status, 500);
    assert.equal((await approve()).status, 200);
    assert.deepEqual(sent(), [null, NOW.toISOString()], draft.type);
    await api.clean();
  }
});

test("a refused first try keeps no time, a refused repeat keeps the first one", async () => {
  const draft: ActionDraft = { type: "issue", title: "Flaky test", body: "Seen twice.", target: null };
  const { api, approve, sent } = await stoppedBeforeDone(draft);
  const refusal = { status: 403, code: "GITHUB_PERMISSION_REQUIRED", message: "no" };
  api.core.errors.issue = refusal;
  assert.equal((await approve()).status, 403);
  delete api.core.errors.issue;
  assert.equal((await approve()).status, 500);
  api.core.errors.issue = refusal;
  assert.equal((await approve()).status, 403);
  delete api.core.errors.issue;
  assert.equal((await approve()).status, 200);
  assert.deepEqual(sent(), [null, null, NOW.toISOString(), NOW.toISOString()]);
});
