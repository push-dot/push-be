import assert from "node:assert/strict";
import { test } from "node:test";

import { handle } from "../src/handler.ts";
import type { FrontEnv } from "../src/handler.ts";

const ORIGIN = "http://localhost:8765";
const PATHS = ["/health", "/api/v1/health"];

function env(release = "abc123def"): FrontEnv {
  return { APP_ENV: "development", SENTRY_RELEASE: release };
}

test("health and api health return ok without touching the database", async () => {
  let queries = 0;
  for (const path of PATHS) {
    const get = await handle(new Request(`https://push-be.example${path}`), env(), {
      query: async () => { queries += 1; return []; },
    });
    assert.equal(get.status, 200, path);
    const body = await get.json() as { status: string; service: string; version: string };
    assert.deepEqual(body, { status: "ok", service: "gateway", version: "abc123def" }, path);

    const head = await handle(new Request(`https://push-be.example${path}`, { method: "HEAD" }), env(), {
      query: async () => { queries += 1; return []; },
    });
    assert.equal(head.status, 200, `${path} HEAD`);
    assert.equal(await head.text(), "");
  }
  assert.equal(queries, 0);
});

test("health omits version when SENTRY_RELEASE is unset", async () => {
  const res = await handle(new Request("https://push-be.example/health"), {}, { query: async () => [] });
  assert.deepEqual(await res.json(), { status: "ok", service: "gateway" });
});

test("health responses include CORS and OPTIONS stays 204", async () => {
  for (const path of PATHS) {
    const pre = await handle(new Request(`https://push-be.example${path}`, {
      method: "OPTIONS",
      headers: { origin: ORIGIN, "access-control-request-method": "GET" },
    }), env(), { query: async () => [] });
    assert.equal(pre.status, 204, path);
    assert.equal(pre.headers.get("access-control-allow-origin"), ORIGIN, path);
    const get = await handle(new Request(`https://push-be.example${path}`, {
      headers: { origin: ORIGIN },
    }), env(), { query: async () => [] });
    assert.equal(get.headers.get("access-control-allow-origin"), ORIGIN, path);
    assert.equal(get.headers.get("access-control-expose-headers"), "x-request-id", path);
  }
});