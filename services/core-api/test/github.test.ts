import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";

import { hmacSha256Hex } from "../src/crypto.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv } from "../src/handler.ts";
import { USER, recorder } from "../test-support/recorder.ts";
import type { Row } from "../test-support/recorder.ts";

const SECRET = "webhook-secret";
const NOW = new Date("2026-12-07T00:00:00Z");
const STATE = "state-1";
const ENV: CoreEnv = {
  APP_ENV: "production",
  GITHUB_APP_ID: "123",
  GITHUB_APP_SLUG: "push-projects",
  GITHUB_APP_WEBHOOK_SECRET: SECRET,
};
const AUTH = { authorization: "Bearer t" };
const KEY = "00000000-0000-4000-8000-000000000001";

const run = async (request: Request, env: CoreEnv = ENV, answer?: Parameters<typeof recorder>[0]) => {
  const db = recorder(answer);
  const res = await handle(request, env, { query: db.query, now: () => NOW });
  return { res, calls: db.calls };
};

const signed = async (body: string): Promise<string> => "sha256=" + await hmacSha256Hex(SECRET, new TextEncoder().encode(body));

const webhook = async (event: string, payload: unknown, signature?: string): Promise<Request> => {
  const body = JSON.stringify(payload);
  return new Request("https://core.example/api/v1/webhooks/github", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-hub-signature-256": signature ?? await signed(body),
    },
    body,
  });
};

const acceptedState = (sql: string): Array<Row> | null =>
  (sql.startsWith("DELETE FROM oauth_states")
    ? [{ state: STATE, expires_at: "2099-01-01T00:00:00Z", user_id: USER, purpose: "GITHUB_APP" }]
    : null);

test("github status reports the connection and whether the app is configured", async () => {
  const connected = await run(new Request("https://core.example/api/v1/integrations/github", { headers: AUTH }), ENV,
    (sql) => (sql.startsWith("SELECT installation_id") ? [{ installation_id: "42", account_login: "ada", created_at: "2026-12-01T00:00:00Z" }] : null));
  assert.equal(connected.res.status, 200);
  assert.deepEqual(await connected.res.json(), {
    data: {
      enabled: true, connected: true, installationId: 42, accountLogin: "ada", connectedAt: "2026-12-01T00:00:00Z",
      userAuthorized: false, userLogin: null,
    },
  });

  const empty = await run(new Request("https://core.example/api/v1/integrations/github", { headers: AUTH }));
  assert.deepEqual((await empty.res.json()).data, {
    enabled: true, connected: false, installationId: null, accountLogin: null, connectedAt: null, userAuthorized: false, userLogin: null,
  });
});

test("github install issues a state and the app installation url", async () => {
  const { res, calls } = await run(new Request("https://core.example/api/v1/integrations/github/install", {
    method: "POST", headers: { ...AUTH, "idempotency-key": KEY },
  }));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.match(body.data.installUrl, /^https:\/\/github\.com\/apps\/push-projects\/installations\/new\?state=/);
  const insert = calls.find((call) => call.sql.startsWith("INSERT INTO oauth_states"));
  assert.ok(insert);
  assert.deepEqual(insert.params, [body.data.state, "2026-12-07T00:10:00Z", "2026-12-07T00:00:00Z", USER]);
});

test("github callback stores the installation and redirects to the app", async () => {
  const { res, calls } = await run(new Request(
    `https://core.example/api/v1/integrations/github/app/callback?state=${STATE}&installation_id=42&setup_action=install`,
  ), ENV, acceptedState);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), `push://integrations/github/callback?status=connected&state=${STATE}`);
  const upsert = calls.find((call) => call.sql.startsWith("INSERT INTO github_installations"));
  assert.ok(upsert);
  assert.deepEqual(upsert.params, [USER, 42, null, "2026-12-07T00:00:00Z"]);
  assert.ok(upsert.sql.includes("ON CONFLICT (installation_id) DO UPDATE"));
});

test("github callback sends an unknown or expired state back to the app as an error, storing nothing", async () => {
  const missing = await run(new Request(
    `https://core.example/api/v1/integrations/github/app/callback?state=${STATE}&installation_id=42&setup_action=install`,
  ));
  assert.equal(missing.res.status, 302);
  assert.equal(missing.res.headers.get("location"), `push://integrations/github/callback?status=error&reason=invalid_state&state=${STATE}`);
  assert.equal(missing.calls.some((call) => call.sql.startsWith("INSERT INTO github_installations")), false);

  const expired = await run(new Request(
    `https://core.example/api/v1/integrations/github/app/callback?state=${STATE}&installation_id=42&setup_action=install`,
  ), ENV, (sql) => (sql.startsWith("DELETE FROM oauth_states")
    ? [{ state: STATE, expires_at: "2026-01-01T00:00:00Z", user_id: USER, purpose: "GITHUB_APP" }]
    : null));
  assert.equal(expired.res.headers.get("location"), `push://integrations/github/callback?status=error&reason=state_expired&state=${STATE}`);
  assert.equal(expired.calls.some((call) => call.sql.startsWith("INSERT INTO github_installations")), false);
});

test("github callback without an installation id, or after an update, redirects with the state", async () => {
  const missing = await run(new Request(
    `https://core.example/api/v1/integrations/github/app/callback?state=${STATE}&setup_action=install`,
  ), ENV, acceptedState);
  assert.equal(missing.res.headers.get("location"), `push://integrations/github/callback?status=error&reason=missing_installation&state=${STATE}`);
  const updated = await run(new Request(
    `https://core.example/api/v1/integrations/github/app/callback?state=${STATE}&installation_id=42&setup_action=update`,
  ), ENV, acceptedState);
  assert.equal(updated.res.headers.get("location"), `push://integrations/github/callback?status=updated&state=${STATE}`);
});

test("github callback reads the account login with the app private key", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const env = { ...ENV, GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
  const db = recorder(acceptedState);
  const res = await handle(new Request(
    `https://core.example/api/v1/integrations/github/app/callback?state=${STATE}&installation_id=42&setup_action=install`,
  ), env, {
    query: db.query,
    now: () => NOW,
    fetch: async () => Response.json({ account: { login: "ada" } }),
  });
  assert.equal(res.status, 302);
  const upsert = db.calls.find((call) => call.sql.startsWith("INSERT INTO github_installations"));
  assert.equal(upsert?.params[2], "ada");
});

test("github disconnect marks the installation disconnected", async () => {
  const { res, calls } = await run(new Request("https://core.example/api/v1/integrations/github", { method: "DELETE", headers: AUTH }));
  assert.equal(res.status, 204);
  const update = calls.find((call) => call.sql.startsWith("UPDATE github_installations SET deleted_at"));
  assert.deepEqual(update?.params, [USER, "2026-12-07T00:00:00Z"]);
});

test("github webhook verifies the signature and clears the installation on uninstall", async () => {
  const { res, calls } = await run(await webhook("installation", { action: "deleted", installation: { id: 42 } }));
  assert.equal(res.status, 202);
  const update = calls.find((call) => call.sql.startsWith("UPDATE github_installations SET deleted_at"));
  assert.deepEqual(update?.params, [42, "2026-12-07T00:00:00Z"]);
});

test("github webhook fills the account login when the installation appears", async () => {
  const { res, calls } = await run(await webhook("installation", { action: "created", installation: { id: 42, account: { login: "ada" } } }));
  assert.equal(res.status, 202);
  const update = calls.find((call) => call.sql.startsWith("UPDATE github_installations SET account_login"));
  assert.deepEqual(update?.params, [42, "ada"]);
});

test("github webhook rejects a bad signature before touching the database", async () => {
  const { res, calls } = await run(await webhook("installation", { action: "deleted", installation: { id: 42 } }, "sha256=00"));
  assert.equal(res.status, 401);
  assert.equal(calls.some((call) => call.sql.includes("github_installations")), false);
});

test("github webhook accepts workflow_run and pull_request for later stages", async () => {
  for (const event of ["workflow_run", "pull_request"]) {
    const { res, calls } = await run(await webhook(event, { action: "completed" }));
    assert.equal(res.status, 202);
    assert.equal(calls.some((call) => call.sql.includes("github_installations")), false);
  }
});

test("github webhook is 503 when the secret is not configured", async () => {
  const { res } = await run(await webhook("installation", { action: "deleted", installation: { id: 42 } }), { APP_ENV: "production" });
  assert.equal(res.status, 503);
});

const installed = (sql: string): Array<Row> | null =>
  (sql.startsWith("SELECT installation_id") ? [{ installation_id: 42, account_login: "ada", created_at: "2026-12-01T00:00:00Z" }] : null);

const repoFiles = async (query: string, tree: Response, answer = installed) => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const env = { ...ENV, GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
  const db = recorder(answer);
  const urls: Array<string> = [];
  const bodies: Array<string> = [];
  const res = await handle(new Request(`https://core.example/api/v1/integrations/github/repo-files${query}`, { headers: AUTH }), env, {
    query: db.query,
    now: () => NOW,
    fetch: async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      urls.push(url);
      if (input instanceof Request) {bodies.push(await input.text());}
      else if (typeof init?.body === "string") {bodies.push(init.body);}
      return url.endsWith("/access_tokens") ? Response.json({ token: "ghs_test" }) : tree.clone();
    },
  });
  return { res, urls, bodies };
};

test("github repo files lists the default branch tree filtered by query, files and folders only", async () => {
  const tree = Response.json({ tree: [
    { path: "src", type: "tree" },
    { path: "src/App.tsx", type: "blob" },
    { path: "src/app.test.tsx", type: "blob" },
    { path: "vendor/lib", type: "commit" },
    { path: "README.md", type: "blob" },
  ] });
  const { res, urls, bodies } = await repoFiles("?repo=push-dot/demo&query=APP", tree);
  assert.deepEqual(JSON.parse(bodies[0] ?? "{}"), { repositories: ["demo"], permissions: { contents: "read", metadata: "read" } });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).data, [{ path: "src/App.tsx", kind: "file" }, { path: "src/app.test.tsx", kind: "file" }]);
  assert.equal(urls[1], "https://api.github.com/repos/push-dot/demo/git/trees/HEAD?recursive=1");

  const all = await repoFiles("?repo=push-dot/demo", tree);
  const listed: { data: Array<{ kind: string }> } = await all.res.json();
  assert.deepEqual(listed.data.map((file) => file.kind), ["dir", "file", "file", "file"]);
});

test("github repo files caps the list at 50 and treats an empty repository as no files", async () => {
  const many = Response.json({ tree: Array.from({ length: 80 }, (_, i) => ({ path: `f${i}.ts`, type: "blob" })) });
  const capped = await repoFiles("?repo=push-dot/demo", many);
  assert.equal((await capped.res.json()).data.length, 50);
  const empty = await repoFiles("?repo=push-dot/demo", new Response("{}", { status: 409 }));
  assert.deepEqual((await empty.res.json()).data, []);
});

test("github repo files needs a valid repo and a connected installation", async () => {
  const bad = await repoFiles("?repo=../x", Response.json({ tree: [] }));
  assert.equal(bad.res.status, 400);
  const none = await repoFiles("?repo=push-dot/demo", Response.json({ tree: [] }), () => null);
  assert.equal(none.res.status, 409);
  assert.equal((await none.res.json()).error.code, "GITHUB_NOT_CONNECTED");
  const missing = await repoFiles("?repo=push-dot/demo", new Response("{}", { status: 404 }));
  assert.equal(missing.res.status, 404);
});
