import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { resolve } from "node:path";
import { test } from "node:test";

import { bytesToBase64, encryptAes, masterKey } from "../src/crypto.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv } from "../src/handler.ts";
import { notionRead } from "../src/routes/notion-client.ts";
import { open, seal } from "../src/token-seal.ts";
import { USER, ctxFor, parseJson, recorder } from "../test-support/recorder.ts";

const NOW = new Date("2026-12-19T00:00:00Z");
const GMAIL = "https://www.googleapis.com/auth/gmail.readonly";
const NOTION_PAGE = "01234567-89ab-cdef-0123-456789abcdef";

const driveFetch: typeof fetch = async (input) => {
  const url = String(input);
  if (url.includes("/files/file123?fields=")) {
    return Response.json({
      id: "file123", name: "이력서", mimeType: "text/plain",
      webViewLink: "https://drive.google.com/file/d/file123",
    });
  }
  if (url.includes("/files/file123?alt=media")) {return new Response("원격 근무 경험");}
  return new Response("{}", { status: 404 });
};

const notionFetch: typeof fetch = async (input) => {
  const url = String(input);
  if (url.endsWith(`/pages/${NOTION_PAGE}`)) {
    return Response.json({
      url: `https://notion.so/${NOTION_PAGE}`,
      properties: { Name: { type: "title", title: [{ plain_text: "포트폴리오" }] } },
    });
  }
  if (url.includes(`/blocks/${NOTION_PAGE}/children?`)) {
    return Response.json({ results: [
      { type: "paragraph", paragraph: { rich_text: [{ plain_text: "원격 근무 경험" }] } },
      { type: "heading_2", heading_2: { rich_text: [{ plain_text: "결제 시스템" }] } },
    ] });
  }
  return new Response("{}", { status: 404 });
};

const githubFetch: typeof fetch = async (input) => {
  const url = String(input);
  if (url.includes("/app/installations/1/access_tokens")) {return Response.json({ token: "ghs_test" });}
  if (url.includes("/repos/acme/repo/contents/README.md")) {
    return Response.json({
      type: "file", size: 5, content: Buffer.from("hello", "utf8").toString("base64"),
    });
  }
  return new Response("{}", { status: 404 });
};

const driveConnection = async (master: string) => {
  const sealed = await encryptAes(await masterKey(master), "access-token", USER, "google");
  return {
    user_id: USER,
    access_ciphertext: bytesToBase64(sealed.ciphertext),
    access_nonce: bytesToBase64(sealed.nonce),
    refresh_ciphertext: null,
    refresh_nonce: null,
    token_expires_at: null,
    needs_reauth: false,
  };
};

test("a picked Drive file is imported as a RAG source and never touches memory", async () => {
  const master = "drive-master";
  const connection = await driveConnection(master);
  const { calls, query } = recorder((sql) => {
    if (sql.includes("FROM google_drive_connections")) {return [connection];}
    if (sql.startsWith("SELECT 1 FROM google_drive_files")) {return [{ "?column?": 1 }];}
    if (sql.includes("INSERT INTO sources")) {return [{ id: "source-drive" }];}
    if (sql.includes("INSERT INTO ai_jobs")) {return [{ id: "job-ingest", queue: "q:ingest" }];}
    return null;
  });
  const env: CoreEnv = {
    APP_ENV: "production",
    GOOGLE_CLIENT_ID: "c",
    GOOGLE_CLIENT_SECRET: "s",
    TOKEN_ENCRYPTION_KEY: master,
    GOOGLE_DRIVE_ENABLED: "true",
  };
  const res = await handle(
    new Request("https://core.example/api/v1/integrations/drive/import", {
      method: "POST",
      headers: {
        authorization: "Bearer t",
        "content-type": "application/json",
        "idempotency-key": "00000000-0000-4000-8000-0000000000f1",
      },
      body: JSON.stringify({ fileId: "file123" }),
    }),
    env,
    { query, now: () => NOW, fetch: driveFetch },
  );
  assert.equal(res.status, 200);
  const body = parseJson<{ data: { sourceId: string; title: string; text: string } }>(await res.text());
  assert.equal(body.data.sourceId, "source-drive");
  assert.equal(body.data.title, "이력서");
  assert.equal(body.data.text, "원격 근무 경험");
  const insert = calls.find((call) => call.sql.includes("INSERT INTO sources"));
  assert.ok(insert);
  assert.equal(insert.params[6], "GOOGLE_DRIVE");
  assert.equal(insert.params[9], "file123");
  assert.ok(calls.some((call) => call.sql.includes("INSERT INTO ai_jobs") && call.params[1] === "ingest"
    && call.params.includes(JSON.stringify({ sourceId: "source-drive" }))));
  assert.ok(calls.some((call) => call.sql.includes("record_bot_audit_event")));
});

const notionEnv = (master: string): CoreEnv => ({
  APP_ENV: "production",
  NOTION_ENABLED: "true",
  NOTION_CLIENT_ID: "notion-client",
  NOTION_CLIENT_SECRET: "notion-secret",
  TOKEN_ENCRYPTION_KEY: master,
});

const importRequest = () => new Request("https://core.example/api/v1/integrations/notion/import", {
  method: "POST",
  headers: {
    authorization: "Bearer t",
    "content-type": "application/json",
    "idempotency-key": "00000000-0000-4000-8000-0000000000f2",
  },
  body: JSON.stringify({ pageId: NOTION_PAGE }),
});

const pagesRequest = (method: string, body?: unknown) => new Request("https://core.example/api/v1/integrations/notion/pages", {
  method,
  headers: { authorization: "Bearer t", "content-type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});

test("notion import without a connection is 403 and never calls Notion", async () => {
  const { query } = recorder();
  let fetches = 0;
  const res = await handle(importRequest(), notionEnv("test-master-key"), {
    query,
    now: () => NOW,
    fetch: async () => { fetches += 1; return new Response("{}", { status: 500 }); },
  });
  assert.equal(res.status, 403);
  assert.equal(parseJson<{ error: { code: string } }>(await res.text()).error.code, "NOT_CONNECTED");
  assert.equal(fetches, 0);
});

test("a picked Notion page is imported with the caller's token, and disconnect deletes its data", async () => {
  const master = "test-master-key";
  const sealed = await seal(await masterKey(master), "notion-token", USER, "notion");
  const seen: Array<{ url: string; authorization: string }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    seen.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") ?? "" });
    return notionFetch(input, init);
  };
  const { calls, query } = recorder((sql) => {
    if (sql.startsWith("SELECT") && sql.includes("FROM notion_connections")) {
      return [{ access_ciphertext: sealed.ct, access_nonce: sealed.nonce }];
    }
    if (sql.startsWith("SELECT 1 FROM notion_page_selections")) {return [{ "?column?": 1 }];}
    if (sql.includes("INSERT INTO sources")) {return [{ id: "source-notion" }];}
    if (sql.includes("INSERT INTO ai_jobs")) {return [{ id: "job-ingest", queue: "q:ingest" }];}
    if (sql.startsWith("DELETE FROM sources")) {return [{ id: "source-notion" }];}
    return null;
  });
  const res = await handle(importRequest(), notionEnv(master), { query, now: () => NOW, fetch: fetchImpl });
  assert.equal(res.status, 200);
  const body = parseJson<{ data: { sourceId: string; title: string; text: string } }>(await res.text());
  assert.equal(body.data.title, "포트폴리오");
  assert.match(body.data.text, /원격 근무 경험\n결제 시스템/);
  assert.deepEqual(seen.map((call) => call.url), [
    `https://api.notion.com/v1/pages/${NOTION_PAGE}`,
    `https://api.notion.com/v1/blocks/${NOTION_PAGE}/children?page_size=100`,
  ]);
  assert.ok(seen.every((call) => call.authorization === "Bearer notion-token"));
  const insert = calls.find((call) => call.sql.includes("INSERT INTO sources"));
  assert.ok(insert);
  assert.equal(insert.params[6], "NOTION");
  assert.equal(insert.params[9], NOTION_PAGE);
  assert.ok(calls.some((call) => call.sql.includes("INSERT INTO ai_jobs") && call.params[1] === "ingest"
    && call.params.includes(JSON.stringify({ sourceId: "source-notion" }))));

  const disconnect = await handle(
    new Request("https://core.example/api/v1/integrations/notion", {
      method: "DELETE",
      headers: { authorization: "Bearer t" },
    }),
    notionEnv(master),
    { query, now: () => NOW, fetch: fetchImpl },
  );
  assert.equal(disconnect.status, 204);
  assert.ok(calls.some((call) => call.sql.startsWith("DELETE FROM sources") && call.params[1] === "NOTION"));
  assert.ok(calls.some((call) => call.sql.startsWith("DELETE FROM notion_page_selections") && call.params[0] === USER));
  assert.ok(calls.some((call) => call.sql.startsWith("DELETE FROM notion_connections") && call.params[0] === USER));
});

test("notion import of a page the user did not pick is 403 and never calls Notion", async () => {
  const master = "test-master-key";
  const sealed = await seal(await masterKey(master), "notion-token", USER, "notion");
  const { query } = recorder((sql) => {
    if (sql.startsWith("SELECT") && sql.includes("FROM notion_connections")) {
      return [{ access_ciphertext: sealed.ct, access_nonce: sealed.nonce }];
    }
    return null;
  });
  let fetches = 0;
  const res = await handle(importRequest(), notionEnv(master), {
    query,
    now: () => NOW,
    fetch: async () => { fetches += 1; return new Response("{}", { status: 500 }); },
  });
  assert.equal(res.status, 403);
  assert.equal(parseJson<{ error: { code: string } }>(await res.text()).error.code, "PAGE_NOT_SELECTED");
  assert.equal(fetches, 0);
});

test("notion page selection rejects more than 100 pages", async () => {
  const { query } = recorder();
  const res = await handle(
    pagesRequest("PUT", { pageIds: Array.from({ length: 101 }, () => NOTION_PAGE) }),
    notionEnv("test-master-key"),
    { query, now: () => NOW },
  );
  assert.equal(res.status, 400);
  const body = parseJson<{ error: { code: string; details?: { field?: string } } }>(await res.text());
  assert.equal(body.error.code, "VALIDATION_ERROR");
  assert.equal(body.error.details?.field, "pageIds");
});

test("notion page selection rejects an id that is not a Notion page id", async () => {
  const { query } = recorder();
  const res = await handle(
    pagesRequest("PUT", { pageIds: ["not-a-page"] }),
    notionEnv("test-master-key"),
    { query, now: () => NOW },
  );
  assert.equal(res.status, 400);
  const body = parseJson<{ error: { code: string; details?: { field?: string } } }>(await res.text());
  assert.equal(body.error.code, "VALIDATION_ERROR");
  assert.equal(body.error.details?.field, "pageIds");
});

test("notion page selection requires a connection", async () => {
  const { query } = recorder();
  const put = await handle(
    pagesRequest("PUT", { pageIds: [NOTION_PAGE] }),
    notionEnv("test-master-key"),
    { query, now: () => NOW },
  );
  assert.equal(put.status, 403);
  assert.equal(parseJson<{ error: { code: string } }>(await put.text()).error.code, "NOT_CONNECTED");
  const get = await handle(pagesRequest("GET"), notionEnv("test-master-key"), { query, now: () => NOW });
  assert.equal(get.status, 403);
  assert.equal(parseJson<{ error: { code: string } }>(await get.text()).error.code, "NOT_CONNECTED");
});

test("notion page selection needs the feature flag", async () => {
  const { query } = recorder();
  const env: CoreEnv = { APP_ENV: "production" };
  const put = await handle(pagesRequest("PUT", { pageIds: [NOTION_PAGE] }), env, { query, now: () => NOW });
  assert.equal(put.status, 403);
  assert.equal(parseJson<{ error: { code: string } }>(await put.text()).error.code, "FEATURE_DISABLED");
  const get = await handle(pagesRequest("GET"), env, { query, now: () => NOW });
  assert.equal(get.status, 403);
});

test("a PUT replaces the picked Notion pages and GET returns them sorted unique", async () => {
  const other = "fedcba98-7654-3210-fedc-ba9876543210";
  const stored = new Set<string>();
  const { query } = recorder((sql, params) => {
    if (sql.startsWith("SELECT 1 FROM notion_connections")) {return [{ "?column?": 1 }];}
    if (sql.startsWith("DELETE FROM notion_page_selections")) {stored.clear(); return [];}
    if (sql.startsWith("INSERT INTO notion_page_selections")) {stored.add(String(params[1])); return [];}
    if (sql.startsWith("SELECT p.page_id, s.file_name FROM notion_page_selections")) {
      return [...stored].sort().map((pageId) => ({ page_id: pageId }));
    }
    return null;
  });
  const deps = { query, now: () => NOW };
  const put = await handle(pagesRequest("PUT", { pageIds: [other, NOTION_PAGE, other] }), notionEnv("test-master-key"), deps);
  assert.equal(put.status, 200);
  assert.deepEqual(parseJson<{ data: { pageIds: Array<string> } }>(await put.text()).data.pageIds, [NOTION_PAGE, other]);
  const get = await handle(pagesRequest("GET"), notionEnv("test-master-key"), deps);
  assert.equal(get.status, 200);
  assert.deepEqual(parseJson<{ data: { pageIds: Array<string> } }>(await get.text()).data.pageIds, [NOTION_PAGE, other]);
});

test("notionRead refuses any path except page reads and block children, and any non-GET method", async () => {
  const { query } = recorder();
  const ctx = ctxFor({
    query,
    fetch: async () => { throw new Error("fetch must not be called"); },
  }, { APP_ENV: "production" }, NOW);
  await assert.rejects(() => notionRead(ctx, "token", `/pages/${NOTION_PAGE}/properties`), /not allowed/);
  await assert.rejects(() => notionRead(ctx, "token", `/pages/${NOTION_PAGE}`, "PATCH"), /GET only/);
});

test("no service file references the shared Notion token", () => {
  const root = resolve(import.meta.dirname, "../../..");
  const needle = "NOTION_" + "API_TOKEN";
  const result = spawnSync("grep", ["-rn", needle, "services"], { cwd: root, encoding: "utf8" });
  assert.equal(result.stdout, "");
});

test("the Notion callback exchanges the code and stores a sealed per-user token", async () => {
  const master = "test-master-key";
  const key = await masterKey(master);
  const { calls, query } = recorder((sql) => {
    if (sql.startsWith("DELETE FROM oauth_states")) {
      return [{
        state: "state-1",
        provider: "notion",
        code_challenge: "",
        redirect_uri: "https://core.example/api/v1/integrations/notion/callback",
        final_uri: "",
        expires_at: "2026-12-19T00:10:00Z",
        created_at: "2026-12-19T00:00:00Z",
        user_id: USER,
        purpose: "NOTION",
      }];
    }
    return null;
  });
  const tokenCalls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    tokenCalls.push({ url: String(input), init });
    return Response.json({ access_token: "plain-notion-token", workspace_id: "workspace-1", bot_id: "bot-1" });
  };
  const res = await handle(
    new Request("https://core.example/api/v1/integrations/notion/callback?state=state-1&code=code-1"),
    notionEnv(master),
    { query, now: () => NOW, fetch: fetchImpl },
  );
  assert.equal(res.status, 302);
  assert.match(res.headers.get("location") ?? "", /^push:\/\/integrations\/notion\/callback\?status=connected&state=state-1$/);
  assert.equal(tokenCalls.length, 1);
  const tokenCall = tokenCalls[0];
  assert.equal(tokenCall.url, "https://api.notion.com/v1/oauth/token");
  assert.deepEqual(JSON.parse(String(tokenCall.init?.body)), {
    grant_type: "authorization_code",
    code: "code-1",
    redirect_uri: "https://core.example/api/v1/integrations/notion/callback",
  });
  const headers = new Headers(tokenCall.init?.headers);
  assert.equal(headers.get("authorization"), "Basic " + bytesToBase64(new TextEncoder().encode("notion-client:notion-secret")));
  const insert = calls.find((call) => call.sql.includes("INSERT INTO notion_connections"));
  assert.ok(insert);
  assert.equal(insert.params[0], USER);
  assert.equal(insert.params[1], "workspace-1");
  assert.equal(insert.params[2], "bot-1");
  assert.notEqual(insert.params[3], "plain-notion-token");
  assert.equal(await open(key, insert.params[3], insert.params[4], USER, "notion"), "plain-notion-token");
});

const googleCallbackEnv = (master: string): CoreEnv => ({
  APP_ENV: "production",
  GOOGLE_CLIENT_ID: "google-client",
  GOOGLE_CLIENT_SECRET: "google-secret",
  TOKEN_ENCRYPTION_KEY: master,
});

const googleStateRow = (finalUri: string) => (sql: string) => (sql.startsWith("DELETE FROM oauth_states") ? [{
  state: "state-1",
  provider: "google",
  code_challenge: "challenge",
  redirect_uri: "https://core.example/api/v1/integrations/google/callback",
  final_uri: finalUri,
  expires_at: "2026-12-19T00:10:00Z",
  created_at: "2026-12-19T00:00:00Z",
  user_id: USER,
  purpose: "GOOGLE",
}] : null);

test("the Google callback returns to the app when consent is denied or no code arrives", async () => {
  for (const path of [
    "/api/v1/integrations/google/callback?state=state-1&error=access_denied",
    "/api/v1/integrations/google/callback?state=state-1",
  ]) {
    const { calls, query } = recorder(googleStateRow(""));
    const res = await handle(new Request("https://core.example" + path), googleCallbackEnv("test-master-key"), {
      query, now: () => NOW, fetch: async () => { throw new Error("must not call Google"); },
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "push://integrations/google/callback?status=error&reason=authorization_denied&state=state-1");
    assert.equal(calls.some((call) => call.sql.includes("INSERT INTO integration_codes")), false);
  }
});

test("the Google callback returns to the app when the token exchange fails", async () => {
  const { calls, query } = recorder(googleStateRow("http://localhost:5174/integrations/google/callback"));
  const res = await handle(
    new Request("https://core.example/api/v1/integrations/google/callback?state=state-1&code=code-1"),
    googleCallbackEnv("test-master-key"),
    { query, now: () => NOW, fetch: async () => new Response("{}", { status: 500 }) },
  );
  assert.equal(res.status, 302);
  assert.equal(
    res.headers.get("location"),
    "http://localhost:5174/integrations/google/callback?status=error&reason=exchange_failed&state=state-1",
  );
  assert.equal(calls.some((call) => call.sql.includes("INSERT INTO integration_codes")), false);
});

test("the Google callback still redirects with an integration code", async () => {
  const { calls, query } = recorder(googleStateRow(""));
  const res = await handle(
    new Request("https://core.example/api/v1/integrations/google/callback?state=state-1&code=code-1"),
    googleCallbackEnv("test-master-key"),
    {
      query,
      now: () => NOW,
      fetch: async () => Response.json({ access_token: "at", refresh_token: "rt", expires_in: 3600, scope: GMAIL }),
    },
  );
  assert.equal(res.status, 302);
  assert.match(res.headers.get("location") ?? "", /^push:\/\/integrations\/google\/callback\?code=[A-Za-z0-9_-]+&state=state-1$/);
  assert.ok(calls.some((call) => call.sql.includes("INSERT INTO integration_codes")));
});

test("GitHub file reads use an installation token and return the file text", async () => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const { query } = recorder((sql) => {
    if (sql.includes("FROM github_installations")) {
      return [{ installation_id: 1, account_login: "acme", created_at: "2026-12-01T00:00:00Z" }];
    }
    return null;
  });
  const env: CoreEnv = {
    APP_ENV: "production",
    GITHUB_READ_ENABLED: "true",
    GITHUB_APP_ID: "1",
    GITHUB_APP_PRIVATE_KEY: privateKey,
  };
  const res = await handle(
    new Request("https://core.example/api/v1/integrations/github/contents?repo=acme/repo&path=README.md", {
      headers: { authorization: "Bearer t" },
    }),
    env,
    { query, now: () => NOW, fetch: githubFetch },
  );
  assert.equal(res.status, 200);
  const body = parseJson<{ data: { path: string; kind: string; text: string } }>(await res.text());
  assert.equal(body.data.kind, "file");
  assert.equal(body.data.path, "README.md");
  assert.equal(body.data.text, "hello");
});
test("GitHub reading switched on without the GitHub App settings answers cleanly", async () => {
  const { query } = recorder(() => null);
  const env: CoreEnv = { APP_ENV: "production", GITHUB_READ_ENABLED: "true" };
  const ask = async (method: string, path: string) => {
    const res = await handle(
      new Request(`https://core.example/api/v1/integrations/github${path}`, { method, headers: { authorization: "Bearer t", "idempotency-key": "00000000-0000-4000-8000-0000000000f3" } }),
      env,
      { query, now: () => NOW },
    );
    return { status: res.status, body: parseJson<{ data?: { enabled: boolean }; error?: { code: string } }>(await res.text()) };
  };
  const status = await ask("GET", "");
  assert.deepEqual([status.status, status.body.data?.enabled], [200, false]);
  const contents = await ask("GET", "/contents?repo=acme/repo&path=README.md");
  assert.deepEqual([contents.status, contents.body.error?.code], [409, "GITHUB_NOT_CONNECTED"]);
  const install = await ask("POST", "/install");
  assert.deepEqual([install.status, install.body.error?.code], [503, "NOT_CONFIGURED"]);
});
