import assert from "node:assert/strict";
import { test } from "node:test";

import { github, outside } from "../src/outside.ts";
import { ctxWith } from "../test-support/ctx.ts";
import { local } from "../test-support/faulty.ts";

test("a 200 answer with a broken body is the service's 502, not a raw error", { timeout: 5000 }, async (t) => {
  const server = await local((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{\"token\": ");
  });
  t.after(server.close);
  const res = await outside(server.fetch, "google")("https://service.test/x");
  await assert.rejects(() => res.json(), { status: 502, code: "PROVIDER_ERROR" });
  const listed = await github(ctxWith({}, { fetch: server.fetch }))("https://api.github.com/x");
  await assert.rejects(() => listed.json(), { status: 502, code: "GITHUB_API_ERROR" });
});
