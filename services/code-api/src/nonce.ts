/**
 * Replay nonces live in one Durable Object so every isolate sees the same
 * set. A nonce is kept until the signature window ends.
 */

import { CODE_SIG_WINDOW_MS } from "./hmac.ts";
import { isJsonObject } from "./http.ts";
import type { SessionNamespace } from "./types.ts";

export interface NonceStore {
  /** Returns "replay" when this nonce was already accepted and has not expired. */
  claim(nonce: string, nowMs: number): Promise<"ok" | "replay">;
}

export class MemoryNonceStore implements NonceStore {
  private readonly expires = new Map<string, number>();

  claim(nonce: string, nowMs: number): Promise<"ok" | "replay"> {
    const until = this.expires.get(nonce);
    if (until !== undefined && until > nowMs) {return Promise.resolve("replay");}
    this.expires.set(nonce, nowMs + CODE_SIG_WINDOW_MS);
    return Promise.resolve("ok");
  }
}

interface NonceStorage {
  get(key: string): Promise<number | undefined>;
  put(key: string, value: number): Promise<void>;
  delete(key: string): Promise<boolean>;
  list(): Promise<Map<string, number>>;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number): Promise<void>;
}

interface NonceState {
  storage: NonceStorage;
}

export class CodeNonce {
  private readonly storage: NonceStorage;

  constructor(state: NonceState) {
    this.storage = state.storage;
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") {return new Response(null, { status: 405 });}
    const body: unknown = await request.json().catch(() => null);
    const nonce = isJsonObject(body) && typeof body.nonce === "string" ? body.nonce : "";
    const nowMs = isJsonObject(body) && typeof body.nowMs === "number" ? body.nowMs : Date.now();
    if (!nonce) {return Response.json({ result: "ok" }, { status: 400 });}
    const until = await this.storage.get(nonce);
    if (until !== undefined && until > nowMs) {
      return Response.json({ result: "replay" });
    }
    const expires = nowMs + CODE_SIG_WINDOW_MS;
    await this.storage.put(nonce, expires);
    if (await this.storage.getAlarm() === null) {await this.storage.setAlarm(expires);}
    return Response.json({ result: "ok" });
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    const all = await this.storage.list();
    let next = 0;
    for (const [key, expires] of all) {
      if (expires <= now) {await this.storage.delete(key);}
      else {next = next === 0 ? expires : Math.min(next, expires);}
    }
    if (next) {await this.storage.setAlarm(next);}
  }
}

export function nonceStoreFrom(namespace: SessionNamespace): NonceStore {
  const stub = namespace.get(namespace.idFromName("replay"));
  return {
    async claim(nonce: string, nowMs: number): Promise<"ok" | "replay"> {
      const res = await stub.fetch(new Request("https://code-nonce/claim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ nonce, nowMs }),
      }));
      const payload: unknown = await res.json().catch(() => null);
      if (isJsonObject(payload) && payload.result === "replay") {return "replay";}
      if (!res.ok) {throw new Error("nonce store failed");}
      return "ok";
    },
  };
}
