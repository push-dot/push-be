/** Read one public page that needs JavaScript. No cookies, no form, no click, one browser per call. */

import { CoreClient } from "./core.ts";
import type { BrowserUsageInput } from "./core.ts";
import { errorForLog } from "./error-log.ts";
import { isPrivateHost, isRecord } from "./policy.ts";
import type { BrowserBinding, BrowserEnv } from "./types.ts";
import { ignored } from "./ignored.ts";

const RENDER_MS = 40_000;
const QUIET_MS = 8000;
const MAX_TEXT = 200_000;

type Rendered = { url: string; text: string };
/** opened(): the browser is open from now on. lost(): it died under us, so its time is not the user's. */
type Meter = { opened: () => void; lost: () => void };
export type Renderer = (
  binding: BrowserBinding,
  url: string,
  meter: Meter,
  locale: "ko-KR" | "en-US",
) => Promise<Rendered>;
export type RenderCaller = { userId: string; charge?: (input: BrowserUsageInput) => Promise<void> };

const CHARGE_TRIES = 3;
/** The AI service signs with this id when no turn of a user is behind the read. Nobody pays for that. */
const NOBODY = "00000000-0000-4000-8000-0000000b7075";

export const publicUrl = (raw: unknown): URL | null => {
  try {
    const url = new URL(typeof raw === "string" ? raw : "");
    const host = url.hostname.replaceAll(/^\[|\]$/g, "");
    const web = url.protocol === "https:" || url.protocol === "http:";
    return web && !url.username && !url.password && !isPrivateHost(host) ? url : null;
  } catch {
    return null;
  }
};

/** Main-frame moves stay on the host the caller already checked against robots.txt. */
export const mayLoad = (target: string, mainNavigation: boolean, host: string): boolean => {
  if (/^(data|blob):/.test(target)) {return !mainNavigation;}
  const url = publicUrl(target);
  return url !== null && (!mainNavigation || url.hostname === host);
};

/** The name the AI service reads pages with (services/ai ingest/web_page.py `_UA`). */
const READER_UA = "PushBot/1.0 (+https://push.devcyjoon.tech/bot)";

/** A page of the reader, under its name. Sessions where a person signs in (driver.ts) do not use this. */
export const readerPage = <P>(
  browser: { newPage: (options: { locale: string; userAgent: string }) => Promise<P> },
  locale: "ko-KR" | "en-US",
): Promise<P> =>
  browser.newPage({ locale, userAgent: READER_UA });

const renderPage: Renderer = async (binding, url, meter, locale) => {
  const { launch } = await import("@cloudflare/playwright");
  // No keep_alive: Cloudflare ends an abandoned browser after 60 seconds.
  const browser = await launch(binding);
  meter.opened();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const read = async (): Promise<Rendered> => {
      const page = await readerPage(browser, locale);
      const host = new URL(url).hostname;
      await page.route("**/*", (route) => {
        const request = route.request();
        const main = request.isNavigationRequest() && request.frame() === page.mainFrame();
        return mayLoad(request.url(), main, host) ? route.continue() : route.abort("blockedbyclient");
      });
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: RENDER_MS });
      await page.waitForLoadState("networkidle", { timeout: QUIET_MS }).catch(() => ignored("a page that never goes quiet is read as it is"));
      const text: unknown = await page.evaluate("document.body.innerText");
      return { url: page.url(), text: String(text ?? "").slice(0, MAX_TEXT) };
    };
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("render took too long")), RENDER_MS);
    });
    return await Promise.race([read(), late]);
  } finally {
    clearTimeout(timer);
    if (!browser.isConnected()) {meter.lost();}
    await browser.close().catch(() => ignored("Cloudflare ends an abandoned browser by itself"));
  }
};

const refuse = (status: number, code: string): Response => Response.json({ error: { code } }, { status });

/** The time goes to the user of the turn. Core keeps one row per id, so trying again never charges twice. */
const chargeTime = async (env: BrowserEnv, caller: RenderCaller, ms: number, jobId: string | null): Promise<void> => {
  if (caller.userId === NOBODY) {return;}
  const input = { id: crypto.randomUUID(), ms, jobId };
  const send = caller.charge ?? (async (usage: BrowserUsageInput) => { await new CoreClient(env, caller.userId).recordUsage(usage); });
  for (let attempt = 1; attempt <= CHARGE_TRIES; attempt += 1) {
    try {
      await send(input);
      return;
    } catch (error) {
      // shortcut: a charge that fails three times is lost, in the user's favour; store it in the budget object if that shows up.
      if (attempt === CHARGE_TRIES) {console.error("browser time not charged", errorForLog(error));}
    }
  }
};

export const handleRender = async (
  rawBody: string,
  env: BrowserEnv,
  caller: RenderCaller,
  renderer: Renderer = renderPage,
  now: () => number = () => Date.now(),
): Promise<Response> => {
  let input: unknown;
  try {
    input = JSON.parse(rawBody);
  } catch {
    return refuse(400, "BAD_URL");
  }
  const url = publicUrl(isRecord(input) ? input.url : null);
  if (!url) {return refuse(400, "BAD_URL");}
  if (!env.BROWSER || !env.BROWSER_BUDGET) {return refuse(500, "NOT_CONFIGURED");}
  const budget = env.BROWSER_BUDGET.getByName("account");
  const call = (path: string, body: unknown): Promise<Response> =>
    budget.fetch(new Request(`https://budget.internal${path}`, { method: "POST", body: JSON.stringify(body) }));
  const granted: unknown = await (await call("/acquire", {})).json();
  const lease = isRecord(granted) ? granted.lease : null;
  if (typeof lease !== "string") {
    return refuse(429, isRecord(granted) && granted.code === "BROWSER_MONTH_LIMIT" ? granted.code : "BROWSER_BUSY");
  }
  const started = now();
  let openedAt: number | null = null;
  const meter: Meter = { opened: () => { openedAt = now(); }, lost: () => { openedAt = null; } };
  try {
    const locale = isRecord(input) && input.locale === "en-US" ? "en-US" : "ko-KR";
    return Response.json(await renderer(env.BROWSER, url.toString(), meter, locale));
  } catch (error) {
    console.error("render failed", errorForLog(error));
    return refuse(502, "RENDER_FAILED");
  } finally {
    const ended = now();
    await call("/release", { lease, usedMs: Math.max(1, ended - started) });
    if (openedAt !== null) {
      const jobId = isRecord(input) && typeof input.jobId === "string" ? input.jobId : null;
      await chargeTime(env, caller, Math.max(1, ended - openedAt), jobId);
    }
  }
};
