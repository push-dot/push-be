/** One user's browser session, serialized by its Durable Object (J-30).
 *
 * The object owns the browser session id, so a restart reconnects instead of losing control.
 * Idle sessions are saved and closed by an alarm (J-28). Every mutating action is recorded in
 * core's append-only browser_actions table (I-10).
 */

import { CoreClient } from "./core.ts";
import type { BrowserActionInput, BrowserUsageInput } from "./core.ts";
import { CloudflareBrowserDriver, DriverError } from "./driver.ts";
import type { BrowserDriver, DriverSnapshot, FieldFill } from "./driver.ts";
import { errorForLog } from "./error-log.ts";
import {
  allowedDomainsFor,
  detectBlocker,
  filterStorageState,
  forbiddenAction,
  formHash,
  isRecord,
  normalizeDomain,
  sanitizeForm,
} from "./policy.ts";
import type { ActionResult, BrowserEnv, Snapshot, StorageState } from "./types.ts";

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

type StoredSession = {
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
type Unpaid = BrowserUsageInput & { userId: string };

export type StoredValue = StoredSession | Array<Unpaid> | number | null;

export interface CoreLike {
  loadStorage(domain: string): Promise<StorageState>;
  saveStorage(domain: string, state: StorageState): Promise<void>;
  recordAction(input: BrowserActionInput): Promise<void>;
  recordUsage(input: BrowserUsageInput): Promise<boolean>;
}

type SessionOptions = {
  driverFactory?: (env: BrowserEnv) => BrowserDriver;
  now?: () => number;
  coreFactory?: (env: BrowserEnv, userId: string) => CoreLike;
};

const DEFAULT_KEEP_ALIVE_MS = 600_000;
const DEFAULT_IDLE_MS = 300_000;
const ALARM_MS = 60_000;
const MAX_FIELD_VALUE = 2000;
const HANDOVER_MS = 10 * 60_000;

const json = (body: unknown, status = 200): Response => Response.json(body, { status });

type FieldValue = string | number | boolean | object | null | undefined;

const field = (body: unknown, key: string): FieldValue => {
  const value = isRecord(body) ? body[key] : undefined;
  if (value === null || value === undefined) {return value;}
  return typeof value === "object" || typeof value === "string" || typeof value === "number"
    || typeof value === "boolean" ? value : undefined;
};

export class BrowserSession {
  private readonly state: DoState;
  private readonly env: BrowserEnv;
  private readonly driverFactory: (env: BrowserEnv) => BrowserDriver;
  private readonly now: () => number;
  private readonly coreFactory: (env: BrowserEnv, userId: string) => CoreLike;
  private driver: BrowserDriver | null = null;
  private userId = "";
  private domain: string | null = null;
  private snapshotId: string | null = null;
  private lastUsed = 0;
  private chargeId = "";
  private openedAt = 0;
  /** The turn that uses the browser now. */
  private jobId: string | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(state: DoState, env: BrowserEnv, options: SessionOptions = {}) {
    this.state = state;
    this.env = env;
    this.driverFactory = options.driverFactory ?? ((e) => {
      if (!e.BROWSER) {throw new DriverError("NOT_CONFIGURED");}
      return new CloudflareBrowserDriver(e.BROWSER);
    });
    this.now = options.now ?? (() => Date.now());
    this.coreFactory = options.coreFactory ?? ((e, userId) => new CoreClient(e, userId));
  }

  /** J-30: one request at a time per user, including across concurrent callers. */
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  fetch(request: Request): Promise<Response> {
    return this.enqueue(() => this.handle(request));
  }

  alarm(): Promise<void> {
    return this.enqueue(() => this.expireIdle());
  }

  private keepAliveMs(): number {
    const raw = Number(this.env.BROWSER_KEEP_ALIVE_MS);
    return Number.isFinite(raw) && raw >= 10_000 && raw <= 600_000 ? raw : DEFAULT_KEEP_ALIVE_MS;
  }

  private idleMs(): number {
    const raw = Number(this.env.BROWSER_IDLE_MS);
    return Number.isFinite(raw) && raw >= 10_000 ? raw : DEFAULT_IDLE_MS;
  }

  private async ensureAlarm(): Promise<void> {
    if ((await this.state.storage.getAlarm()) === null) {
      await this.state.storage.setAlarm(this.now() + ALARM_MS);
    }
  }

  private async loadStored(): Promise<StoredSession | null> {
    const raw = await this.state.storage.get("session");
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

  private async persist(sessionId: string | null): Promise<void> {
    if (!this.domain) {return;}
    await this.state.storage.put("session", {
      domain: this.domain,
      sessionId,
      snapshotId: this.snapshotId,
      userId: this.userId,
      chargeId: this.chargeId,
      openedAt: this.openedAt,
      lastUsed: this.lastUsed,
    } satisfies StoredSession);
  }

  private async ensureDriver(): Promise<BrowserDriver> {
    if (this.driver) {return this.driver;}
    const stored = await this.loadStored();
    if (!stored) {throw new DriverError("NO_SESSION");}
    this.domain = stored.domain;
    this.snapshotId = stored.snapshotId;
    this.chargeId = stored.chargeId;
    this.openedAt = stored.openedAt;
    this.userId ||= stored.userId;
    const driver = this.driverFactory(this.env);
    if (stored.sessionId && (await driver.reconnect(stored.sessionId).catch(() => false))) {
      this.driver = driver;
      return driver;
    }
    await driver.close();
    // Cloudflare closed it: it was open for the user until it was idle for too long.
    await this.charge(stored.lastUsed + this.idleMs());
    this.chargeId = "";
    await this.state.storage.put("session", null);
    throw new DriverError("NO_SESSION");
  }

  /** Reports the time the browser has been open, to `until` at the latest. False: the user has no credits left. */
  private async charge(until = Number.POSITIVE_INFINITY): Promise<boolean> {
    if (!this.chargeId || !this.openedAt) {return true;}
    const ms = Math.max(1, Math.min(this.now(), until) - this.openedAt);
    const input = { id: this.chargeId, ms, jobId: this.jobId };
    try {
      return await this.core().recordUsage(input);
    } catch (error) {
      console.error("browser time not reported", errorForLog(error));
      const waiting = (await this.unpaid()).filter((one) => one.id !== input.id);
      await this.state.storage.put("unpaid", [...waiting, { ...input, userId: this.userId }]);
      await this.ensureAlarm();
      return true;
    }
  }

  private async unpaid(): Promise<Array<Unpaid>> {
    const raw = await this.state.storage.get("unpaid");
    return Array.isArray(raw) ? raw : [];
  }

  /** Core keeps the longest time of a browser, so a late report never takes anything back or twice. */
  private async payLate(): Promise<void> {
    const waiting = await this.unpaid();
    if (waiting.length === 0) {return;}
    const left: Array<Unpaid> = [];
    for (const { userId, ...input } of waiting) {
      try {
        await this.coreFactory(this.env, userId).recordUsage(input);
      } catch (error) {
        console.error("browser time not reported", errorForLog(error));
        left.push({ userId, ...input });
      }
    }
    await (left.length > 0 ? this.state.storage.put("unpaid", left) : this.state.storage.delete("unpaid"));
  }

  private core(): CoreLike {
    return this.coreFactory(this.env, this.userId);
  }

  private actionTarget(url: string) {
    try {
      const parsed = new URL(url);
      // The query can carry form values; only the path is recorded.
      return { origin: parsed.origin, path: parsed.pathname };
    } catch {
      return { origin: `https://${this.domain}`, path: "" };
    }
  }

  private async record(input: Omit<BrowserActionInput, "origin" | "path"> & { url?: string }): Promise<void> {
    if (!this.domain) {return;}
    const url = input.url || `https://${this.domain}/`;
    const { url: _url, ...rest } = input;
    try {
      await this.core().recordAction({ ...rest, ...this.actionTarget(url) });
    } catch (error) {
      console.error("browser action record failed", errorForLog(error));
    }
  }

  /** Fail-closed: append the attempted row before acting. Unlike record() this never swallows. */
  private async recordIntent(
    input: Omit<BrowserActionInput, "origin" | "path"> & { url?: string },
  ): Promise<void> {
    if (!this.domain) {return;}
    const url = input.url || `https://${this.domain}/`;
    const { url: _url, ...rest } = input;
    await this.core().recordAction({ ...rest, ...this.actionTarget(url), outcome: "attempted" });
  }

  private async inHandover(): Promise<boolean> {
    const until = await this.state.storage.get("handoverUntil");
    return typeof until === "number" && until > this.now();
  }

  private async snapshot(): Promise<Snapshot> {
    const driver = await this.ensureDriver();
    const raw = await driver.snapshot();
    return this.toSnapshot(raw);
  }

  private async toSnapshot(raw: DriverSnapshot): Promise<Snapshot> {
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

  private async blocker(raw: DriverSnapshot): Promise<"captcha" | "extra_auth" | null> {
    return detectBlocker(raw.text, raw.frameSrcs);
  }

  private async currentRaw(): Promise<{ driver: BrowserDriver; raw: DriverSnapshot }> {
    const driver = await this.ensureDriver();
    const raw = await driver.snapshot();
    return { driver, raw };
  }

  private newSnapshotId(): string {
    this.snapshotId = crypto.randomUUID();
    return this.snapshotId;
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    this.userId = request.headers.get("x-push-browser-user") || this.userId;
    this.lastUsed = this.now();
    if (request.method !== "POST") {return json({ error: { code: "NOT_FOUND" } }, 404);}
    const parsed: unknown = await request.json().catch(() => ({}));
    const body = isRecord(parsed) ? parsed : {};
    const { jobId } = body;
    if (typeof jobId === "string") {this.jobId = jobId;}
    const answer = await this.route(url.pathname, body);
    return this.driver && !(await this.charge()) ? this.usedUp(answer) : answer;
  }

  /** The step is done and its answer goes out; the browser closes because no credits are left for more. */
  private async usedUp(answer: Response): Promise<Response> {
    const result: unknown = await answer.json();
    await this.saveAndClose();
    await this.state.storage.put("session", null);
    return json(Object.fromEntries([...Object.entries(isRecord(result) ? result : {}), ["creditsUsedUp", true]]), answer.status);
  }

  private async route(path: string, body: unknown): Promise<Response> {
    try {
      switch (path) {
        case "/session/open":
          return await this.open(body);
        case "/session/snapshot":
          return await this.snapshotAction();
        case "/session/fill":
          return await this.fill(body);
        case "/session/submit":
          return await this.submit(body);
        case "/session/view":
          return await this.view();
        case "/session/live-view":
          return await this.liveView();
        case "/session/handover-end":
          await this.state.storage.delete("handoverUntil");
          return json({ status: "ok" });
        case "/session/close":
          return await this.close();
        default:
          return json({ error: { code: "NOT_FOUND" } }, 404);
      }
    } catch (error) {
      const code = error instanceof DriverError ? error.code : "BROWSER_ERROR";
      if (!(error instanceof DriverError)) {
        console.error("browser session error", errorForLog(error));
      }
      const status = code === "NO_SESSION" ? 404 : code === "BAD_ELEMENT" ? 400 : 500;
      return json({ error: { code } }, status);
    }
  }

  private async open(body: unknown): Promise<Response> {
    const domain = normalizeDomain(field(body, "domain"));
    if (!domain) {return json({ status: "refused", reason: "BAD_DOMAIN" } satisfies ActionResult);}
    const core = this.core();
    const storage = filterStorageState(await core.loadStorage(domain), domain);
    // Also one that a restarted object left open.
    if (await this.ensureDriver().catch(() => null)) {
      await this.saveAndClose();
    }
    const driver = this.driverFactory(this.env);
    const openedAt = this.now();
    try {
      await driver.open({
        domain,
        storage,
        keepAliveMs: this.keepAliveMs(),
        allowedDomains: allowedDomainsFor(domain),
      });
    } catch (error) {
      // Not opened for the user: nothing to charge, and nothing may stay open.
      await driver.close();
      throw error;
    }
    this.driver = driver;
    this.domain = domain;
    this.chargeId = crypto.randomUUID();
    this.openedAt = openedAt;
    this.newSnapshotId();
    await this.persist(driver.sessionId);
    await this.ensureAlarm();
    const snapshot = await this.snapshot();
    await this.record({ action: "open", url: snapshot.url, outcome: "ok" });
    return json({ status: "ok", snapshot, snapshotId: this.snapshotId });
  }

  private async snapshotAction(): Promise<Response> {
    const { raw } = await this.currentRaw();
    const blocked = await this.blocker(raw);
    if (blocked) {return json({ status: "blocked", reason: blocked } satisfies ActionResult);}
    const snapshot = await this.toSnapshot(raw);
    this.newSnapshotId();
    await this.persist(this.driver?.sessionId ?? null);
    return json({ status: "ok", snapshot, snapshotId: this.snapshotId });
  }

  private async fill(body: unknown): Promise<Response> {
    const driver = await this.ensureDriver();
    if (await this.inHandover()) {
      return json({ status: "refused", reason: "HANDOVER" } satisfies ActionResult);
    }
    if (field(body, "snapshotId") !== this.snapshotId) {
      return json({ status: "changed", snapshot: await this.snapshot(), snapshotId: this.snapshotId });
    }
    const rawFields = field(body, "fields");
    if (!isRecord(rawFields)) {
      return json({ status: "refused", reason: "BAD_FIELDS" } satisfies ActionResult);
    }
    const fields: Array<FieldFill> = [];
    for (const [label, value] of Object.entries(rawFields)) {
      if (typeof value !== "string" || value.length > MAX_FIELD_VALUE || !label.trim()) {
        return json({ status: "refused", reason: "BAD_FIELDS" } satisfies ActionResult);
      }
      fields.push({ label: label.slice(0, 80), value });
    }
    if (fields.length === 0 || fields.length > 40) {
      return json({ status: "refused", reason: "BAD_FIELDS" } satisfies ActionResult);
    }
    const before = await driver.snapshot();
    const blocked = await this.blocker(before);
    if (blocked) {return json({ status: "blocked", reason: blocked } satisfies ActionResult);}
    if (forbiddenAction("", before.url)) {
      return json({ status: "refused", reason: "FORBIDDEN_ACTION" } satisfies ActionResult);}
    try {
      await this.recordIntent({
        action: "fill",
        url: before.url,
        outcome: "attempted",
        snapshotId: this.snapshotId ?? undefined,
        fieldLabels: fields.map((item) => item.label),
      });
    } catch (error) {
      console.warn(`browser fill refused: intent audit unavailable (${error instanceof Error ? error.name : "Error"})`);
      return json({ status: "refused", reason: "AUDIT_UNAVAILABLE" } satisfies ActionResult);
    }
    try {
      await driver.fillFields(fields);
    } catch (error) {
      const code = error instanceof DriverError ? error.code : "FILL_FAILED";
      return json({ status: "refused", reason: code } satisfies ActionResult);
    }
    const snapshot = await this.snapshot();
    this.newSnapshotId();
    await this.persist(driver.sessionId);
    await this.record({
      action: "fill",
      url: snapshot.url,
      outcome: "ok",
      snapshotId: this.snapshotId ?? undefined,
      fieldLabels: fields.map((item) => item.label),
    });
    return json({ status: "ok", snapshot, snapshotId: this.snapshotId });
  }

  private async submit(body: unknown): Promise<Response> {
    const driver = await this.ensureDriver();
    if (await this.inHandover()) {
      return json({ status: "refused", reason: "HANDOVER" } satisfies ActionResult);
    }
    const rawLabel = field(body, "label");
    const rawApproval = field(body, "approvalId");
    const rawSnapshotId = field(body, "snapshotId");
    const rawFormHash = field(body, "formHash");
    const label = typeof rawLabel === "string" ? rawLabel.slice(0, 80) : "";
    const approvalId = typeof rawApproval === "string" ? rawApproval : "";
    if (!label || !/^[0-9a-f-]{36}$/i.test(approvalId)) {
      return json({ status: "refused", reason: "APPROVAL_REQUIRED" } satisfies ActionResult, 403);
    }
    const current = await driver.snapshot();
    const blocked = await this.blocker(current);
    if (blocked) {return json({ status: "blocked", reason: blocked } satisfies ActionResult);}
    if (rawSnapshotId !== this.snapshotId) {
      return json({ status: "changed", snapshot: await this.toSnapshot(current), snapshotId: this.snapshotId });
    }
    const form = sanitizeForm(current.form);
    const expected = await formHash(form);
    if (typeof rawFormHash !== "string" || rawFormHash !== expected) {
      return json({ status: "changed", snapshot: await this.toSnapshot(current), snapshotId: this.snapshotId });
    }
    if (forbiddenAction(label, current.url)) {
      await this.record({
        action: "submit",
        url: current.url,
        elementLabel: label,
        outcome: "refused",
        refusalReason: "FORBIDDEN_ACTION",
        approvalId,
      });
      return json({ status: "refused", reason: "FORBIDDEN_ACTION" } satisfies ActionResult);
    }
    try {
      await this.recordIntent({
        action: "submit",
        url: current.url,
        elementLabel: label,
        outcome: "attempted",
        approvalId,
        formHash: expected,
      });
    } catch (error) {
      console.warn(`browser submit refused: intent audit unavailable (${error instanceof Error ? error.name : "Error"})`);
      return json({ status: "refused", reason: "AUDIT_UNAVAILABLE" } satisfies ActionResult);
    }
    try {
      await driver.clickSubmit(label);
    } catch (error) {
      const code = error instanceof DriverError ? error.code : "CLICK_FAILED";
      return json({ status: "refused", reason: code } satisfies ActionResult);
    }
    const after = await driver.snapshot().catch(() => null);
    const snapshot = after ? await this.toSnapshot(after) : null;
    this.newSnapshotId();
    await this.persist(driver.sessionId);
    await this.record({
      action: "submit",
      url: after?.url || current.url,
      elementLabel: label,
      outcome: "submitted",
      approvalId,
      snapshotId: this.snapshotId ?? undefined,
      formHash: expected,
    });
    return json({ status: "submitted", snapshot } satisfies ActionResult);
  }

  private async view(): Promise<Response> {
    const { raw } = await this.currentRaw();
    const origin = (() => {
      try {
        return new URL(raw.url).origin;
      } catch {
        return "";
      }
    })();
    const frames = raw.frameSrcs
      .map((src) => {
        try {
          return new URL(src, raw.url).origin;
        } catch {
          return "";
        }
      })
      .filter(Boolean);
    return json({
      status: "ok",
      url: raw.url,
      origin,
      frames: [...new Set(frames)],
      text: raw.text.replaceAll(/\s+/g, " ").trim().slice(0, 8000),
    });
  }

  private async liveView(): Promise<Response> {
    const driver = await this.ensureDriver();
    const url = await driver.liveView("tab", 60_000);
    await this.state.storage.put("handoverUntil", this.now() + HANDOVER_MS);
    await this.record({ action: "live_view", outcome: "ok" });
    return json({ status: "live_view", url, expiresInMs: 60_000 } satisfies ActionResult);
  }

  private async saveAndClose(until?: number): Promise<void> {
    const driver = this.driver;
    const domain = this.domain;
    this.driver = null;
    this.domain = null;
    this.snapshotId = null;
    await this.state.storage.delete("handoverUntil");
    if (!driver) {return;}
    try {
      if (domain) {
        const state = filterStorageState(await driver.storageState(), domain);
        await this.core().saveStorage(domain, state);
      }
    } catch (error) {
      console.error("browser session save failed", errorForLog(error));
    } finally {
      await driver.close();
      await this.charge(until);
      this.chargeId = "";
    }
  }

  private async close(): Promise<Response> {
    await this.saveAndClose();
    await this.state.storage.put("session", null);
    return json({ status: "closed" } satisfies ActionResult);
  }

  private async expireIdle(): Promise<void> {
    await this.payLate();
    const stored = await this.loadStored();
    const idleAt = Math.max(this.lastUsed, stored?.lastUsed ?? 0) + this.idleMs();
    if (stored && this.now() >= idleAt && await this.ensureDriver().catch(() => null)) {
      // The minute until this alarm is ours, not the user's.
      await this.saveAndClose(idleAt);
      await this.state.storage.put("session", null);
    }
    if (await this.loadStored() || (await this.unpaid()).length > 0) {
      await this.state.storage.setAlarm(this.now() + ALARM_MS);
    }
  }
}
