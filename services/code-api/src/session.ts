/**
 * One Code session's live run. The Durable Object holds one of these so a
 * reconnect (GET stream/active) joins the same fan-out. Events are written
 * to the store before they are published, so a subscriber that arrives
 * mid-run replays from Postgres (or the memory store) and then follows live.
 */

import { RunOutputCap } from "./output-caps.ts";
import { MAX_BODY, MAX_TITLE, coreActions, presentAction, sameProposal, targetUrl } from "./actions.ts";
import type { Action, ActionDraft, ActionTarget, MergeDetails } from "./actions.ts";
import { attachmentIds, readAttachments, usableAttachments } from "./attachments.ts";
import type { BlobBucket } from "./blobs.ts";
import { bucketCheckpoint } from "./checkpoint.ts";
import { presentPublish, publishKey } from "./publish.ts";
import type { Publish, PublishDraft, PublishError, PublishStatus } from "./publish.ts";
import { errorForLog } from "./error-log.ts";
import { HttpError, SQLSTATE, data, errorOf, errorResponse, isJsonObject, parseUuid, requestIdOf } from "./http.ts";
import type { JsonObject } from "./http.ts";
import { keySourceOf } from "./models.ts";
import type { KeySource } from "./models.ts";
import { resolveEnabled } from "./plugins.ts";
import type { ResolvedPlugin } from "./plugins.ts";
import { callPushAppTool } from "./push-app.ts";
import type { AgentRunner, Proposal, PublishResult, RunInput, RunOutcome } from "./runner.ts";
import { coreRuns, notifyCode, notifyPublished } from "./core-runs.ts";
import { runLost } from "./run-lost.ts";
import type { LostReason } from "./run-lost.ts";
import type { CodePush } from "./core-runs.ts";
import type { CodeEvent, EventKind, Session, SessionStore } from "./types.ts";

export interface ToolEnv {
  secret: string;
  origin: string;
  binding?: { fetch(input: Request): Promise<Response> };
  fetchImpl: typeof fetch;
  nowMs: () => number;
}

/** How many Code runs may run at once (CODE_MAX_RUNS_PER_USER, CODE_MAX_RUNS_TOTAL). */
export interface RunCaps {
  perUser: number;
  total: number;
}

export const DEFAULT_CAPS: RunCaps = { perUser: 2, total: 25 };

/** A run slot expires after this long, so a run that died without releasing cannot hold its caps forever. */
const RUNNING_WINDOW_MS = 45 * 60_000;

function positiveOr(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return raw && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export function capsOf(env: { CODE_MAX_RUNS_PER_USER?: string; CODE_MAX_RUNS_TOTAL?: string }): RunCaps {
  return {
    perUser: positiveOr(env.CODE_MAX_RUNS_PER_USER, DEFAULT_CAPS.perUser),
    total: positiveOr(env.CODE_MAX_RUNS_TOTAL, DEFAULT_CAPS.total),
  };
}

export interface SessionHost {
  fetch(request: Request): Promise<Response>;
}

const encoder = new TextEncoder();
/** The comment line the keepalive writes. Clients ignore it; a write to a gone client fails. */
const PING = ": ping\n\n";
/** A quiet run emits nothing for minutes, so the open stream is pinged this often to see whether its reader still pulls. */
const KEEPALIVE_MS = 5000;
/** A stream whose reader has not pulled for this long counts as gone: the client hung up without a cancel reaching us. */
const STALL_MS = 15_000;

function noop(): void {}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) {return true;}
  return error instanceof Error && error.name === "AbortError";
}

type RunEnd = "done" | "failed" | "waiting_input" | "cancelled";

function terminalEnd(kind: EventKind, payload: JsonObject): RunEnd | null {
  if (kind === "done") {return "done";}
  if (kind === "error") {return "failed";}
  if (kind === "status" && payload.phase === "waiting_input") {return "waiting_input";}
  return null;
}

/** A text that follows a tool call starts a new paragraph. Line breaks already at the joint count toward the two. */
function newParagraph(before: string, text: string): string {
  const joint = before.slice(before.trimEnd().length) + text.slice(0, text.length - text.trimStart().length);
  return "\n".repeat(Math.max(0, 3 - joint.split("\n").length)) + text;
}

function frame(event: CodeEvent): string {
  const body = { ...event.payload, type: event.kind, seq: event.seq, at: event.createdAt };
  return `id: ${event.seq}\ndata: ${JSON.stringify(body)}\n\n`;
}

class Hub {
  /** Each listener comes with a probe: false once its client is gone. */
  private readonly listeners = new Map<string, Map<(event: CodeEvent) => void, () => boolean>>();
  private readonly idle = new Map<string, Set<() => void>>();

  subscribe(id: string, fn: (event: CodeEvent) => void, probe: () => boolean = () => true): () => void {
    const set = this.listeners.get(id) ?? new Map<(event: CodeEvent) => void, () => boolean>();
    set.set(fn, probe);
    this.listeners.set(id, set);
    return () => { set.delete(fn); };
  }

  onIdle(id: string, fn: () => void): () => void {
    const set = this.idle.get(id) ?? new Set();
    set.add(fn);
    this.idle.set(id, set);
    return () => { set.delete(fn); };
  }

  publish(id: string, event: CodeEvent): void {
    for (const fn of this.listeners.get(id)?.keys() ?? []) {fn(event);}
  }

  markIdle(id: string): void {
    const waiters = this.idle.get(id);
    this.idle.delete(id);
    for (const fn of waiters ?? []) {fn();}
  }
}

export class SessionRuntime {
  private readonly aborts = new Map<string, AbortController>();
  private readonly finished = new Map<string, Promise<void>>();
  /** Set under the session lock. `cancelled` blocks later events; the others block cancel. */
  private readonly ended = new Map<string, RunEnd>();
  private readonly gates = new Map<string, Promise<void>>();
  /** The id of each live run, the push dedupe key. */
  private readonly runs = new Map<string, string>();
  /** The concurrency_slots holder each live run took, so its end releases the same rows. */
  private readonly holders = new Map<string, string>();
  private readonly hub = new Hub();
  private readonly store: SessionStore;
  private readonly runner: AgentRunner;
  private readonly now: () => Date;
  private readonly tools: ToolEnv;
  private readonly waitUntil: ((promise: Promise<unknown>) => void) | undefined;
  private readonly bucket: BlobBucket | undefined;
  private readonly caps: RunCaps;

  constructor(
    store: SessionStore,
    runner: AgentRunner,
    now: () => Date,
    tools: ToolEnv,
    waitUntil?: (promise: Promise<unknown>) => void,
    /** R2 bucket with attachment bytes. Without it a message with attachments fails. */
    bucket?: BlobBucket,
    caps: RunCaps = DEFAULT_CAPS,
  ) {
    this.store = store;
    this.runner = runner;
    this.now = now;
    this.tools = tools;
    this.waitUntil = waitUntil;
    this.bucket = bucket;
    this.caps = caps;
  }

  fetch(request: Request): Promise<Response> {
    const rid = requestIdOf(request);
    return this.route(request, rid).catch((error: unknown) => {
      if (error instanceof HttpError) {return errorOf(error, rid);}
      console.error(`code session failed: ${errorForLog(error)}`);
      return errorResponse(500, "INTERNAL", "internal error", rid);
    });
  }

  private async route(request: Request, rid: string): Promise<Response> {
    const url = new URL(request.url);
    const userId = parseUuid(request.headers.get("x-push-act-as") || "") || "";
    const sessionId = parseUuid(request.headers.get("x-code-session") || "") || "";
    if (request.method === "POST" && url.pathname === "/start") {
      const body: unknown = await request.json().catch(() => null);
      await this.begin(sessionId, userId, textField(body), payField(body), attachmentIds(isJsonObject(body) ? body.attachments : undefined), false);
      return data(202, { id: sessionId, status: "running" }, rid);
    }
    if (request.method === "POST" && url.pathname === "/message") {
      const body: unknown = await request.json().catch(() => null);
      return this.begin(sessionId, userId, textField(body), payField(body), attachmentIds(isJsonObject(body) ? body.attachments : undefined), true, rid, request.signal);
    }
    if (request.method === "GET" && url.pathname === "/active") {
      const header = request.headers.get("last-event-id") || "0";
      const after = /^\d+$/.test(header) ? Number(header) : 0;
      return this.active(sessionId, userId, after, rid, request.signal);
    }
    if (request.method === "POST" && url.pathname === "/cancel") {
      return this.cancel(sessionId, userId, rid);
    }
    if (request.method === "POST" && url.pathname === "/end") {
      const body: unknown = await request.json().catch(() => null);
      await this.owned(sessionId, userId);
      if (isJsonObject(body) && typeof body.code === "string" && this.aborts.has(sessionId)) {this.runner.endOwnRun?.(body.code);}
      return data(202, { id: sessionId }, rid);
    }
    if (request.method === "POST" && url.pathname === "/publish/approve") {
      const body: unknown = await request.json().catch(() => null);
      const key = isJsonObject(body) && typeof body.idempotencyKey === "string" ? body.idempotencyKey : "";
      return this.approve(sessionId, userId, key, rid);
    }
    if (request.method === "POST" && url.pathname === "/publish/discard") {
      return this.discard(sessionId, userId, rid);
    }
    if (request.method === "POST" && (url.pathname === "/actions/approve" || url.pathname === "/actions/discard")) {
      const body: unknown = await request.json().catch(() => null);
      const actionId = parseUuid(isJsonObject(body) && typeof body.actionId === "string" ? body.actionId : "") || "";
      if (url.pathname === "/actions/discard") {return this.discardAction(sessionId, userId, actionId, rid);}
      const key = isJsonObject(body) && typeof body.idempotencyKey === "string" ? body.idempotencyKey : "";
      return this.approveAction(sessionId, userId, actionId, key, rid);
    }
    return errorResponse(404, "NOT_FOUND", "resource not found", rid);
  }

  private async owned(sessionId: string, userId: string): Promise<Session> {
    const session = sessionId ? await this.store.getSession(sessionId) : null;
    if (!session || session.ownerUserId !== userId) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
    return session;
  }

  private async withLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.gates.get(sessionId) ?? Promise.resolve();
    let release: () => void = noop;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tail = prev.then(() => gate, () => gate);
    this.gates.set(sessionId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.gates.get(sessionId) === tail) {this.gates.delete(sessionId);}
    }
  }

  private async begin(
    sessionId: string, userId: string, text: string, pay: Pay, attachments: Array<string>, stream: boolean, rid = "", signal?: AbortSignal,
  ): Promise<Response> {
    const startSeq = await this.withLock(sessionId, () => this.admit(sessionId, userId, text, pay, attachments));
    if (!stream) {return data(202, { id: sessionId, status: "running" }, rid);}
    return this.sse(sessionId, startSeq, rid, signal);
  }

  /** The model and what pays for it were checked by the handler. Null keeps what the session has. */
  private async admit(sessionId: string, userId: string, text: string, pay: Pay, attachments: Array<string>): Promise<number> {
    const { model, keySource } = pay;
    const session = await this.owned(sessionId, userId);
    if (session.status === "running" || this.finished.has(sessionId)) {throw new HttpError(409, "SESSION_BUSY", "session is already running");}
    const holder = crypto.randomUUID();
    let slot: "ok" | "user" | "service";
    try {
      slot = await this.store.acquireRunSlots(holder, userId, this.caps, RUNNING_WINDOW_MS);
    } catch {
      throw new HttpError(503, "TEMPORARILY_UNAVAILABLE", "Code is unavailable right now", { retryAfterSec: 5 });
    }
    if (slot === "user") {
      throw new HttpError(429, "CODE_BUSY", "too many Code runs are running for this account", { scope: "user", limit: this.caps.perUser });
    }
    if (slot === "service") {
      throw new HttpError(429, "CODE_BUSY", "Code is busy right now, try again in a few minutes", { scope: "service", limit: this.caps.total });
    }
    this.holders.set(sessionId, holder);
    let prompt!: string;
    let startSeq!: number;
    let ac!: AbortController;
    try {
      this.ended.delete(sessionId);
      prompt = text.trim();
      if (!prompt) {throw new HttpError(400, "VALIDATION_ERROR", "text is required", { field: "text" });}
      if (prompt.length > 20_000) {throw new HttpError(400, "VALIDATION_ERROR", "text is too long", { field: "text" });}
      await usableAttachments(this.store, userId, sessionId, attachments);
      startSeq = await this.store.maxEventSeq(sessionId);
      const at = this.now().toISOString();
      ac = new AbortController();
      this.aborts.set(sessionId, ac);
      this.runs.set(sessionId, crypto.randomUUID());
      try {
        if (model && model !== session.model) {await this.store.setModel(sessionId, model, at);}
        if (keySource && keySource !== session.keySource) {await this.store.setKeySource(sessionId, keySource, at);}
        const messageId = crypto.randomUUID();
        await this.store.addMessage({ id: messageId, sessionId, role: "user", body: prompt, at });
        if (await this.store.bindAttachments(sessionId, messageId, attachments) !== attachments.length) {
          throw new HttpError(409, "ATTACHMENT_IN_USE", "an attachment was used by another message", { field: "attachments" });
        }
        await this.store.setStatus(sessionId, "running", at, null);
      } catch (error) {
        this.aborts.delete(sessionId);
        this.runs.delete(sessionId);
        throw error;
      }
    } catch (error) {
      this.holders.delete(sessionId);
      await this.store.releaseRunSlots(holder, userId).catch(() => undefined);
      throw error;
    }
    const task = this.execute(session, prompt, { model: model ?? session.model, keySource: keySource ?? session.keySource }, attachments, ac);
    this.finished.set(sessionId, task);
    this.waitUntil?.(task);
    void task.catch((error: unknown) => {
      console.error(`code session ${sessionId} failed: ${errorForLog(error)}`);
    });
    return startSeq;
  }

  private async execute(session: Session, prompt: string, pay: Pay, attachments: Array<string>, ac: AbortController): Promise<void> {
    const sessionId = session.id;
    const userId = session.ownerUserId;
    const tokens: Array<string> = [];
    try {
      const plugins = await resolveEnabled(this.store, userId, this.now().toISOString());
      const input = this.runInput(session, prompt, pay, plugins, ac.signal);
      if (session.repoFullName) {input.pending = await this.pendingBundle(sessionId);}
      if (attachments.length) {
        const files = await readAttachments(this.bucket, await this.store.getAttachments(attachments));
        if (!files || files.length !== attachments.length) {
          await this.record(sessionId, "error", { code: "ATTACHMENTS_UNAVAILABLE", message: "an attached file could not be read" });
          await this.finish(sessionId, ac, "failed", tokens);
          return;
        }
        input.attachments = files;
      }
      const cap = new RunOutputCap();
      let afterTool = false;
      const outcome = await this.runner.run(input, async (event) => {
        let { payload } = event;
        if (event.kind === "tool") {afterTool = true;}
        if (event.kind === "token" && typeof payload.text === "string") {
          const before = tokens.at(-1);
          if (afterTool && before !== undefined) {payload = { ...payload, text: newParagraph(before, payload.text) };}
          afterTool = false;
        }
        for (const out of cap.admit(event.kind, payload)) {
          const kept = await this.record(sessionId, out.kind, out.payload);
          if (kept && out.kind === "token" && typeof out.payload.text === "string") {tokens.push(out.payload.text);}
        }
      }, ac.signal);
      await this.finish(sessionId, ac, outcome, tokens);
    } catch (error) {
      await this.fail(sessionId, ac, error);
    } finally {
      this.aborts.delete(sessionId);
      this.runs.delete(sessionId);
      this.finished.delete(sessionId);
      this.ended.delete(sessionId);
      const holder = this.holders.get(sessionId);
      if (holder) {
        this.holders.delete(sessionId);
        await this.store.releaseRunSlots(holder, userId).catch(() => undefined);
      }
      this.hub.markIdle(sessionId);
    }
  }

  /** Persist one runner event. A `cancelled` end drops done and token events that arrive later. */
  private async record(sessionId: string, kind: EventKind, payload: JsonObject): Promise<boolean> {
    return this.withLock(sessionId, async () => {
      if (this.ended.get(sessionId) === "cancelled") {return false;}
      await this.persist(sessionId, kind, payload);
      const end = terminalEnd(kind, payload);
      if (end) {this.ended.set(sessionId, end);}
      return true;
    });
  }

  private async finish(sessionId: string, ac: AbortController, outcome: RunOutcome, tokens: Array<string>): Promise<void> {
    await this.withLock(sessionId, async () => {
      const end = this.ended.get(sessionId);
      if (end === "cancelled") {return;}
      if (end === "waiting_input" || outcome === "waiting_input") {
        await this.store.setStatus(sessionId, "waiting_input", this.now().toISOString(), "interrupted");
        return;
      }
      if (end === "failed" || outcome === "failed") {
        await this.store.setStatus(sessionId, "failed", this.now().toISOString(), "failed");
        return;
      }
      if ((ac.signal.aborted || outcome === "cancelled") && end !== "done") {
        await this.markCancelled(sessionId, "client");
        return;
      }
      if (tokens.length) {
        await this.store.addMessage({
          id: crypto.randomUUID(), sessionId, role: "assistant", body: tokens.join(""), at: this.now().toISOString(),
        });
      }
      await this.store.setStatus(sessionId, "completed", this.now().toISOString(), "succeeded");
    });
  }

  private async fail(sessionId: string, ac: AbortController, error: unknown): Promise<void> {
    await this.withLock(sessionId, async () => {
      const end = this.ended.get(sessionId);
      if (end === "cancelled" || end === "done" || end === "failed" || end === "waiting_input") {return;}
      if (isAbort(error, ac.signal)) {
        await this.markCancelled(sessionId, "client");
        return;
      }
      await this.persist(sessionId, "error", { code: "RUN_FAILED" });
      this.ended.set(sessionId, "failed");
      await this.store.setStatus(sessionId, "failed", this.now().toISOString(), "failed");
    });
  }

  private async markCancelled(sessionId: string, reason: "client" | "lost", stoppedByUser = false): Promise<void> {
    await this.persist(sessionId, "cancelled", { reason }, stoppedByUser);
    this.ended.set(sessionId, "cancelled");
    await this.store.setStatus(sessionId, "idle", this.now().toISOString(), "cancelled");
  }

  private runInput(session: Session, prompt: string, pay: Pay, plugins: Array<ResolvedPlugin>, signal: AbortSignal): RunInput {
    const sessionId = session.id;
    const userId = session.ownerUserId;
    const input: RunInput = {
      sessionId, userId, prompt, model: pay.model, ownKey: pay.keySource === "OWN_KEY", plugins,
      repoFullName: session.repoFullName,
      prUrl: session.prUrl,
      setPrUrl: (url) => this.store.setPrUrl(sessionId, url, this.now().toISOString()),
    };
    const bucket = this.bucket;
    if (bucket) {input.savePublish = (draft) => this.savePublish(bucket, session, draft);}
    if (bucket && session.repoFullName) {input.checkpoint = bucketCheckpoint(bucket, sessionId, this.now);}
    if (session.repoFullName) {input.proposeAction = (draft) => this.propose(sessionId, draft);}
    const pushApp = plugins.some((plugin) => plugin.id === "push-app");
    const secret = this.tools.secret.trim();
    const origin = this.tools.origin.trim();
    if (pushApp && secret && (origin || this.tools.binding)) {
      // The coding agent does not get these tools. Before anyone connects them, the privacy policy and the agreement for
      // own API keys must change first: both say that Code sends no other Push data to an AI company.
      input.callTool = (name, args, context) => {
        if (signal.aborted) {throw new DOMException("The operation was aborted", "AbortError");}
        return callPushAppTool({
          secret,
          origin,
          binding: this.tools.binding,
          fetchImpl: this.tools.fetchImpl,
          nowMs: this.tools.nowMs(),
          userId,
        }, name, args, context);
      };
    }
    return input;
  }

  /** Bytes of the session's unapproved commits, or null when it has none (or they are gone). */
  private async pendingBundle(sessionId: string): Promise<Uint8Array | null> {
    const publish = await this.store.getPublish(sessionId);
    if (!publish?.objectKey || !this.bucket || (publish.status !== "PENDING" && publish.status !== "FAILED")) {return null;}
    const object = await this.bucket.get(publish.objectKey);
    return object ? new Uint8Array(await object.arrayBuffer()) : null;
  }

  private async savePublish(bucket: BlobBucket, session: Session, draft: PublishDraft): Promise<Publish> {
    const id = crypto.randomUUID();
    const key = publishKey(session.ownerUserId, session.id, id);
    await bucket.put(key, draft.bundle, { httpMetadata: { contentType: "application/x-git-bundle" } });
    const row: Publish = {
      id, sessionId: session.id, runId: draft.runId, status: "PENDING", repo: draft.repo, branch: draft.branch,
      baseBranch: draft.baseBranch, commitSha: draft.commitSha, title: draft.title, summary: draft.summary, files: draft.files,
      diff: draft.diff, diffTruncated: draft.diffTruncated, objectKey: key, prUrl: null, publishedAs: null, error: null, idempotencyKey: null,
      createdAt: this.now().toISOString(), publishedAt: null,
    };
    try {
      await this.store.putPublish(row);
    } catch (error) {
      await bucket.delete(key).catch((error: unknown) => { console.error(`diff of a failed publish not removed: ${errorForLog(error)}`); });
      throw error;
    }
    return row;
  }

  /** Held under the session lock, so a run cannot start while the branch is being pushed. */
  private async approve(sessionId: string, userId: string, key: string, rid: string): Promise<Response> {
    return this.withLock(sessionId, async () => {
      const session = await this.owned(sessionId, userId);
      const publish = await this.store.getPublish(sessionId);
      if (!publish) {throw new HttpError(404, "NO_PUBLISH", "there is nothing to publish");}
      if (publish.status === "PUBLISHED" && key && publish.idempotencyKey === key) {return data(200, presentPublish(publish), rid);}
      if (publish.status !== "PENDING" && publish.status !== "FAILED") {throw new HttpError(409, "PUBLISH_NOT_PENDING", "this publish was already decided");}
      if (session.status === "running") {throw new HttpError(409, "SESSION_BUSY", "session is already running");}
      const object = publish.objectKey && this.bucket ? await this.bucket.get(publish.objectKey) : null;
      if (!object && this.bucket) {await this.undeliverable(userId, publish.runId);}
      if (!object || !this.runner.publish) {throw new HttpError(503, "PUBLISH_UNAVAILABLE", "publishing is not available here");}
      const bundle = new Uint8Array(await object.arrayBuffer());
      let result: PublishResult;
      try {
        result = await this.runner.publish({ sessionId, userId, publish, bundle, prUrl: session.prUrl }, AbortSignal.timeout(10 * 60_000));
      } catch (error) {
        // Not connected, or the app cannot reach the repository: nothing was tried, the publish stays as it was.
        if (error instanceof HttpError && error.status < 500 && error.code !== "NOT_FOUND") {throw error;}
        const failure = failureOf(error);
        if (failure.code === "PUBLISH_STALE" || failure.code === "PROTECTED_BRANCH") {await this.undeliverable(userId, publish.runId);}
        await this.store.updatePublish({ ...publish, status: "FAILED", error: failure }, ["PENDING", "FAILED"]);
        throw new HttpError(502, "GITHUB_PUSH_FAILED", failure.message, failure);
      }
      const at = this.now().toISOString();
      const { prUrl, publishedAs } = result;
      const done: Publish = { ...publish, status: "PUBLISHED", objectKey: null, prUrl, publishedAs, error: null, idempotencyKey: key || null, publishedAt: at };
      await this.store.updatePublish(done, ["PENDING", "FAILED"]);
      await this.dropCheckpoint(sessionId);
      if (prUrl && prUrl !== session.prUrl) {await this.store.setPrUrl(sessionId, prUrl, at);}
      const project = {
        sessionId,
        publishId: done.id,
        repo: done.repo,
        prUrl: done.prUrl,
        title: done.title,
        summary: done.summary,
        files: done.files.map((file) => file.path).slice(0, 20),
      };
      const task = notifyPublished(this.tools, session.ownerUserId, project)
        .then(() => console.info(JSON.stringify({ event: "code_evidence_draft", sessionId, publishId: done.id, result: "sent" })))
        .catch((error: unknown) => {
          console.error(`code evidence draft failed: ${error instanceof HttpError ? error.code : "error"}`);
        });
      this.waitUntil?.(task);
      return data(200, presentPublish(done), rid);
    });
  }

  /** A decided publish must not come back from the session's checkpoint. Best effort: a failure only logs. */
  private async dropCheckpoint(sessionId: string): Promise<void> {
    if (!this.bucket) {return;}
    await bucketCheckpoint(this.bucket, sessionId, this.now).clear().catch(() => { console.error(`code session ${sessionId} checkpoint clear failed`); });
  }

  private async discard(sessionId: string, userId: string, rid: string): Promise<Response> {
    return this.withLock(sessionId, async () => {
      const session = await this.owned(sessionId, userId);
      const publish = await this.store.getPublish(sessionId);
      if (!publish) {throw new HttpError(404, "NO_PUBLISH", "there is nothing to publish");}
      const open: Array<PublishStatus> = ["PENDING", "FAILED"];
      if (!open.includes(publish.status)) {throw new HttpError(409, "PUBLISH_NOT_PENDING", "this publish was already decided");}
      // A running run started from these commits and would bring them back.
      if (session.status === "running") {throw new HttpError(409, "SESSION_BUSY", "session is already running");}
      const discarded: Publish = { ...publish, status: "DISCARDED", objectKey: null };
      await this.store.updatePublish(discarded, open);
      await this.dropCheckpoint(sessionId);
      return data(200, presentPublish(discarded), rid);
    });
  }

  /**
   * Stores what a run proposed as a pending action, or names why it cannot be one. A proposal that
   * repeats a pending action is that action (created false). Reads GitHub (through core) only for a
   * merge, to show its state; writes nothing there.
   */
  private async propose(sessionId: string, draft: ActionDraft): Promise<Proposal> {
    const session = await this.store.getSession(sessionId);
    const repo = session?.repoFullName;
    if (!session || !repo) {return { refused: "REPO_REQUIRED" };}
    const title = draft.title?.trim() ? draft.title.trim().slice(0, MAX_TITLE) : null;
    const body = draft.body?.trim() ? draft.body.slice(0, MAX_BODY) : null;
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
    const pending = await this.store.listActions(sessionId, "PENDING");
    const repeated = pending.find((action) => sameProposal(action, draft.type, target, title, body));
    if (repeated) {return { action: repeated, created: false };}
    let merge: MergeDetails | null = null;
    if (draft.type === "merge" && target.number) {
      try {
        const state = await coreActions(this.tools, session.ownerUserId).pullState(sessionId, target.number);
        merge = { pr: { number: target.number, url: state.url || (target.url ?? "") }, method: "squash", mergeable: state.mergeable, checks: state.checks };
      } catch (error) {
        return { refused: error instanceof HttpError ? error.code : "GITHUB_CALL_FAILED" };
      }
    }
    const action: Action = {
      id: crypto.randomUUID(), sessionId, type: draft.type, status: "PENDING", repo, target, title: draft.type === "comment" ? null : title, body, merge,
      result: null, actedAs: null, error: null, idempotencyKey: null, createdAt: this.now().toISOString(), decidedAt: null,
    };
    await this.store.insertAction(action);
    return { action, created: true };
  }

  /**
   * Runs an approved action once, under the session lock. A replay of the approve that ran it answers the
   * stored action. A refusal before GitHub acted (not connected, not mergeable, checks, protection, a missing
   * permission) leaves it PENDING; a failed GitHub call marks it FAILED.
   */
  private async approveAction(sessionId: string, userId: string, actionId: string, key: string, rid: string): Promise<Response> {
    return this.withLock(sessionId, async () => {
      await this.owned(sessionId, userId);
      const action = actionId ? await this.store.getAction(sessionId, actionId) : null;
      if (!action) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
      if (action.status === "DONE" && key && action.idempotencyKey === key) {return data(200, presentAction(action), rid);}
      if (action.status !== "PENDING") {throw new HttpError(409, "ACTION_NOT_PENDING", "this action was already decided");}
      let done;
      try {
        done = await coreActions(this.tools, userId).run(action);
      } catch (error) {
        if (error instanceof HttpError && (error.status < 500 || error.code === "NOT_CONFIGURED")) {throw error;}
        const failure = { code: "GITHUB_CALL_FAILED", message: error instanceof HttpError ? error.message.slice(0, 500) : "the GitHub call failed" };
        await this.store.updateAction({ ...action, status: "FAILED", error: failure, idempotencyKey: key || null, decidedAt: this.now().toISOString() }, ["PENDING"]);
        throw new HttpError(502, "GITHUB_CALL_FAILED", failure.message);
      }
      const next: Action = {
        ...action, status: "DONE", result: done.result, actedAs: done.as, error: null, idempotencyKey: key || null, decidedAt: this.now().toISOString(),
      };
      await this.store.updateAction(next, ["PENDING"]);
      return data(200, presentAction(next), rid);
    });
  }

  private async discardAction(sessionId: string, userId: string, actionId: string, rid: string): Promise<Response> {
    return this.withLock(sessionId, async () => {
      await this.owned(sessionId, userId);
      const action = actionId ? await this.store.getAction(sessionId, actionId) : null;
      if (!action) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
      const next: Action = { ...action, status: "DISCARDED", decidedAt: this.now().toISOString() };
      if (action.status !== "PENDING" || !await this.store.updateAction(next, ["PENDING"])) {
        throw new HttpError(409, "ACTION_NOT_PENDING", "this action was already decided");
      }
      return data(200, presentAction(next), rid);
    });
  }

  private async persist(sessionId: string, kind: EventKind, payload: JsonObject, stoppedByUser = false): Promise<void> {
    const event = await this.store.addEvent({ sessionId, kind, payload, at: this.now().toISOString() });
    this.hub.publish(sessionId, event);
    // The user who stopped the run needs no news of it.
    if (!stoppedByUser) {this.pushFor(sessionId, kind, payload);}
  }

  /** The phone push for an event, or null: only a finished change, a stop, a failure and a waiting action are news. */
  private pushOf(sessionId: string, kind: EventKind, payload: JsonObject): CodePush | null {
    const base = { sessionId, runId: this.runs.get(sessionId) ?? crypto.randomUUID() };
    if (kind === "done") {return typeof payload.publishId === "string" && payload.publishId ? { ...base, outcome: "done" } : null;}
    if (kind === "error") {return { ...base, outcome: "failed" };}
    if (kind === "cancelled") {return { ...base, outcome: "stopped" };}
    if (kind === "action_pending" && typeof payload.actionId === "string" && typeof payload.actionType === "string") {
      return { ...base, outcome: "action", actionId: payload.actionId, actionType: payload.actionType };
    }
    return null;
  }

  /** Fire and forget: never delays or fails the run. The app hides a push itself while it shows the session. */
  private pushFor(sessionId: string, kind: EventKind, payload: JsonObject): void {
    const push = this.pushOf(sessionId, kind, payload);
    if (!push) {return;}
    const task = (async (): Promise<void> => {
      const session = await this.store.getSession(sessionId);
      if (!session) {
        console.info(JSON.stringify({ event: "code_push_decision", sessionId, outcome: push.outcome, result: "no_session" }));
        return;
      }
      await notifyCode(this.tools, session.ownerUserId, push);
      console.info(JSON.stringify({ event: "code_push_decision", sessionId, outcome: push.outcome, result: "sent" }));
    })().catch((error: unknown) => {
      console.error(`code push failed: ${error instanceof HttpError ? error.code : "error"}`);
      console.info(JSON.stringify({ event: "code_push_decision", sessionId, outcome: push.outcome, result: "failed", error: error instanceof HttpError ? error.code : "error" }));
    });
    this.waitUntil?.(task);
  }

  /** Nobody runs the session's run any more. The person either stopped it now, or reads that it was lost. */
  private async settleLost(sessionId: string, userId: string, stoppedByUser = false): Promise<void> {
    const core = coreRuns(this.tools, userId);
    if (stoppedByUser) {
      await core.lost(sessionId, true).catch(() => { console.error(`code session ${sessionId} stop not reported`); });
      await this.markCancelled(sessionId, "lost", true);
      return;
    }
    let reason: LostReason = "CHARGED";
    try {
      // Changes that were saved but cannot be opened do not count; core heard of them when they were saved.
      const publish = await this.store.getPublish(sessionId);
      if (publish && (publish.status === "PENDING" || publish.status === "FAILED")) {
        await core.changes(publish.runId, Boolean(publish.objectKey && this.bucket && await this.bucket.get(publish.objectKey)));
      }
      const answer = await core.lost(sessionId, false);
      reason = answer.changes ? "CHANGES" : answer.free ? "FREE" : "CHARGED";
    } catch (error) {
      console.error(`code session ${sessionId} lost run not reported: ${error instanceof HttpError ? error.code : "error"}`);
    }
    const prompt = (await this.store.listMessages(sessionId)).filter((message) => message.role === "user").at(-1)?.body ?? "";
    await this.persist(sessionId, "error", runLost(prompt, reason));
    this.ended.set(sessionId, "failed");
    await this.store.setStatus(sessionId, "failed", this.now().toISOString(), "failed");
  }

  /** A publish that fails a check of our own cannot be delivered, so a lost run that made it is not charged for it. */
  private async undeliverable(userId: string, runId: string): Promise<void> {
    await coreRuns(this.tools, userId).changes(runId, false).catch(() => { console.error(`code run ${runId} could not report its lost changes`); });
  }

  private async active(sessionId: string, userId: string, after: number, rid: string, signal?: AbortSignal): Promise<Response> {
    await this.withLock(sessionId, async () => {
      const session = await this.owned(sessionId, userId);
      if (session.status !== "running") {throw new HttpError(409, "NO_ACTIVE_STREAM", "no active stream");}
      if (!this.aborts.has(sessionId)) {
        await this.settleLost(sessionId, userId);
        throw new HttpError(409, "NO_ACTIVE_STREAM", "no active stream");
      }
    });
    return this.sse(sessionId, after, rid, signal);
  }

  private async cancel(sessionId: string, userId: string, rid: string): Promise<Response> {
    let live = false;
    await this.withLock(sessionId, async () => {
      const session = await this.owned(sessionId, userId);
      if (session.status !== "running") {return;}
      const end = this.ended.get(sessionId);
      if (end === "done" || end === "failed" || end === "waiting_input") {return;}
      const ac = this.aborts.get(sessionId);
      if (!ac) {
        await this.settleLost(sessionId, userId, true);
        live = true;
        return;
      }
      if (this.ended.get(sessionId) === "cancelled") {return;}
      ac.abort();
      // Core must know of the stop even when this runner is gone before it settles.
      this.waitUntil?.(coreRuns(this.tools, userId).lost(sessionId, true).catch(() => { console.error(`code session ${sessionId} stop not reported`); }));
      await this.markCancelled(sessionId, "client", true);
      live = true;
    });
    if (live) {await this.finished.get(sessionId)?.catch(() => undefined);}
    const fresh = await this.store.getSession(sessionId);
    return data(live ? 202 : 200, {
      id: sessionId,
      status: fresh?.status ?? "idle",
      outcome: fresh?.outcome ?? null,
      endedAt: fresh?.endedAt ?? null,
    }, rid);
  }

  private sse(sessionId: string, afterSeq: number, rid: string, signal?: AbortSignal): Response {
    let cursor = afterSeq;
    let unsub: () => void = noop;
    let offIdle: () => void = noop;
    let closed = false;
    let drained: () => void = noop;
    let keepalive: ReturnType<typeof setInterval> | null = null;
    const stream = new ReadableStream<Uint8Array>({
      // The reader took a chunk: it is alive, so any earlier full queue no longer counts.
      pull: () => { drained(); },
      start: (controller) => {
        const buffered: Array<CodeEvent> = [];
        let replaying = true;
        let idle = false;
        const stop = (): void => {
          if (closed) {return;}
          closed = true;
          if (keepalive !== null) {clearInterval(keepalive); keepalive = null;}
          unsub();
          offIdle();
          signal?.removeEventListener("abort", stop);
          try { controller.close(); } catch { /* the client already hung up */ }
        };
        let stalledAt: number | null = null;
        drained = () => { stalledAt = null; };
        const send = (event: CodeEvent): void => {
          if (closed || event.seq <= cursor) {return;}
          cursor = event.seq;
          try {
            controller.enqueue(encoder.encode(frame(event)));
            if ((controller.desiredSize ?? 0) <= 0) {stalledAt ??= this.now().getTime();}
          } catch {
            stop();
          }
        };
        const probe = (): boolean => {
          if (closed) {return false;}
          // enqueue never throws for a reader that stopped pulling; a full queue (desiredSize <= 0) that stays full is the signal.
          if (controller.desiredSize === null) {
            stop();
            return false;
          }
          if (controller.desiredSize <= 0) {
            const at = this.now().getTime();
            stalledAt ??= at;
            if (at - stalledAt > STALL_MS) {
              stop();
              return false;
            }
            return true;
          }
          stalledAt = null;
          return true;
        };
        // A quiet run emits nothing for minutes. Ping so a reader that left fills the queue
        // within one interval, instead of only being noticed when the run ends.
        keepalive = setInterval(() => {
          if (closed) {return;}
          try {
            const at = this.now().getTime();
            controller.enqueue(encoder.encode(PING));
            if ((controller.desiredSize ?? 0) <= 0) {stalledAt ??= at;}
            // A run can end with no push, so nothing would probe this listener: close it here.
            if (stalledAt !== null && at - stalledAt > STALL_MS) {stop();}
          } catch {
            stop();
          }
        }, KEEPALIVE_MS);
        unsub = this.hub.subscribe(sessionId, (event) => {
          if (replaying) {buffered.push(event);}
          else {send(event);}
        }, probe);
        if (signal?.aborted) {stop();}
        else {signal?.addEventListener("abort", stop, { once: true });}
        offIdle = this.hub.onIdle(sessionId, () => {
          idle = true;
          if (!replaying) {stop();}
        });
        void this.store.eventsAfter(sessionId, cursor).then(async (events) => {
          for (const event of events) {send(event);}
          replaying = false;
          for (const event of buffered) {send(event);}
          buffered.length = 0;
          if (idle) {
            stop();
            return;
          }
          const session = await this.store.getSession(sessionId);
          if (!session || session.status !== "running") {stop();}
        }).catch((error: unknown) => {
          if (!closed) {controller.error(error);}
          stop();
        });
      },
      cancel: () => {
        if (keepalive !== null) {clearInterval(keepalive); keepalive = null;}
        unsub();
        offIdle();
        closed = true;
      },
    }, { highWaterMark: 1 });
    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        "x-accel-buffering": "no",
        "x-request-id": rid,
      },
    });
  }
}

export function localHost(runtime: SessionRuntime): SessionHost {
  return { fetch: (request) => runtime.fetch(request) };
}

function textField(value: unknown): string {
  if (!isJsonObject(value)) {return "";}
  return typeof value.text === "string" ? value.text : "";
}

/** The model of a message and what pays for it. */
interface Pay {
  model: string | null;
  keySource: KeySource | null;
}

function payField(value: unknown): Pay {
  if (!isJsonObject(value)) {return { model: null, keySource: null };}
  return { model: typeof value.model === "string" && value.model ? value.model : null, keySource: keySourceOf(value.keySource) };
}

function failureOf(error: unknown): PublishError {
  if (error instanceof HttpError) {return { code: error.code, message: error.message };}
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    if (SQLSTATE.test(error.code)) {return { code: "DATABASE_ERROR", message: "database error" };}
    return { code: error.code, message: error.message.slice(0, 500) };
  }
  return { code: "PUBLISH_FAILED", message: "the push failed" };
}
