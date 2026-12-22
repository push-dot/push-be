import type { BrowserWorker } from "@cloudflare/playwright";

export type JsonValue = string | number | boolean | null | Array<JsonValue> | JsonObject;
export type JsonObject = { [key: string]: JsonValue };

/** Bindings and values the Worker and the Durable Object share. */

export interface DurableObjectStub {
  fetch(request: Request): Promise<Response>;
}

export interface DurableObjectNamespace {
  getByName(name: string): DurableObjectStub;
}

export interface ServiceBinding {
  fetch(input: Request): Promise<Response>;
}

export interface BrowserEnv {
  /** Browser Run binding passed to @cloudflare/playwright launch(). */
  BROWSER?: BrowserBinding;
  BROWSER_SESSIONS?: DurableObjectNamespace;
  /** One object for the whole account: the monthly browser time and the open leases. */
  BROWSER_BUDGET?: DurableObjectNamespace;
  /** Site login and form filling. Only "true" opens /session/*; those sessions take no lease yet. */
  BROWSER_SITE_ACTIONS_ENABLED?: string;
  /** core-api service binding. Preferred over CORE_ORIGIN. */
  CORE?: ServiceBinding;
  CORE_ORIGIN?: string;
  BROWSER_HMAC_SECRET?: string;
  INTERNAL_API_SECRET?: string;
  APP_ENV?: string;
  BROWSER_KEEP_ALIVE_MS?: string;
  BROWSER_IDLE_MS?: string;
}

export type BrowserBinding = BrowserWorker & {
  closeSession?: (sessionId: string) => Promise<void>;
};

export type StorageEntry = {
  name?: string;
  domain?: string;
  value?: string;
  path?: string;
  origin?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: string;
  localStorage?: Array<{ name: string; value: string }>;
};

export interface StorageState {
  cookies: Array<StorageEntry>;
  origins: Array<StorageEntry>;
}

export type FormField = {
  label: string;
  kind: "text" | "select" | "check" | "secret";
  /** Non-secret values only. A secret is always "••••" or "". */
  value: string;
  present?: boolean;
  length?: number;
};

export type FormState = {
  url: string;
  fields: Array<FormField>;
};

export type Snapshot = {
  url: string;
  title: string;
  text: string;
  elements: Array<{ i: number; role: string; label: string; field?: string }>;
  form: FormState;
  formHash: string;
};

export type ActionResult =
  | { status: "ok"; snapshot: Snapshot }
  | { status: "blocked"; reason: string }
  | { status: "left_site" }
  | { status: "not_found" }
  | { status: "refused"; reason: string }
  | { status: "changed"; snapshot: Snapshot }
  | { status: "submitted"; snapshot: Snapshot | null }
  | { status: "closed" }
  | { status: "live_view"; url: string; expiresInMs: number };