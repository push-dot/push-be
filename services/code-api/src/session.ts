/**
 * One Code session's live run. The Durable Object holds one of these so a
 * reconnect (GET stream/active) joins the same fan-out. Events are written
 * to the store before they are published, so a subscriber that arrives
 * mid-run replays from Postgres (or the memory store) and then follows live.
 */

import { RunOutputCap } from "./output-caps.ts";
import { attachmentIds, readAttachments, usableAttachments } from "./attachments.ts";
import type { BlobBucket } from "./blobs.ts";
import { bucketCheckpoint } from "./checkpoint.ts";
import { errorForLog } from "./error-log.ts";
import { HttpError, data, errorOf, errorResponse, isJsonObject, parseUuid, requestIdOf } from "./http.ts";
import type { JsonObject } from "./http.ts";
import { resolveEnabled } from "./plugins.ts";
import type { ResolvedPlugin } from "./plugins.ts";
import { callPushAppTool } from "./push-app.ts";
import type { AgentRunner, RunInput, RunOutcome } from "./runner.ts";
import { coreRuns, notifyCode } from "./core-runs.ts";
import { runLost } from "./run-lost.ts";
import type { LostReason } from "./run-lost.ts";
import type { CodePush } from "./core-runs.ts";
import type { EventKind, Session, SessionStore } from "./types.ts";
import { DEFAULT_CAPS, newParagraph, payField, terminalEnd, textField } from "./session-values.ts";
import type { Pay, RunCaps, RunEnd, ToolEnv } from "./session-values.ts";
import { Hub, noop, sse } from "./session-hub.ts";
import { approve, approveAction, discard, discardAction, propose, savePublish } from "./session-publish.ts";
import type { PublishDeps } from "./session-publish.ts";

/** A run slot expires after this long, so a run that died without releasing cannot hold its caps forever. */
const RUNNING_WINDOW_MS = 45 * 60_000;

export interface SessionHost {
  fetch(request: Request): Promise<Response>;
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) {return true;}
  return error instanceof Error && error.name === "AbortError";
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
  private readonly publishing: PublishDeps;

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
    this.publishing = { store, bucket, runner, tools, now, waitUntil, owned: (sessionId, userId) => this.owned(sessionId, userId) };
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
      return this.withLock(sessionId, () => approve(this.publishing, sessionId, userId, key, rid));
    }
    if (request.method === "POST" && url.pathname === "/publish/discard") {
      return this.withLock(sessionId, () => discard(this.publishing, sessionId, userId, rid));
    }
    if (request.method === "POST" && (url.pathname === "/actions/approve" || url.pathname === "/actions/discard")) {
      const body: unknown = await request.json().catch(() => null);
      const actionId = parseUuid(isJsonObject(body) && typeof body.actionId === "string" ? body.actionId : "") || "";
      if (url.pathname === "/actions/discard") {return this.withLock(sessionId, () => discardAction(this.publishing, sessionId, userId, actionId, rid));}
      const key = isJsonObject(body) && typeof body.idempotencyKey === "string" ? body.idempotencyKey : "";
      return this.withLock(sessionId, () => approveAction(this.publishing, sessionId, userId, actionId, key, rid));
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
    return sse(this.hub, this.store, this.now, sessionId, startSeq, rid, signal);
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
    if (bucket) {input.savePublish = (draft) => savePublish(this.publishing, bucket, session, draft);}
    if (bucket && session.repoFullName) {input.checkpoint = bucketCheckpoint(bucket, sessionId, this.now);}
    if (session.repoFullName) {input.proposeAction = (draft) => propose(this.publishing, sessionId, draft);}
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

  private async active(sessionId: string, userId: string, after: number, rid: string, signal?: AbortSignal): Promise<Response> {
    await this.withLock(sessionId, async () => {
      const session = await this.owned(sessionId, userId);
      if (session.status !== "running") {throw new HttpError(409, "NO_ACTIVE_STREAM", "no active stream");}
      if (!this.aborts.has(sessionId)) {
        await this.settleLost(sessionId, userId);
        throw new HttpError(409, "NO_ACTIVE_STREAM", "no active stream");
      }
    });
    return sse(this.hub, this.store, this.now, sessionId, after, rid, signal);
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

}

export function localHost(runtime: SessionRuntime): SessionHost {
  return { fetch: (request) => runtime.fetch(request) };
}
