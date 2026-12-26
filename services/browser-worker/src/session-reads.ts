import type { DriverSnapshot } from "./driver.ts";
import { detectBlocker, formHash, isRecord, sanitizeForm } from "./policy.ts";
import { DEFAULT_IDLE_MS, DEFAULT_KEEP_ALIVE_MS } from "./session-parts.ts";
import type { DoState, StoredSession } from "./session-parts.ts";
import type { BrowserEnv, Snapshot } from "./types.ts";

// What a browser session reads: its settings, its stored record and the page it shows. None of them changes it.

export function keepAliveMs(env: BrowserEnv): number {
  const raw = Number(env.BROWSER_KEEP_ALIVE_MS);
  return Number.isFinite(raw) && raw >= 10_000 && raw <= 600_000 ? raw : DEFAULT_KEEP_ALIVE_MS;
}

export function idleMs(env: BrowserEnv): number {
  const raw = Number(env.BROWSER_IDLE_MS);
  return Number.isFinite(raw) && raw >= 10_000 ? raw : DEFAULT_IDLE_MS;
}

export async function loadStored(state: DoState): Promise<StoredSession | null> {
  const raw: unknown = await state.storage.get("session");
  if (!isRecord(raw) || typeof raw.domain !== "string") {return null;}
  return {
    domain: raw.domain,
    sessionId: typeof raw.sessionId === "string" ? raw.sessionId : null,
    snapshotId: typeof raw.snapshotId === "string" ? raw.snapshotId : null,
    userId: typeof raw.userId === "string" ? raw.userId : "",
    chargeId: typeof raw.chargeId === "string" ? raw.chargeId : "",
    openedAt: Number(raw.openedAt) || 0,
    lastUsed: Number(raw.lastUsed) || 0,
  };
}

export function actionTarget(url: string, domain: string | null) {
  try {
    const parsed = new URL(url);
    // The query can carry form values; only the path is recorded.
    return { origin: parsed.origin, path: parsed.pathname };
  } catch {
    return { origin: `https://${domain}`, path: "" };
  }
}

export async function toSnapshot(raw: DriverSnapshot): Promise<Snapshot> {
  const form = sanitizeForm(raw.form);
  return {
    url: raw.url,
    title: raw.title.slice(0, 300),
    text: raw.text.replaceAll(/\s+/g, " ").trim().slice(0, 4000),
    elements: raw.elements.slice(0, 60).map((el) => {
      const base = {
        i: Number(el.i),
        role: String(el.role),
        label: String(el.label || "").slice(0, 80),
      };
      return el.field ? { ...base, field: String(el.field) } : base;
    }),
    form,
    formHash: await formHash(form),
  };
}

export async function blocker(raw: DriverSnapshot): Promise<"captcha" | "extra_auth" | null> {
  return detectBlocker(raw.text, raw.frameSrcs);
}
