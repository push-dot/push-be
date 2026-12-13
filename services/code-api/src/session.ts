/**
 * One Code session's live run. The Durable Object holds one of these so a
 * reconnect (GET stream/active) joins the same fan-out. Events are written
 * to the store before they are published, so a subscriber that arrives
 * mid-run replays from Postgres (or the memory store) and then follows live.
 */

import { HttpError, data, errorOf, errorResponse, isJsonObject, parseUuid, requestIdOf } from "./http.ts";
import type { JsonObject } from "./http.ts";
import { resolveEnabled } from "./plugins.ts";
import type { ResolvedPlugin } from "./plugins.ts";
import { callPushAppTool } from "./push-app.ts";
import type { AgentRunner, RunInput } from "./runner.ts";
import type { CodeEvent, EventKind, Session, SessionStore } from "./types.ts";

export interface ToolEnv {
  secret: string;
  origin: string;
  binding?: { fetch(input: Request): Promise<Response> };
  fetchImpl: typeof fetch;
  nowMs: () => number;
}

export interface SessionHost {
  fetch(request: Request): Promise<Response>;
}

const encoder = new TextEncoder();

function noop(): void {}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) {return true;}
  return error instanceof Error && error.name === "AbortError";
}

function frame(event: CodeEvent): string {
  const body = { ...event.payload, type: event.kind, seq: event.seq, at: event.createdAt };
  return `id: ${event.seq}\ndata: ${JSON.stringify(body)}\n\n`;
}

class Hub {
  private readonly listeners = new Map<string, Set<(event: CodeEvent) => void>>();
  private readonly idle = new Map<string, Set<() => void>>();

  subscribe(id: string, fn: (event: CodeEvent) => void): () => void {
    const set = this.listeners.get(id) ?? new Set();
    set.add(fn);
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
    for (const fn of this.listeners.get(id) ?? []) {fn(event);}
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
  private readonly gates = new Map<string, Promise<void>>();
  private readonly hub = new Hub();
  private readonly store: SessionStore;
  private readonly runner: AgentRunner;
  private readonly now: () => Date;
  private readonly tools: ToolEnv;
  private readonly waitUntil: ((promise: Promise<unknown>) => void) | undefined;

  constructor(
    store: SessionStore,
    runner: AgentRunner,
    now: () => Date,
    tools: ToolEnv,
    waitUntil?: (promise: Promise<unknown>) => void,
  ) {
    this.store = store;
    this.runner = runner;
    this.now = now;
    this.tools = tools;
    this.waitUntil = waitUntil;
  }

  fetch(request: Request): Promise<Response> {
    const rid = requestIdOf(request);
    return this.route(request, rid).catch((error: unknown) => {
      if (error instanceof HttpError) {return errorOf(error, rid);}
      console.error(`code session failed: ${error instanceof Error ? error.message : String(error)}`);
      return errorResponse(500, "INTERNAL", "internal error", rid);
    });
  }

  private async route(request: Request, rid: string): Promise<Response> {
    const url = new URL(request.url);
    const userId = parseUuid(request.headers.get("x-push-act-as") || "") || "";
    const sessionId = parseUuid(request.headers.get("x-code-session") || "") || "";
    if (request.method === "POST" && url.pathname === "/start") {
      const text = textField(await request.json().catch(() => null));
      await this.begin(sessionId, userId, text, false);
      return data(202, { id: sessionId, status: "running" }, rid);
    }
    if (request.method === "POST" && url.pathname === "/message") {
      const text = textField(await request.json().catch(() => null));
      return this.begin(sessionId, userId, text, true, rid);
    }
    if (request.method === "GET" && url.pathname === "/active") {
      const header = request.headers.get("last-event-id") || "0";
      const after = /^\d+$/.test(header) ? Number(header) : 0;
      return this.active(sessionId, userId, after, rid);
    }
    if (request.method === "POST" && url.pathname === "/cancel") {
      return this.cancel(sessionId, userId, rid);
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

  private async begin(sessionId: string, userId: string, text: string, stream: boolean, rid = ""): Promise<Response> {
    const startSeq = await this.withLock(sessionId, () => this.admit(sessionId, userId, text));
    if (!stream) {return data(202, { id: sessionId, status: "running" }, rid);}
    return this.sse(sessionId, startSeq, rid);
  }

  private async admit(sessionId: string, userId: string, text: string): Promise<number> {
    const session = await this.owned(sessionId, userId);
    if (session.status === "running") {throw new HttpError(409, "SESSION_BUSY", "session is already running");}
    const prompt = text.trim();
    if (!prompt) {throw new HttpError(400, "VALIDATION_ERROR", "text is required", { field: "text" });}
    if (prompt.length > 20_000) {throw new HttpError(400, "VALIDATION_ERROR", "text is too long", { field: "text" });}
    const startSeq = await this.store.maxEventSeq(sessionId);
    const at = this.now().toISOString();
    const ac = new AbortController();
    this.aborts.set(sessionId, ac);
    try {
      await this.store.addMessage({ id: crypto.randomUUID(), sessionId, role: "user", body: prompt, at });
      await this.store.setStatus(sessionId, "running", at);
    } catch (error) {
      this.aborts.delete(sessionId);
      throw error;
    }
    const task = this.execute(sessionId, userId, prompt, ac);
    this.finished.set(sessionId, task);
    this.waitUntil?.(task);
    void task.catch((error: unknown) => {
      console.error(`code session ${sessionId} failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    return startSeq;
  }

  private async execute(sessionId: string, userId: string, prompt: string, ac: AbortController): Promise<void> {
    const tokens: Array<string> = [];
    try {
      const plugins = await resolveEnabled(this.store, userId, this.now().toISOString());
      const outcome = await this.runner.run(this.runInput(sessionId, userId, prompt, plugins, ac.signal), async (event) => {
        if (ac.signal.aborted) {return;}
        if (event.kind === "token" && typeof event.payload.text === "string") {tokens.push(event.payload.text);}
        await this.persist(sessionId, event.kind, event.payload);
      }, ac.signal);
      if (ac.signal.aborted || outcome === "cancelled") {
        await this.persist(sessionId, "cancelled", { reason: "client" });
        await this.store.setStatus(sessionId, "idle", this.now().toISOString());
        return;
      }
      if (outcome === "waiting_input") {
        await this.store.setStatus(sessionId, "waiting_input", this.now().toISOString());
        return;
      }
      if (outcome === "failed") {
        await this.store.setStatus(sessionId, "failed", this.now().toISOString());
        return;
      }
      if (tokens.length) {
        await this.store.addMessage({
          id: crypto.randomUUID(), sessionId, role: "assistant", body: tokens.join(""), at: this.now().toISOString(),
        });
      }
      await this.store.setStatus(sessionId, "completed", this.now().toISOString());
    } catch (error) {
      if (isAbort(error, ac.signal)) {
        await this.persist(sessionId, "cancelled", { reason: "client" });
        await this.store.setStatus(sessionId, "idle", this.now().toISOString());
        return;
      }
      const message = error instanceof Error ? error.message : "run failed";
      await this.persist(sessionId, "error", { message: message.slice(0, 500) });
      await this.store.setStatus(sessionId, "failed", this.now().toISOString());
    } finally {
      this.aborts.delete(sessionId);
      this.finished.delete(sessionId);
      this.hub.markIdle(sessionId);
    }
  }

  private runInput(sessionId: string, userId: string, prompt: string, plugins: Array<ResolvedPlugin>, signal: AbortSignal): RunInput {
    const input: RunInput = { sessionId, userId, prompt, plugins };
    const pushApp = plugins.some((plugin) => plugin.id === "push-app");
    const secret = this.tools.secret.trim();
    const origin = this.tools.origin.trim();
    if (pushApp && secret && (origin || this.tools.binding)) {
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

  private async persist(sessionId: string, kind: EventKind, payload: JsonObject): Promise<void> {
    const event = await this.store.addEvent({ sessionId, kind, payload, at: this.now().toISOString() });
    this.hub.publish(sessionId, event);
  }

  private async settleLost(sessionId: string): Promise<void> {
    await this.persist(sessionId, "cancelled", { reason: "lost" });
    await this.store.setStatus(sessionId, "idle", this.now().toISOString());
  }

  private async active(sessionId: string, userId: string, after: number, rid: string): Promise<Response> {
    await this.withLock(sessionId, async () => {
      const session = await this.owned(sessionId, userId);
      if (session.status !== "running") {throw new HttpError(409, "NO_ACTIVE_STREAM", "no active stream");}
      if (!this.aborts.has(sessionId)) {
        await this.settleLost(sessionId);
        throw new HttpError(409, "NO_ACTIVE_STREAM", "no active stream");
      }
    });
    return this.sse(sessionId, after, rid);
  }

  private async cancel(sessionId: string, userId: string, rid: string): Promise<Response> {
    let live = false;
    await this.withLock(sessionId, async () => {
      const session = await this.owned(sessionId, userId);
      if (session.status !== "running") {throw new HttpError(409, "NOT_RUNNING", "session is not running");}
      const ac = this.aborts.get(sessionId);
      if (!ac) {
        await this.settleLost(sessionId);
        return;
      }
      ac.abort();
      live = true;
    });
    if (live) {await this.finished.get(sessionId)?.catch(() => undefined);}
    const fresh = await this.store.getSession(sessionId);
    return data(200, { id: sessionId, status: fresh?.status ?? "idle" }, rid);
  }

  private sse(sessionId: string, afterSeq: number, rid: string): Response {
    let cursor = afterSeq;
    let unsub: () => void = noop;
    let offIdle: () => void = noop;
    let closed = false;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const buffered: Array<CodeEvent> = [];
        let replaying = true;
        let idle = false;
        const stop = (): void => {
          if (closed) {return;}
          closed = true;
          unsub();
          offIdle();
          try { controller.close(); } catch { /* the client already hung up */ }
        };
        const send = (event: CodeEvent): void => {
          if (closed || event.seq <= cursor) {return;}
          cursor = event.seq;
          try {
            controller.enqueue(encoder.encode(frame(event)));
          } catch {
            stop();
          }
        };
        unsub = this.hub.subscribe(sessionId, (event) => {
          if (replaying) {buffered.push(event);}
          else {send(event);}
        });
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
        });
      },
      cancel: () => { unsub(); offIdle(); closed = true; },
    });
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
