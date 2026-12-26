/** The browser operations the Durable Object needs.
 *
 * The default implementation drives Browser Run through @cloudflare/playwright. Tests inject a
 * fake driver, so session policy, serialization and hashing are exercised without a browser.
 */

import type { Browser, BrowserContext, Frame, Locator, Page } from "@cloudflare/playwright";

import {
  ELEMENTS_JS,
  FORM_JS,
  IFRAME_SRCS_JS,
  MASK_BY_LABEL_JS,
  MASK_SELECTORS,
  PAGE_TEXT_JS,
  isPrivateHost,
  isRecord,
  normalizeStorageState,
  sanitizeForm,
} from "./policy.ts";
import type { BrowserBinding, FormState, StorageState } from "./types.ts";
import { errorForLog } from "./error-log.ts";
import { ignored } from "./ignored.ts";

export class DriverError extends Error {
  code: string;

  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export type DriverOpenOptions = {
  domain: string;
  storage: StorageState;
  keepAliveMs: number;
  allowedDomains: Array<string>;
};

export type DriverSnapshot = {
  url: string;
  title: string;
  text: string;
  elements: Array<{ i: number; role: string; label: string; field?: string }>;
  form: FormState;
  frameSrcs: Array<string>;
};

export type FieldFill = { label: string; value: string };

type ElementInfo = { tag?: string; type?: string; label?: string; inForm?: boolean };
type SnapshotElement = { i: number; role: string; label: string; field?: string };

const isSnapshotElement = (value: unknown): value is SnapshotElement => (
  isRecord(value)
  && typeof value.i === "number"
  && typeof value.role === "string"
  && typeof value.label === "string"
  && (value.field === undefined || typeof value.field === "string")
);

export interface BrowserDriver {
  readonly sessionId: string | null;
  open(options: DriverOpenOptions): Promise<void>;
  /** Reattach to a Browser Run session after a Durable Object restart. */
  reconnect(sessionId: string): Promise<boolean>;
  snapshot(): Promise<DriverSnapshot>;
  /** Fill by the labels of the latest snapshot. Secret and file fields are refused. */
  fillFields(fields: Array<FieldFill>): Promise<void>;
  /** Click the submit control with this exact label from the latest snapshot. */
  clickSubmit(label: string): Promise<void>;
  screenshotMasked(): Promise<Uint8Array>;
  liveView(mode: "tab" | "full" | "devtools", expiresInMs: number): Promise<string>;
  storageState(): Promise<StorageState>;
  close(): Promise<void>;
}

const GOTO_TIMEOUT_MS = 30_000;
const FILL_TIMEOUT_MS = 5000;

export class CloudflareBrowserDriver implements BrowserDriver {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private elements: Array<{ i: number; role: string; label: string; field?: string }> = [];
  private readonly binding: BrowserBinding;

  constructor(binding: BrowserBinding) {
    this.binding = binding;
  }

  get sessionId(): string | null {
    try {
      return this.browser?.sessionId() ?? null;
    } catch {
      return null;
    }
  }

  private get activePage(): Page {
    if (!this.page) {throw new DriverError("NO_SESSION");}
    return this.page;
  }

  private locator(i: number): Locator {
    return this.activePage.locator(`[data-push-idx="${i}"]`);
  }

  /** Block navigations (redirect hops included) to private, loopback and metadata addresses. */
  private async guardPage(page: Page): Promise<void> {
    await page.route("**/*", (route) => {
      const request = route.request();
      if (!request.isNavigationRequest()) {return route.continue();}
      let host: string;
      try {
        host = new URL(request.url()).hostname.replaceAll(/^\[|\]$/g, "");
      } catch {
        return route.abort("blockedbyclient");
      }
      return isPrivateHost(host) ? route.abort("blockedbyclient") : route.continue();
    });
  }

  async open(options: DriverOpenOptions): Promise<void> {
    const { launch } = await import("@cloudflare/playwright");
    // No userAgent option: a person signs in in these sessions, so the browser keeps its default and Browser Run
    // identifies itself. Only the page reader (render.ts) goes by PushBot's name.
    this.browser = await launch(this.binding, {
      keep_alive: options.keepAliveMs,
      guardrails: { allowedDomains: options.allowedDomains },
    });
    this.context = await this.browser.newContext({
      storageState: {
        cookies: options.storage.cookies.map((cookie) => ({
          name: cookie.name ?? "",
          value: cookie.value ?? "",
          domain: cookie.domain ?? "",
          path: cookie.path ?? "/",
          expires: cookie.expires ?? -1,
          httpOnly: cookie.httpOnly ?? false,
          secure: cookie.secure ?? true,
          sameSite: cookie.sameSite === "None" || cookie.sameSite === "Strict" ? cookie.sameSite : "Lax",
        })),
        origins: options.storage.origins.map((origin) => ({
          origin: origin.origin ?? "",
          localStorage: origin.localStorage ?? [],
        })),
      },
    });
    this.page = await this.context.newPage();
    await this.guardPage(this.page);
    await this.page.goto(`https://${options.domain}/`, {
      waitUntil: "domcontentloaded",
      timeout: GOTO_TIMEOUT_MS,
    });
  }

  async reconnect(sessionId: string): Promise<boolean> {
    const { connect } = await import("@cloudflare/playwright");
    const browser = await connect(this.binding, sessionId);
    const context = browser.contexts()[0];
    if (!context) {
      await browser.close();
      return false;
    }
    this.browser = browser;
    this.context = context;
    this.page = context.pages()[0] ?? (await context.newPage());
    await this.guardPage(this.page);
    return true;
  }

  async snapshot(): Promise<DriverSnapshot> {
    const page = this.activePage;
    const frameSrcs: Array<string> = [];
    for (const frame of page.frames()) {
      try {
        const srcs: unknown = await frame.evaluate(IFRAME_SRCS_JS);
        if (Array.isArray(srcs)) {frameSrcs.push(...srcs.map(String));}
      } catch {
        ignored("a frame that navigated away is not part of this snapshot");
      }
    }
    const [title, text, elements, form] = await Promise.all([
      page.title(),
      page.evaluate(PAGE_TEXT_JS),
      page.evaluate(ELEMENTS_JS),
      page.evaluate(FORM_JS),
    ]);
    this.elements = Array.isArray(elements) ? elements.filter(isSnapshotElement) : [];
    return {
      url: page.url(),
      title: String(title || ""),
      text: String(text || ""),
      elements: this.elements,
      form: sanitizeForm(form),
      frameSrcs,
    };
  }

  private async elementInfo(i: number): Promise<ElementInfo> {
    const locator = this.locator(i);
    if ((await locator.count()) === 0) {throw new DriverError("BAD_ELEMENT");}
    const info: unknown = await locator.evaluate(
      `(el) => ({
        tag: el.tagName.toLowerCase(),
        type: (el.getAttribute('type') || '').toLowerCase(),
        label: el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || '',
        inForm: !!el.form,
      })`,
    );
    if (!isRecord(info)) {return {};}
    return {
      tag: typeof info.tag === "string" ? info.tag : undefined,
      type: typeof info.type === "string" ? info.type : undefined,
      label: typeof info.label === "string" ? info.label : undefined,
      inForm: info.inForm === true,
    };
  }

  async fillFields(fields: Array<FieldFill>): Promise<void> {
    for (const { label, value } of fields) {
      const element = this.elements.find((item) => item.label === label);
      if (!element || element.role !== "input") {throw new DriverError("BAD_ELEMENT");}
      if (element.field === "secret" || element.field === "file") {
        throw new DriverError("SECRET_FIELD");
      }
      const info = await this.elementInfo(element.i);
      const tag = String(info.tag || "");
      const type = String(info.type || "");
      const locator = this.locator(element.i);
      try {
        if (tag === "select") {
          await locator.selectOption({ label: value }, { timeout: FILL_TIMEOUT_MS });
        } else if (type === "checkbox" || type === "radio") {
          if (value === "true") {await locator.check({ timeout: FILL_TIMEOUT_MS });}
          else if (value === "false") {await locator.uncheck({ timeout: FILL_TIMEOUT_MS });}
          else {throw new DriverError("BAD_ELEMENT");}
        } else if (type === "date") {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {throw new DriverError("BAD_ELEMENT");}
          await locator.fill(value, { timeout: FILL_TIMEOUT_MS });
        } else if (tag === "input" || tag === "textarea") {
          if (["file", "hidden", "submit", "image", "button", "reset"].includes(type)) {
            throw new DriverError("BAD_ELEMENT");
          }
          await locator.fill(value, { timeout: FILL_TIMEOUT_MS });
        } else {
          throw new DriverError("BAD_ELEMENT");
        }
      } catch (error) {
        if (error instanceof DriverError) {throw error;}
        console.warn("browser field not filled", errorForLog(error));
        throw new DriverError("FILL_FAILED");
      }
    }
  }

  async clickSubmit(label: string): Promise<void> {
    const element = this.elements.find((item) => item.label === label);
    if (!element) {throw new DriverError("BAD_ELEMENT");}
    const info = await this.elementInfo(element.i);
    if (info.tag === "input" && ["text", "email", "password", "search", "tel", "url"].includes(String(info.type))) {
      throw new DriverError("BAD_ELEMENT");
    }
    try {
      await this.locator(element.i).click({ timeout: 10_000 });
      await this.activePage.waitForLoadState("domcontentloaded", { timeout: 15_000 });
    } catch (error) {
      console.warn("browser button not clicked", errorForLog(error));
      throw new DriverError("CLICK_FAILED");
    }
  }

  /** The mask of each frame. A frame whose fields cannot be marked is covered as a whole. */
  private async maskedFrames(): Promise<Array<{ frame: Frame; locators: Array<Locator> }>> {
    const masked: Array<{ frame: Frame; locators: Array<Locator> }> = [];
    for (const frame of this.activePage.frames()) {
      const locators: Array<Locator> = [];
      try {
        for (const selector of MASK_SELECTORS) {locators.push(frame.locator(selector));}
        await frame.evaluate(MASK_BY_LABEL_JS);
        locators.push(frame.locator('[data-push-mask="1"]'));
      } catch (error) {
        console.warn("browser frame covered whole, its fields were not marked", errorForLog(error));
        // The fields are named beside html: one placed outside its box would stay visible. "*" would draw thousands of covers.
        locators.push(frame.locator("html, input, textarea, select, [contenteditable]"));
      }
      masked.push({ frame, locators });
    }
    return masked;
  }

  async screenshotMasked(): Promise<Uint8Array> {
    const masked = await this.maskedFrames();
    for (;;) {
      // A locator of a detached frame fails the picture, and there is nothing left of it to cover.
      const there = masked.filter(({ frame }) => !frame.isDetached());
      try {
        const jpeg = await this.activePage.screenshot({ type: "jpeg", mask: there.flatMap(({ locators }) => locators) });
        return new Uint8Array(jpeg);
      } catch (error) {
        // Only a frame that left during the picture is a reason to take it again, so this ends.
        if (there.every(({ frame }) => !frame.isDetached())) {throw error;}
      }
    }
  }

  async liveView(
    mode: "tab" | "full" | "devtools",
    expiresInMs: number,
  ): Promise<string> {
    if (!this.context) {throw new DriverError("NO_SESSION");}
    const cdp = await this.context.newCDPSession(this.activePage);
    const result = await cdp.send("Cloudflare.getLiveView", { mode, expiresInMs });
    const url = (result as { devtoolsFrontendUrl?: unknown }).devtoolsFrontendUrl;
    if (typeof url !== "string" || !url.startsWith("https://")) {
      throw new DriverError("LIVE_VIEW_FAILED");
    }
    return url;
  }

  async storageState(): Promise<StorageState> {
    if (!this.context) {return { cookies: [], origins: [] };}
    const state: unknown = await this.context.storageState();
    return normalizeStorageState(state);
  }

  async close(): Promise<void> {
    const sessionId = this.sessionId;
    const browser = this.browser;
    this.browser = null;
    this.context = null;
    this.page = null;
    this.elements = [];
    if (browser) {
      try {
        await browser.close();
      } catch {
        ignored("the browser is gone already");
      }
    }
    // close() on a connected browser only disconnects; end the Browser Run session explicitly.
    if (sessionId && typeof this.binding.closeSession === "function") {
      try {
        await this.binding.closeSession(sessionId);
      } catch (error) {
        console.warn("browser session not ended", errorForLog(error));
      }
    }
  }
}