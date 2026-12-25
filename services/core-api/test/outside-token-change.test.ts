import assert from "node:assert/strict";
import { test } from "node:test";

import { bytesToBase64, encryptAes, masterKey } from "../src/crypto.ts";
import { storeUserAuthorization } from "../src/github-user.ts";
import { LIMIT_MS } from "../src/outside.ts";
import { notionFetch } from "../src/routes/notion-client.ts";
import { ctxWith } from "../test-support/ctx.ts";
import { local } from "../test-support/faulty.ts";

// The exchange answers after the usual limit of these services and inside its own.
LIMIT_MS.github = 100;
LIMIT_MS.notion = 100;
LIMIT_MS.tokenChange = 2000;

const late = (response: { writeHead: (status: number, headers: Record<string, string>) => void; end: (body: string) => void }) => {
  setTimeout(() => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ access_token: "new", refresh_token: "next" }));
  }, 300);
};

const env = { TOKEN_ENCRYPTION_KEY: "key", GITHUB_APP_CLIENT_ID: "id", GITHUB_APP_CLIENT_SECRET: "[REDACTED-SECRET-44d8ab30]", NOTION_CLIENT_ID: "id", NOTION_CLIENT_SECRET: "[REDACTED-SECRET-9758d44a]" };

test("a slow GitHub token exchange is not given up on", { timeout: 5000 }, async (t) => {
  const server = await local((request, response) => {
    if (request.url?.includes("access_token")) {late(response); return;}
    response.writeHead(404);
    response.end();
  });
  t.after(server.close);
  assert.equal(await storeUserAuthorization(ctxWith(env, { fetch: server.fetch }), "u", "code"), null);
});

test("a slow Notion token refresh is not given up on", { timeout: 5000 }, async (t) => {
  const server = await local((request, response) => {
    if (request.url?.includes("oauth/token")) {late(response); return;}
    response.writeHead(request.headers.authorization === "Bearer new" ? 200 : 401, { "content-type": "application/json" });
    response.end("{}");
  });
  t.after(server.close);
  const key = await masterKey(env.TOKEN_ENCRYPTION_KEY);
  const sealed = await encryptAes(key, "old", "u", "notion");
  const connection = {
    access_ciphertext: bytesToBase64(sealed.ciphertext), access_nonce: bytesToBase64(sealed.nonce),
    refresh_ciphertext: bytesToBase64(sealed.ciphertext), refresh_nonce: bytesToBase64(sealed.nonce),
  };
  const res = await notionFetch(ctxWith(env, { fetch: server.fetch }), connection, "POST", "/search", {});
  assert.equal(res.status, 200);
});
