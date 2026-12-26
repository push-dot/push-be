import { errorForLog } from "./error-log.ts";
import type { CodeEvent, SessionStore } from "./types.ts";
import { ignored } from "./ignored.ts";

const encoder = new TextEncoder();

/** The comment line the keepalive writes. Clients ignore it; a write to a gone client fails. */
const PING = ": ping\n\n";

/** A quiet run emits nothing for minutes, so the open stream is pinged this often to see whether its reader still pulls. */
const KEEPALIVE_MS = 5000;

/** A stream whose reader has not pulled for this long counts as gone: the client hung up without a cancel reaching us. */
const STALL_MS = 15_000;

export function noop(): void {}

function frame(event: CodeEvent): string {
  const body = { ...event.payload, type: event.kind, seq: event.seq, at: event.createdAt };
  return `id: ${event.seq}\ndata: ${JSON.stringify(body)}\n\n`;
}

export class Hub {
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

/** The session's events from `afterSeq`: what is stored, then the live ones. */
export function sse(hub: Hub, store: SessionStore, now: () => Date, sessionId: string, afterSeq: number, rid: string, signal?: AbortSignal): Response {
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
        try { controller.close(); } catch { ignored("the client has hung up already"); }
      };
      let stalledAt: number | null = null;
      drained = () => { stalledAt = null; };
      const send = (event: CodeEvent): void => {
        if (closed || event.seq <= cursor) {return;}
        cursor = event.seq;
        try {
          controller.enqueue(encoder.encode(frame(event)));
          if ((controller.desiredSize ?? 0) <= 0) {stalledAt ??= now().getTime();}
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
          const at = now().getTime();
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
          const at = now().getTime();
          controller.enqueue(encoder.encode(PING));
          if ((controller.desiredSize ?? 0) <= 0) {stalledAt ??= at;}
          // A run can end with no push, so nothing would probe this listener: close it here.
          if (stalledAt !== null && at - stalledAt > STALL_MS) {stop();}
        } catch {
          stop();
        }
      }, KEEPALIVE_MS);
      unsub = hub.subscribe(sessionId, (event) => {
        if (replaying) {buffered.push(event);}
        else {send(event);}
      }, probe);
      if (signal?.aborted) {stop();}
      else {signal?.addEventListener("abort", stop, { once: true });}
      offIdle = hub.onIdle(sessionId, () => {
        idle = true;
        if (!replaying) {stop();}
      });
      void store.eventsAfter(sessionId, cursor).then(async (events) => {
        for (const event of events) {send(event);}
        replaying = false;
        for (const event of buffered) {send(event);}
        buffered.length = 0;
        if (idle) {
          stop();
          return;
        }
        const session = await store.getSession(sessionId);
        if (!session || session.status !== "running") {stop();}
      }).catch((error: unknown) => {
        console.error(`code session ${sessionId} events not streamed: ${errorForLog(error)}`);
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
