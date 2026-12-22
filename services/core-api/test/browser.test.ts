import assert from "node:assert/strict";
import { test } from "node:test";

import { browserWorkerLiveView } from "../src/browser-worker.ts";
import { HttpError } from "../src/http.ts";
import { isJsonObject } from "../src/json.ts";
import type { Query, QueryResult } from "../src/db.ts";
import {
  BROWSER_VIEWER,
  consumeViewerToken,
  issueViewerToken,
  recordBrowserAction,
} from "../src/routes/browser.ts";
import type { Ctx, CoreEnv } from "../src/types.ts";
import { verifySessionToken } from "../src/vault/session-token.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const SECRET = "viewer-secret-test";

const recording = (rows: QueryResult["rows"] = [{ id: "event-1", user_id: USER }]) => {
  const calls: Array<{ text: string; params: Array<unknown> }> = [];
  const query: Query = async (text, params = []) => {
    calls.push({ text, params });
    return { rows, rowCount: rows.length };
  };
  return { calls, query };
};

const ctxOf = (
  query: Query,
  options: { body?: unknown; url?: string; env?: Partial<CoreEnv>; now?: Date; fetch?: typeof fetch } = {},
): Ctx => {
  const url = new URL(options.url ?? "https://core.example/api/v1/internal/browser/actions");
  return {
    request: new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(options.body ?? {}),
    }),
    env: {
      APP_ENV: "development",
      BOT_SITE_ACTIONS_ENABLED: "true",
      INTERNAL_API_SECRET: SECRET,
      ...options.env,
    },
    deps: { query, fetch: options.fetch },
    rid: "req-browser-test",
    url,
    user: {
      id: USER, displayName: "", locale: "ko", email: "", provider: "", plan: "FREE",
      subscriptionStatus: "NONE", stripeCustomerId: null, periodEndsAt: null, createdAt: "",
      accountType: "PERSONAL", companyId: null, companyRole: null,
    },
    now: options.now ?? new Date("2026-12-19T00:00:00Z"),
  };
};

test("browser actions store labels and outcome, never input values", async () => {
  const { calls, query } = recording();
  const response = await recordBrowserAction(ctxOf(query, {
    body: {
      action: "fill",
      origin: "https://shop.example.test",
      path: "/apply",
      outcome: "ok",
      fieldLabels: ["이름", "이력서"],
      snapshotId: "snap-1",
      formHash: "ab".repeat(32),
      // A caller cannot smuggle values in: unknown keys are ignored.
      values: { 이름: "홍길동" },
    },
  }));
  assert.equal(response.status, 204);
  const insert = calls.find((call) => call.text.includes("INSERT INTO browser_actions"));
  assert.ok(insert);
  assert.deepEqual(insert.params.slice(1, 4), ["fill", "https://shop.example.test", "/apply"]);
  assert.deepEqual(insert.params[10], ["이름", "이력서"]);
  assert.ok(!JSON.stringify(calls).includes("홍길동"));
  const audit = calls.find((call) => call.text.includes("record_bot_audit_event"));
  assert.ok(audit);
  assert.equal(audit.params[1], "browser.fill");
});

test("on production a read site leaves no row, and the audit event names the host alone", async () => {
  const { calls, query } = recording();
  const response = await recordBrowserAction(ctxOf(query, {
    env: { BOT_SITE_ACTIONS_ENABLED: "" },
    body: { action: "close", origin: "https://shop.example.test", path: "/people/kim", outcome: "ok" },
  }));
  assert.equal(response.status, 204);
  assert.ok(!calls.some((call) => call.text.includes("INSERT INTO browser_actions")));
  assert.ok(calls.some((call) => call.text.includes("record_bot_audit_event") && call.params.includes("shop.example.test")));
  assert.ok(!JSON.stringify(calls).includes("/people/kim"));
});

test("browser actions reject a bad action, a non-https origin, and a query path", async () => {
  for (const body of [
    { action: "eval", origin: "https://shop.example.test", outcome: "ok" },
    { action: "fill", origin: "http://shop.example.test", outcome: "ok" },
    { action: "fill", origin: "https://shop.example.test", path: "/apply?name=x", outcome: "ok" },
  ]) {
    await assert.rejects(
      recordBrowserAction(ctxOf(recording().query, { body })),
      (error: unknown) => error instanceof HttpError && error.status === 400,
    );
  }
});

test("a viewer token is signed for 60 seconds and its jti is stored", async () => {
  const { calls, query } = recording();
  const now = new Date("2026-12-19T00:00:00Z");
  const response = await issueViewerToken(ctxOf(query, { now }));
  assert.equal(response.status, 200);
  const payload: unknown = await response.json();
  assert.ok(isJsonObject(payload));
  const data = payload.data;
  assert.ok(isJsonObject(data));
  assert.equal(data.expiresIn, 60);
  assert.equal(typeof data.url, "string");
  assert.ok(typeof data.url === "string" && data.url.startsWith(`${BROWSER_VIEWER}?token=`));
  assert.equal(typeof data.token, "string");
  if (typeof data.token !== "string") {throw new Error("token missing");}
  const claims = await verifySessionToken(data.token, SECRET, now);
  assert.equal(claims.userId, USER);
  assert.equal(claims.kid, "viewer");
  assert.equal(claims.expiresAt, now.getTime() + 60_000);
  const insert = calls.find((call) => call.text.includes("INSERT INTO browser_view_tokens"));
  assert.ok(insert);
  assert.equal(insert.params[0], claims.sessionId);
});

test("a viewer token opens live view once; a replay is 403", async () => {
  const now = new Date("2026-12-19T00:00:00Z");
  const issue = await issueViewerToken(ctxOf(recording().query, { now }));
  const issued: unknown = await issue.json();
  assert.ok(isJsonObject(issued) && isJsonObject(issued.data));
  const token = issued.data.token;
  assert.equal(typeof token, "string");
  if (typeof token !== "string") {throw new Error("token missing");}
  let liveCalls = 0;
  const env: Partial<CoreEnv> = {
    INTERNAL_API_SECRET: SECRET,
    BROWSER_WORKER_HMAC_SECRET: "worker-secret",
    BROWSER_WORKER: {
      async fetch(request: Request): Promise<Response> {
        liveCalls += 1;
        assert.equal(request.headers.get("x-push-browser-user"), USER);
        assert.match(request.headers.get("x-push-browser-sig") || "", /^[0-9a-f]{64}$/);
        return Response.json({ status: "live_view", url: "https://live.browser.run/ui/view?jwt=x" });
      },
    },
  };
  const consume = async (): Promise<Response> => consumeViewerToken(ctxOf(recording([{ user_id: USER }]).query, {
    url: `https://core.example${BROWSER_VIEWER}?token=${encodeURIComponent(token)}`,
    env,
    now,
  }));
  const first = await consume();
  assert.equal(first.status, 302);
  assert.equal(first.headers.get("location"), "https://live.browser.run/ui/view?jwt=x");
  assert.equal(first.headers.get("cache-control"), "no-store");
  assert.equal(liveCalls, 1);

  // The database function returns no row for a used or expired token.
  await assert.rejects(
    consumeViewerToken(ctxOf(recording([{ user_id: null }]).query, {
      url: `https://core.example${BROWSER_VIEWER}?token=${encodeURIComponent(token)}`,
      env,
      now,
    })),
    (error: unknown) => error instanceof HttpError && error.status === 403,
  );
  assert.equal(liveCalls, 1);
});

test("an expired viewer token is refused before it reaches the browser worker", async () => {
  const now = new Date("2026-12-19T00:00:00Z");
  const issue = await issueViewerToken(ctxOf(recording().query, { now }));
  const issued: unknown = await issue.json();
  assert.ok(isJsonObject(issued) && isJsonObject(issued.data));
  const token = issued.data.token;
  assert.equal(typeof token, "string");
  if (typeof token !== "string") {throw new Error("token missing");}
  await assert.rejects(
    consumeViewerToken(ctxOf(recording([{ user_id: USER }]).query, {
      url: `https://core.example${BROWSER_VIEWER}?token=${encodeURIComponent(token)}`,
      now: new Date(now.getTime() + 61_000),
    })),
    (error: unknown) => error instanceof HttpError && error.status === 403,
  );
});

test("the browser worker client signs the live-view call", async () => {
  let seen: Request | undefined;
  const url = await browserWorkerLiveView(
    {
      BROWSER_WORKER_ORIGIN: "https://browser.example",
      BROWSER_WORKER_HMAC_SECRET: "secret",
    },
    USER,
    async (request) => {
      if (!(request instanceof Request)) {throw new Error("expected a Request");}
      seen = request;
      return Response.json({ url: "https://live.browser.run/ui/view?jwt=x" });
    },
    1_800_000_000_000,
  );
  assert.equal(url, "https://live.browser.run/ui/view?jwt=x");
  assert.ok(seen);
  assert.equal(new URL(seen.url).pathname, "/session/live-view");
  assert.equal(seen.headers.get("x-push-browser-user"), USER);
  assert.match(seen.headers.get("x-push-browser-sig") || "", /^[0-9a-f]{64}$/);
  assert.equal(seen.headers.get("x-push-browser-ts"), "1800000000");
});

test("the browser worker client returns null without configuration", async () => {
  assert.equal(await browserWorkerLiveView({}, USER), null);
});