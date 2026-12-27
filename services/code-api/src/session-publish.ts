import { maskSensitiveNumbers } from "../../../packages/contracts/src/sensitive-numbers.ts";
import { MAX_BODY, MAX_TITLE, coreActions, presentAction, sameProposal, targetUrl } from "./actions.ts";
import type { Action, ActionDraft, ActionTarget, MergeDetails } from "./actions.ts";
import type { BlobBucket } from "./blobs.ts";
import { bucketCheckpoint } from "./checkpoint.ts";
import { presentPublish, publishKey } from "./publish.ts";
import type { Publish, PublishDraft, PublishStatus } from "./publish.ts";
import { errorForLog } from "./error-log.ts";
import { HttpError, data } from "./http.ts";
import type { AgentRunner, Proposal, PublishResult } from "./runner.ts";
import { coreRuns, notifyPublished } from "./core-runs.ts";
import { failureOf } from "./session-values.ts";
import type { ToolEnv } from "./session-values.ts";
import type { Session, SessionStore } from "./types.ts";

/** What publishing and the proposed actions need of the session's runtime. */
export interface PublishDeps {
  store: SessionStore;
  bucket: BlobBucket | undefined;
  runner: AgentRunner;
  tools: ToolEnv;
  now: () => Date;
  waitUntil: ((promise: Promise<unknown>) => void) | undefined;
  owned: (sessionId: string, userId: string) => Promise<Session>;
}

export async function savePublish(deps: PublishDeps, bucket: BlobBucket, session: Session, draft: PublishDraft): Promise<Publish> {
  const id = crypto.randomUUID();
  const key = publishKey(session.ownerUserId, session.id, id);
  // Queued before the put, so a stop before the row leaves no object nothing removes; the row takes it off.
  await deps.store.queuePurge(key, deps.now().toISOString());
  await bucket.put(key, draft.bundle, { httpMetadata: { contentType: "application/x-git-bundle" } });
  const row: Publish = {
    id, sessionId: session.id, runId: draft.runId, status: "PENDING", repo: draft.repo, branch: draft.branch,
    baseBranch: draft.baseBranch, commitSha: draft.commitSha, title: draft.title, summary: draft.summary, files: draft.files,
    diff: draft.diff, diffTruncated: draft.diffTruncated, objectKey: key, prUrl: null, publishedAs: null, error: null, idempotencyKey: null,
    createdAt: deps.now().toISOString(), publishedAt: null,
  };
  try {
    await deps.store.putPublish(row);
  } catch (error) {
    await bucket.delete(key).catch((error: unknown) => { console.error(`diff of a failed publish not removed: ${errorForLog(error)}`); });
    throw error;
  }
  return row;
}

const tellPublished = (deps: PublishDeps, session: Session, done: Publish): void => {
  const sessionId = session.id;
  const project = {
    sessionId,
    publishId: done.id,
    repo: done.repo,
    prUrl: done.prUrl,
    title: done.title,
    summary: done.summary,
    files: done.files.map((file) => file.path).slice(0, 20),
  };
  const task = notifyPublished(deps.tools, session.ownerUserId, project)
    .then(() => console.info(JSON.stringify({ event: "code_evidence_draft", sessionId, publishId: done.id, result: "sent" })))
    .catch((error: unknown) => {
      console.error(`code evidence draft failed: ${error instanceof HttpError ? error.code : "error"}`);
    });
  deps.waitUntil?.(task);
};

/** Held under the session lock, so a run cannot start while the branch is being pushed. */
export async function approve(deps: PublishDeps, sessionId: string, userId: string, key: string, rid: string): Promise<Response> {
  const session = await deps.owned(sessionId, userId);
  const publish = await deps.store.getPublish(sessionId);
  if (!publish) {throw new HttpError(404, "NO_PUBLISH", "there is nothing to publish");}
  // The notice of the first approve may never have left; core keeps one draft for a publish.
  if (publish.status === "PUBLISHED" && key && publish.idempotencyKey === key) {
    tellPublished(deps, session, publish);
    return data(200, presentPublish(publish), rid);
  }
  if (publish.status !== "PENDING" && publish.status !== "FAILED") {throw new HttpError(409, "PUBLISH_NOT_PENDING", "this publish was already decided");}
  if (session.status === "running") {throw new HttpError(409, "SESSION_BUSY", "session is already running");}
  const object = publish.objectKey && deps.bucket ? await deps.bucket.get(publish.objectKey) : null;
  if (!object && deps.bucket) {await undeliverable(deps, userId, publish.runId);}
  if (!object || !deps.runner.publish) {throw new HttpError(503, "PUBLISH_UNAVAILABLE", "publishing is not available here");}
  const bundle = new Uint8Array(await object.arrayBuffer());
  let result: PublishResult;
  try {
    result = await deps.runner.publish({ sessionId, userId, publish, bundle, prUrl: session.prUrl }, AbortSignal.timeout(10 * 60_000));
  } catch (error) {
    // Not connected, or the app cannot reach the repository: nothing was tried, the publish stays as it was.
    if (error instanceof HttpError && error.status < 500 && error.code !== "NOT_FOUND") {throw error;}
    const failure = failureOf(error);
    if (failure.code === "PUBLISH_STALE" || failure.code === "PROTECTED_BRANCH") {await undeliverable(deps, userId, publish.runId);}
    await deps.store.updatePublish({ ...publish, status: "FAILED", error: failure }, ["PENDING", "FAILED"]);
    throw new HttpError(502, "GITHUB_PUSH_FAILED", failure.message, failure);
  }
  const at = deps.now().toISOString();
  const { prUrl, publishedAs } = result;
  const done: Publish = { ...publish, status: "PUBLISHED", objectKey: null, prUrl, publishedAs, error: null, idempotencyKey: key || null, publishedAt: at };
  await deps.store.updatePublish(done, ["PENDING", "FAILED"]);
  await dropCheckpoint(deps, sessionId);
  if (prUrl && prUrl !== session.prUrl) {await deps.store.setPrUrl(sessionId, prUrl, at);}
  tellPublished(deps, session, done);
  return data(200, presentPublish(done), rid);
}

export async function discard(deps: PublishDeps, sessionId: string, userId: string, rid: string): Promise<Response> {
  const session = await deps.owned(sessionId, userId);
  const publish = await deps.store.getPublish(sessionId);
  if (!publish) {throw new HttpError(404, "NO_PUBLISH", "there is nothing to publish");}
  const open: Array<PublishStatus> = ["PENDING", "FAILED"];
  if (!open.includes(publish.status)) {throw new HttpError(409, "PUBLISH_NOT_PENDING", "this publish was already decided");}
  // A running run started from these commits and would bring them back.
  if (session.status === "running") {throw new HttpError(409, "SESSION_BUSY", "session is already running");}
  const discarded: Publish = { ...publish, status: "DISCARDED", objectKey: null };
  await deps.store.updatePublish(discarded, open);
  await dropCheckpoint(deps, sessionId);
  return data(200, presentPublish(discarded), rid);
}

/**
 * Runs an approved action once, under the session lock. A replay of the approve that ran it answers the
 * stored action. A refusal before GitHub acted (not connected, not mergeable, checks, protection, a missing
 * permission) leaves it PENDING; a failed GitHub call marks it FAILED.
 */
export async function approveAction(deps: PublishDeps, sessionId: string, userId: string, actionId: string, key: string, rid: string): Promise<Response> {
  await deps.owned(sessionId, userId);
  const action = actionId ? await deps.store.getAction(sessionId, actionId) : null;
  if (!action) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  if (action.status === "DONE" && key && action.idempotencyKey === key) {return data(200, presentAction(action), rid);}
  if (action.status !== "PENDING") {throw new HttpError(409, "ACTION_NOT_PENDING", "this action was already decided");}
  // Stored before the call: a stop between GitHub and the store leaves the time the next approve looks from.
  const since = action.type === "merge" ? null : action.triedAt ?? null;
  const tried: Action = action.type === "merge" ? action : { ...action, triedAt: since ?? deps.now().toISOString() };
  if (tried !== action) {await deps.store.updateAction(tried, ["PENDING"]);}
  let done;
  try {
    done = await coreActions(deps.tools, userId).run(action, since);
  } catch (error) {
    if (error instanceof HttpError && (error.status < 500 || error.code === "NOT_CONFIGURED")) {
      // This try posted nothing, so the action keeps only the time of an earlier one.
      if (tried !== action) {await deps.store.updateAction({ ...action, triedAt: since }, ["PENDING"]);}
      throw error;
    }
    const failure = { code: "GITHUB_CALL_FAILED", message: error instanceof HttpError ? maskSensitiveNumbers(error.message).slice(0, 500) : "the GitHub call failed" };
    await deps.store.updateAction({ ...tried, status: "FAILED", error: failure, idempotencyKey: key || null, decidedAt: deps.now().toISOString() }, ["PENDING"]);
    throw new HttpError(502, "GITHUB_CALL_FAILED", failure.message);
  }
  const next: Action = {
    ...tried, status: "DONE", result: done.result, actedAs: done.as, error: null, idempotencyKey: key || null, decidedAt: deps.now().toISOString(),
  };
  await deps.store.updateAction(next, ["PENDING"]);
  return data(200, presentAction(next), rid);
}

export async function discardAction(deps: PublishDeps, sessionId: string, userId: string, actionId: string, rid: string): Promise<Response> {
  await deps.owned(sessionId, userId);
  const action = actionId ? await deps.store.getAction(sessionId, actionId) : null;
  if (!action) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  const next: Action = { ...action, status: "DISCARDED", decidedAt: deps.now().toISOString() };
  if (action.status !== "PENDING" || !await deps.store.updateAction(next, ["PENDING"])) {
    throw new HttpError(409, "ACTION_NOT_PENDING", "this action was already decided");
  }
  return data(200, presentAction(next), rid);
}

/** A decided publish must not come back from the session's checkpoint. Best effort: a failure only logs. */
async function dropCheckpoint(deps: PublishDeps, sessionId: string): Promise<void> {
  if (!deps.bucket) {return;}
  await bucketCheckpoint(deps.bucket, sessionId, deps.now).clear().catch(() => { console.error(`code session ${sessionId} checkpoint clear failed`); });
}

/**
 * Stores what a run proposed as a pending action, or names why it cannot be one. A proposal that
 * repeats a pending action is that action (created false). Reads GitHub (through core) only for a
 * merge, to show its state; writes nothing there.
 */
export async function propose(deps: PublishDeps, sessionId: string, draft: ActionDraft): Promise<Proposal> {
  const session = await deps.store.getSession(sessionId);
  const repo = session?.repoFullName;
  if (!session || !repo) {return { refused: "REPO_REQUIRED" };}
  // The model wrote both: they go to GitHub masked.
  const title = draft.title?.trim() ? maskSensitiveNumbers(draft.title.trim()).slice(0, MAX_TITLE) : null;
  const body = draft.body?.trim() ? maskSensitiveNumbers(draft.body).slice(0, MAX_BODY) : null;
  const prNumber = Number(/\/pull\/(\d+)/.exec(session.prUrl ?? "")?.[1]) || null;
  let target: ActionTarget;
  if (draft.type === "issue") {
    if (!title) {return { refused: "TITLE_REQUIRED" };}
    target = { kind: "repo", number: null, url: null };
  } else if (draft.type === "comment") {
    if (!body) {return { refused: "BODY_REQUIRED" };}
    const to = draft.target ?? (prNumber ? { kind: "pull_request" as const, number: prNumber } : null);
    if (!to) {return { refused: "TARGET_REQUIRED" };}
    target = { kind: to.kind, number: to.number, url: targetUrl(repo, to.kind, to.number) };
  } else {
    if (!prNumber || (draft.target && draft.target.number !== prNumber)) {return { refused: "PR_NOT_FROM_SESSION" };}
    target = { kind: "pull_request", number: prNumber, url: targetUrl(repo, "pull_request", prNumber) };
  }
  const pending = await deps.store.listActions(sessionId, "PENDING");
  const repeated = pending.find((action) => sameProposal(action, draft.type, target, title, body));
  if (repeated) {return { action: repeated, created: false };}
  let merge: MergeDetails | null = null;
  if (draft.type === "merge" && target.number) {
    try {
      const state = await coreActions(deps.tools, session.ownerUserId).pullState(sessionId, target.number);
      merge = { pr: { number: target.number, url: state.url || (target.url ?? "") }, method: "squash", mergeable: state.mergeable, checks: state.checks };
    } catch (error) {
      return { refused: error instanceof HttpError ? error.code : "GITHUB_CALL_FAILED" };
    }
  }
  const action: Action = {
    id: crypto.randomUUID(), sessionId, type: draft.type, status: "PENDING", repo, target, title: draft.type === "comment" ? null : title, body, merge,
    result: null, actedAs: null, error: null, idempotencyKey: null, createdAt: deps.now().toISOString(), decidedAt: null,
  };
  await deps.store.insertAction(action);
  return { action, created: true };
}

/** A publish that fails a check of our own cannot be delivered, so a lost run that made it is not charged for it. */
async function undeliverable(deps: PublishDeps, userId: string, runId: string): Promise<void> {
  await coreRuns(deps.tools, userId).changes(runId, false).catch(() => { console.error(`code run ${runId} could not report its lost changes`); });
}
