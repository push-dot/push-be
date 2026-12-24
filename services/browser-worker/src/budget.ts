/** The one ledger of browser time. Every browser this Worker starts takes a lease here first.
 *
 * A lease reserves the longest time a render can cost, so the month can never pass the limit,
 * not even when a render dies without giving its lease back.
 */

import { isRecord } from "./policy.ts";

export const MONTH_LIMIT_MS = 8 * 60 * 60 * 1000;
export const MAX_SESSIONS = 2;
/** Longest render (40 s) plus the 60 s Cloudflare keeps an abandoned browser open. */
export const LEASE_MS = 100_000;

type Ledger = { month: string; usedMs: number; leases: Record<string, number> };

export interface BudgetStorage {
  get(key: string): Promise<Ledger | undefined>;
  put(key: string, value: Ledger): Promise<void>;
}

export type LeaseResult = { lease: string } | { code: "BROWSER_MONTH_LIMIT" | "BROWSER_BUSY" };

export class BrowserBudget {
  private readonly state: { storage: BudgetStorage };
  private readonly now: () => number;

  constructor(state: { storage: BudgetStorage }, _env?: unknown, now: () => number = () => Date.now()) {
    this.state = state;
    this.now = now;
  }

  private async load(): Promise<Ledger> {
    const now = this.now();
    const month = new Date(now).toISOString().slice(0, 7);
    const stored = await this.state.storage.get("ledger");
    const ledger: Ledger = stored?.month === month
      ? { ...stored, leases: { ...stored.leases } }
      : { month, usedMs: 0, leases: { ...stored?.leases } };
    for (const [lease, endsAt] of Object.entries(ledger.leases)) {
      if (endsAt <= now) {
        ledger.usedMs += LEASE_MS;
        delete ledger.leases[lease];
      }
    }
    return ledger;
  }

  async acquire(): Promise<LeaseResult> {
    const ledger = await this.load();
    const open = Object.keys(ledger.leases).length;
    if (ledger.usedMs + (open + 1) * LEASE_MS > MONTH_LIMIT_MS) {return { code: "BROWSER_MONTH_LIMIT" };}
    if (open >= MAX_SESSIONS) {return { code: "BROWSER_BUSY" };}
    const lease = crypto.randomUUID();
    ledger.leases[lease] = this.now() + LEASE_MS;
    await this.state.storage.put("ledger", ledger);
    return { lease };
  }

  async release(lease: string, usedMs: number): Promise<void> {
    const ledger = await this.load();
    // An expired lease was already charged in full.
    if (!(lease in ledger.leases)) {return;}
    delete ledger.leases[lease];
    ledger.usedMs += Math.min(LEASE_MS, Math.max(0, Math.ceil(usedMs)));
    await this.state.storage.put("ledger", ledger);
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/acquire") {return Response.json(await this.acquire());}
    if (path === "/release") {
      const body: unknown = await request.json();
      if (isRecord(body)) {await this.release(String(body.lease), Number(body.usedMs) || LEASE_MS);}
      return Response.json({ status: "ok" });
    }
    const { month, usedMs } = await this.load();
    return Response.json({ month, usedMs, limitMs: MONTH_LIMIT_MS });
  }
}
