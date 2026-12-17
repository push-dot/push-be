import assert from "node:assert/strict";
import { test } from "node:test";

import { CODE_SIG_WINDOW_MS } from "../src/hmac.ts";
import { CodeNonce, MemoryNonceStore, nonceStoreFrom } from "../src/nonce.ts";
import type { SessionNamespace } from "../src/types.ts";

test("a memory store accepts a nonce once inside the window", async () => {
  const store = new MemoryNonceStore();
  const now = 1000;
  assert.equal(await store.claim("a", now), "ok");
  assert.equal(await store.claim("a", now + 1), "replay");
  assert.equal(await store.claim("b", now), "ok");
  assert.equal(await store.claim("a", now + CODE_SIG_WINDOW_MS), "ok");
});

test("the nonce object records a claim and rejects a replay", async () => {
  const values = new Map<string, number>();
  let alarm: number | null = null;
  const nonce = new CodeNonce({
    storage: {
      get: (key) => Promise.resolve(values.get(key)),
      put: (key, value) => {
        values.set(key, value);
        return Promise.resolve();
      },
      delete: (key) => Promise.resolve(values.delete(key)),
      list: () => Promise.resolve(values),
      getAlarm: () => Promise.resolve(alarm),
      setAlarm: (scheduledTime) => {
        alarm = scheduledTime;
        return Promise.resolve();
      },
    },
  });
  const body = JSON.stringify({ nonce: "abc", nowMs: 5000 });
  const first = await nonce.fetch(new Request("https://code-nonce/claim", { method: "POST", body }));
  const firstBody: { result: string } = await first.json();
  assert.equal(firstBody.result, "ok");
  const second = await nonce.fetch(new Request("https://code-nonce/claim", { method: "POST", body }));
  const secondBody: { result: string } = await second.json();
  assert.equal(secondBody.result, "replay");
  assert.equal(alarm, 5000 + CODE_SIG_WINDOW_MS);
});

test("nonceStoreFrom reads the replay result from the object", async () => {
  const namespace: SessionNamespace = {
    idFromName: () => ({ toString: () => "replay" }),
    get: () => ({
      fetch: () => Promise.resolve(Response.json({ result: "replay" })),
    }),
  };
  assert.equal(await nonceStoreFrom(namespace).claim("abc", 1), "replay");
});
