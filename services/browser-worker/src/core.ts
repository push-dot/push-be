/** Calls from the browser session back to core-api: encrypted cookies and browser_actions.
 *
 * Uses the same act-as header pair as the AI worker's internal calls. Cookie values and
 * form values never appear in a log line or an action row.
 */

import { filterStorageState, isRecord } from "./policy.ts";
import type { BrowserEnv, StorageState } from "./types.ts";

export type BrowserActionInput = {
  action: string;
  origin: string;
  path: string;
  elementLabel?: string;
  outcome: string;
  refusalReason?: string;
  approvalId?: string;
  snapshotId?: string;
  formHash?: string;
  fieldLabels?: Array<string>;
};

/** `id` stays the same for one browser, so a report that comes twice is charged once. */
export type BrowserUsageInput = { id: string; ms: number; jobId: string | null };

const EMPTY: StorageState = { cookies: [], origins: [] };

export class CoreClient {
  private readonly env: BrowserEnv;
  private readonly userId: string;
  private readonly fetchImpl: typeof fetch;

  constructor(env: BrowserEnv, userId: string, fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.env = env;
    this.userId = userId;
    this.fetchImpl = fetchImpl;
  }

  private async call(method: string, path: string, body?: unknown): Promise<Response> {
    const secret = (this.env.INTERNAL_API_SECRET || "").trim();
    if (!secret) {throw new Error("INTERNAL_API_SECRET is not configured");}
    const headers = new Headers({
      "x-push-internal-secret": secret,
      "x-push-act-as": this.userId,
    });
    let payload: string | undefined;
    if (body !== undefined) {
      headers.set("content-type", "application/json");
      payload = JSON.stringify(body);
    }
    const request = new Request(`https://core.internal${path}`, {
      method,
      headers,
      body: payload,
    });
    if (this.env.CORE) {return this.env.CORE.fetch(request);}
    const origin = (this.env.CORE_ORIGIN || "").replace(/\/$/, "");
    if (!origin) {throw new Error("CORE binding is not configured");}
    return this.fetchImpl(new Request(origin + path, request));
  }

  async loadStorage(domain: string): Promise<StorageState> {
    const response = await this.call(
      "GET",
      `/api/v1/internal/vault/site-sessions/${encodeURIComponent(domain)}`,
    );
    if (response.status === 404) {return EMPTY;}
    if (!response.ok) {throw new Error(`core session load failed: ${response.status}`);}
    const body: unknown = await response.json().catch(() => ({}));
    const data = isRecord(body) && "data" in body ? body.data : body;
    return filterStorageState(data, domain);
  }

  async saveStorage(domain: string, state: StorageState): Promise<void> {
    const filtered = filterStorageState(state, domain);
    const response = await this.call(
      "PUT",
      `/api/v1/internal/vault/site-sessions/${encodeURIComponent(domain)}`,
      filtered,
    );
    if (!response.ok && response.status !== 204) {
      throw new Error(`core session save failed: ${response.status}`);
    }
  }

  /** How long a browser has been open. False: the user has no credits left for more. */
  async recordUsage(input: BrowserUsageInput): Promise<boolean> {
    const response = await this.call("POST", "/api/v1/internal/browser/usage", input);
    if (!response.ok) {throw new Error(`core usage record failed: ${response.status}`);}
    const body: unknown = await response.json();
    return !(isRecord(body) && isRecord(body.data) && body.data.creditsLeft === false);
  }

  async recordAction(input: BrowserActionInput): Promise<void> {
    const response = await this.call("POST", "/api/v1/internal/browser/actions", input);
    if (!response.ok && response.status !== 204) {
      throw new Error(`core action record failed: ${response.status}`);
    }
  }
}