import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";

import { bytesToBase64, encryptAes, masterKey } from "../src/crypto.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv } from "../src/handler.ts";
import { USER, parseJson, recorder } from "../test-support/recorder.ts";

const NOW = new Date("2026-12-19T00:00:00Z");
const GMAIL = "https://www.googleapis.com/auth/gmail.readonly";
const CALENDAR = "https://www.googleapis.com/auth/calendar.events";
const DRIVE = "https://www.googleapis.com/auth/drive.file";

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
  if (url.endsWith("/pages/page-1234")) {
    return Response.json({
      url: "https://notion.so/page-1234",
      properties: { Name: { type: "title", title: [{ plain_text: "포트폴리오" }] } },
    });
  }
  if (url.includes("/blocks/page-1234/children")) {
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

const googleIntegration = async (master: string, scopes: Array<string>) => {
  const sealed = await encryptAes(await masterKey(master), "access-token", USER, "google");
  return {
    user_id: USER,
    access_ciphertext: bytesToBase64(sealed.ciphertext),
    access_nonce: bytesToBase64(sealed.nonce),
    refresh_ciphertext: null,
    refresh_nonce: null,
    token_expires_at: null,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    scopes,
  };
};

test("a picked Drive file is imported as a RAG source and never touches memory", async () => {
  const master = "drive-master";
  const integration = await googleIntegration(master, [GMAIL, CALENDAR, DRIVE]);
  const { calls, query } = recorder((sql) => {
    if (sql.includes("FROM google_integrations")) {return [integration];}
    if (sql.includes("INSERT INTO sources")) {return [{ id: "source-drive" }];}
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
  assert.ok(calls.some((call) => call.sql.includes("record_bot_audit_event")));
});

test("a picked Notion page is imported, and disconnect deletes its sources", async () => {
  const { calls, query } = recorder((sql) => {
    if (sql.includes("INSERT INTO sources")) {return [{ id: "source-notion" }];}
    if (sql.startsWith("DELETE FROM sources")) {return [{ id: "source-notion" }];}
    return null;
  });
  const env: CoreEnv = {
    APP_ENV: "production",
    NOTION_ENABLED: "true",
    NOTION_API_TOKEN: "notion-token",
  };
  const res = await handle(
    new Request("https://core.example/api/v1/integrations/notion/import", {
      method: "POST",
      headers: {
        authorization: "Bearer t",
        "content-type": "application/json",
        "idempotency-key": "00000000-0000-4000-8000-0000000000f2",
      },
      body: JSON.stringify({ pageId: "page-1234" }),
    }),
    env,
    { query, now: () => NOW, fetch: notionFetch },
  );
  assert.equal(res.status, 200);
  const body = parseJson<{ data: { sourceId: string; title: string; text: string } }>(await res.text());
  assert.equal(body.data.title, "포트폴리오");
  assert.match(body.data.text, /원격 근무 경험\n결제 시스템/);
  const insert = calls.find((call) => call.sql.includes("INSERT INTO sources"));
  assert.ok(insert);
  assert.equal(insert.params[6], "NOTION");
  assert.equal(insert.params[9], "page-1234");

  const disconnect = await handle(
    new Request("https://core.example/api/v1/integrations/notion", {
      method: "DELETE",
      headers: { authorization: "Bearer t" },
    }),
    env,
    { query, now: () => NOW, fetch: notionFetch },
  );
  assert.equal(disconnect.status, 204);
  assert.ok(calls.some((call) => call.sql.startsWith("DELETE FROM sources") && call.params[1] === "NOTION"));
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