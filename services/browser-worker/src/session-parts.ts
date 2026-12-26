import type { BrowserActionInput, BrowserUsageInput } from "./core.ts";
import type { BrowserDriver } from "./driver.ts";
import { isRecord } from "./policy.ts";
import type { ActionResult, BrowserEnv, StorageState } from "./types.ts";

export interface DoStorage {
  get(key: string): Promise<StoredValue>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  setAlarm(time: number): Promise<void>;
  getAlarm(): Promise<number | null>;
}

export interface DoState {
  storage: DoStorage;
  waitUntil(promise: Promise<unknown>): void;
}

export type StoredSession = {
  domain: string;
  sessionId: string | null;
  snapshotId: string | null;
  /** Whose browser it is and since when it is open: an object that restarted still closes and charges it. */
  userId: string;
  chargeId: string;
  openedAt: number;
  lastUsed: number;
};

/** Time that could not be reported to core yet. */
export type Unpaid = BrowserUsageInput & { userId: string };

/** What a submit under one approval came to; "unknown" from just before the click until then. */
export type SubmitMark = Extract<ActionResult, { status: "unknown" | "refused" | "submitted" }>;

export type StoredValue = StoredSession | Array<Unpaid> | SubmitMark | number | null;

export interface CoreLike {
  loadStorage(domain: string): Promise<StorageState>;
  saveStorage(domain: string, state: StorageState): Promise<void>;
  recordAction(input: BrowserActionInput): Promise<void>;
  recordUsage(input: BrowserUsageInput): Promise<boolean>;
}

export type SessionOptions = {
  driverFactory?: (env: BrowserEnv) => BrowserDriver;
  now?: () => number;
  coreFactory?: (env: BrowserEnv, userId: string) => CoreLike;
};

export const DEFAULT_KEEP_ALIVE_MS = 600_000;
export const DEFAULT_IDLE_MS = 300_000;
export const ALARM_MS = 60_000;
export const MAX_FIELD_VALUE = 2000;
export const HANDOVER_MS = 10 * 60_000;

export const json = (body: unknown, status = 200): Response => Response.json(body, { status });

type FieldValue = string | number | boolean | object | null | undefined;

export const field = (body: unknown, key: string): FieldValue => {
  const value = isRecord(body) ? body[key] : undefined;
  if (value === null || value === undefined) {return value;}
  return typeof value === "object" || typeof value === "string" || typeof value === "number"
    || typeof value === "boolean" ? value : undefined;
};
