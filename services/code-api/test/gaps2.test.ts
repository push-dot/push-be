import assert from "node:assert/strict";
import { test } from "node:test";

import { coreRuns } from "../src/core-runs.ts";
import { containerSandbox } from "../src/sandbox.ts";
import type { ContainerLike } from "../src/sandbox.ts";

test("a lost run is settled as lost, with its changes, so core can make it free", async () => {
  const sent: Array<unknown> = [];
  const core = coreRuns({
    secret: "test-secret", origin: "https://push.example", nowMs: () => 0, fetchImpl: async () => assert.fail("a public address was called"),
    binding: { fetch: async (request: Request) => { sent.push(await request.json()); return Response.json({ data: { lostFree: true } }); } },
  }, "u-1");
  const free = await core.settle("r-1", { input: 1, output: 2, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, "standard-1", false, false, false, { changes: true });
  assert.equal(free, true);
  assert.deepEqual(sent, [{ usage: { input: 1, output: 2, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, instance: "standard-1", lost: true, changes: true }]);
});

test("a container that cannot run a command is not alive", async () => {
  const container: ContainerLike = {
    running: true, images: { agent: "registry/agent:1" },
    start: () => {},
    setInactivityTimeout: async () => undefined,
    interceptOutboundHttps: async () => undefined,
    interceptAllOutboundHttp: async () => undefined,
    exec: async () => { throw new Error("container gone"); },
  };
  assert.equal(await containerSandbox(container).alive?.(), false);
});
