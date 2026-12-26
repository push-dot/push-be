import assert from "node:assert/strict";
import { test } from "node:test";

import { PSTACK } from "../src/bundles/pstack.ts";
import { SUPERPOWERS } from "../src/bundles/superpowers.ts";
import { bundleHash, PLUGIN_PINS } from "../src/plugin-pins.ts";
import { CATALOG, installPlugin, resolveEnabled } from "../src/plugins.ts";
import type { ResolvedPlugin } from "../src/plugins.ts";
import { MemoryStore } from "../src/store.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const AT = "2026-12-12T00:00:00.000Z";

test("the vendored bundles match their reviewed pins", async () => {
  assert.equal(await bundleHash(PSTACK), PLUGIN_PINS.pstack);
  assert.equal(await bundleHash(SUPERPOWERS), PLUGIN_PINS.superpowers);
});

test("a bundle whose hash is not its reviewed pin is refused and the other plugins still resolve", async () => {
  const store = new MemoryStore();
  await installPlugin(store, USER, "pstack", {}, AT);
  await installPlugin(store, USER, "superpowers", {}, AT);
  const pstack = CATALOG.find((plugin) => plugin.id === "pstack");
  const other = CATALOG.find((plugin) => plugin.id === "superpowers");
  if (!pstack?.bundle || !other) {throw new Error("catalog fixture missing");}
  const tampered = {
    ...pstack,
    bundle: {
      ...pstack.bundle,
      parts: pstack.bundle.parts.map((part, index) => (index === 0 ? { ...part, body: `${part.body}\ntampered` } : part)),
    },
  };
  const errors: Array<string> = [];
  const original = console.error;
  console.error = (...args: Array<unknown>) => { errors.push(args.map(String).join(" ")); };
  let resolved: Array<ResolvedPlugin> = [];
  try {
    resolved = await resolveEnabled(store, USER, AT, [tampered, other]);
  } finally {
    console.error = original;
  }
  assert.deepEqual(resolved.map((plugin) => plugin.id), ["superpowers"]);
  assert.equal(
    errors.some((line) => line.includes('"pluginRefused":"pstack"') && line.includes('"reason":"hash"')),
    true,
  );
});