/** Read one public page that needs JavaScript. No cookies, no form, no click, one browser per call. */

import { errorForLog } from "./error-log.ts";
import { isPrivateHost, isRecord } from "./policy.ts";
import type { BrowserBinding, BrowserEnv } from "./types.ts";

const RENDER_MS = 40_000;
const QUIET_MS = 8000;
const MAX_TEXT = 200_000;

export type Rendered = { url: string; text: string };
export type Renderer = (binding: BrowserBinding, url: string) => Promise<Rendered>;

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

const renderPage: Renderer = async (binding, url) => {
  const { launch } = await import("@cloudflare/playwright");
  // No keep_alive: Cloudflare ends an abandoned browser after 60 seconds.
  const browser = await launch(binding);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const read = async (): Promise<Rendered> => {
      const page = await browser.newPage({ locale: "ko-KR" });
      const host = new URL(url).hostname;
      await page.route("**/*", (route) => {
        const request = route.request();
        const main = request.isNavigationRequest() && request.frame() === page.mainFrame();
        return mayLoad(request.url(), main, host) ? route.continue() : route.abort("blockedbyclient");
      });
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: RENDER_MS });
      await page.waitForLoadState("networkidle", { timeout: QUIET_MS }).catch(() => undefined);
      const text: unknown = await page.evaluate("document.body.innerText");
      return { url: page.url(), text: String(text ?? "").slice(0, MAX_TEXT) };
    };
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("render took too long")), RENDER_MS);
    });
    return await Promise.race([read(), late]);
  } finally {
    clearTimeout(timer);
    await browser.close().catch(() => undefined);
  }
};

const refuse = (status: number, code: string): Response => Response.json({ error: { code } }, { status });

export const handleRender = async (
  rawBody: string,
  env: BrowserEnv,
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
  try {
    return Response.json(await renderer(env.BROWSER, url.toString()));
  } catch (error) {
    console.error("render failed", errorForLog(error));
    return refuse(502, "RENDER_FAILED");
  } finally {
    await call("/release", { lease, usedMs: Math.max(1, now() - started) });
  }
};
