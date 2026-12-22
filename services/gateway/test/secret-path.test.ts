import assert from "node:assert/strict";
import { test } from "node:test";

import { logRequest, observabilityConfig, reportError, sentryOptions } from "../src/observability.ts";

const SECRET = "ExponentPushToken%5Bs3cret%5D";
const PATHS = [
  "/api/v1/me/devices/", "/api/v1/auth/email/password-reset/", "/api/v1/companies/invites/",
  "/api/v1/conversations/shared/", "/api/v1/documents/shared/",
];

const loggedBy = (run: () => void): string => {
  const lines: Array<string> = [];
  const { info, error } = console;
  console.info = (line?: unknown) => { lines.push(String(line)); };
  console.error = (line?: unknown) => { lines.push(String(line)); };
  try { run(); } finally { Object.assign(console, { info, error }); }
  return lines.join("\n");
};

test("a token in a path reaches no log and no Sentry event", () => {
  const config = observabilityConfig({ SENTRY_DSN: "https://key@127.0.0.1/1" }, "test");
  for (const path of PATHS) {
    const url = `https://api.example${path}${SECRET}`;
    const request = new Request(url);
    const logs = loggedBy(() => {
      logRequest(config, request, new Response(null, { status: 204 }), "rid", Date.now());
      reportError(new Error(`failed at ${url}`), config, request, "rid", { capture: () => undefined });
    });
    const event = sentryOptions(config).beforeSend({
      type: undefined, request: { url }, transaction: `DELETE ${path}${SECRET}`, breadcrumbs: [{ category: "fetch", data: { url } }],
    });
    const sent = logs + JSON.stringify(event);
    assert.equal(sent.includes("s3cret"), false, path);
    assert.ok(sent.includes(`${path}***`), path);
  }
});

test("a path without a token stays readable", () => {
  const config = observabilityConfig({}, "test");
  const logs = loggedBy(() => { logRequest(config, new Request("https://api.example/api/v1/me/devices/unregister"), new Response(null, { status: 204 }), "rid", Date.now()); });
  assert.ok(logs.includes('"/api/v1/me/devices/unregister"'));
});
