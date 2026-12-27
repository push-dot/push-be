import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";

import { CORE, sendCore } from "../src/core-call.ts";

CORE.limitMs = 200;

for (const fault of ["hang", "cut", "cut-body"]) {
  test(`a core call ends with PROVIDER_ERROR when core does this: ${fault}`, { timeout: 5000 }, async (t) => {
    const server = createServer((request, response) => {
      if (fault === "cut") {request.socket.destroy(); return;}
      if (fault === "cut-body") {
        response.writeHead(200, { "content-length": "100" });
        response.write("{", () => response.socket?.destroy());
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.closeAllConnections(); server.close(); });
    const address = server.address();
    if (typeof address !== "object" || address === null) {throw new Error("no port");}
    const fetchImpl: typeof fetch = (_input, init) => fetch(`http://127.0.0.1:${address.port}/`, init);
    const call = { method: "GET", path: "/api/v1/x", query: "", body: new Uint8Array(), idempotencyKey: "" };
    await assert.rejects(() => sendCore({ secret: "s".repeat(32), origin: "https://core.test", fetchImpl, userId: "u", nowMs: Date.now() }, call), { status: 502, code: "PROVIDER_ERROR" });
  });
}
