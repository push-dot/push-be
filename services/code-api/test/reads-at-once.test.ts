import assert from "node:assert/strict";
import { test } from "node:test";

import { handle } from "../src/handler.ts";
import type { CodeDeps } from "../src/handler.ts";
import { CATALOG, listPlugins } from "../src/plugins.ts";
import { MemoryStore } from "../src/store.ts";
import { NOW, SECRET, USER, signedRequest } from "./sign.ts";

const AT = NOW.toISOString();

const refused = async (): Promise<never> => { throw new Error("not asked in this test"); };

test("a FREE account gets 403 for the session list even when the list fails", async () => {
  const store = new MemoryStore();
  store.listSessions = refused;
  const deps: CodeDeps = {
    store, host: { fetch: refused }, now: () => NOW, nowMs: () => NOW.getTime(),
    termsOf: async () => "1.4", transferOf: async () => ({ agreed: true, needs: null }), keyStateOf: async () => null,
    planOf: async () => "FREE",
  };
  const res = await handle(await signedRequest("GET", "/api/v1/code/sessions", ""), { APP_ENV: "development", CODE_HMAC_SECRET: SECRET }, deps);
  assert.equal(res.status, 403);
});

test("a new account gets its default plugins in the first answer, and one with all of them reads the installs once", async (t) => {
  // No plugin of today's catalog is installed by default, so one is made to be.
  const plugin = CATALOG[0];
  assert.ok(plugin);
  const before = plugin.defaultInstalled;
  Object.assign(plugin, { defaultInstalled: true });
  t.after(() => { Object.assign(plugin, { defaultInstalled: before }); });
  const store = new MemoryStore();
  const first = await listPlugins(store, USER, AT);
  assert.equal(first.find((item) => item.id === plugin.id)?.installed, true);
  let reads = 0;
  const listInstalls = store.listInstalls.bind(store);
  store.listInstalls = (userId) => { reads += 1; return listInstalls(userId); };
  assert.deepEqual(await listPlugins(store, USER, AT), first);
  assert.equal(reads, 1);
});
