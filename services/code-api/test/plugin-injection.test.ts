import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { PSTACK } from "../src/bundles/pstack.ts";
import { SUPERPOWERS } from "../src/bundles/superpowers.ts";
import { disablePlugin, enablePlugin, installPlugin, listPlugins, resolveEnabled, uninstallPlugin } from "../src/plugins.ts";
import { MockRunner } from "./mock-runner.ts";
import { SessionRuntime } from "../src/session.ts";
import type { ToolEnv } from "../src/session-values.ts";
import { MemoryStore } from "../src/store.ts";
import type { ResolvedPlugin } from "../src/plugins.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const AT = "2026-12-12T00:00:00.000Z";
const tools: ToolEnv = { secret: "", origin: "", fetchImpl: fetch, nowMs: () => Date.parse(AT) };

function part(plugin: ResolvedPlugin | undefined, name: string) {
  return plugin?.bundle?.parts.find((item) => item.name === name);
}

async function run(store: MemoryStore): Promise<Array<ResolvedPlugin>> {
  const mock = new MockRunner();
  const runtime = new SessionRuntime(store, mock, () => new Date(AT), tools);
  const id = crypto.randomUUID();
  await store.insertSession({
    id, ownerUserId: USER, title: "Code", repoFullName: null, conversationId: null, approvalId: null, botId: null, model: null, idempotencyKey: null, at: AT,
  });
  const res = await runtime.fetch(new Request("https://code-session/message", {
    method: "POST",
    headers: { "x-push-act-as": USER, "x-code-session": id, "content-type": "application/json" },
    body: JSON.stringify({ text: "build it" }),
  }));
  await res.text();
  return mock.seen[0]?.plugins ?? [];
}

function leakedBundlePaths(parts: ReadonlyArray<{ path: string }>): Array<string> {
  const leaked: Array<string> = [];
  for (const part of parts) {
    const segments = part.path.split("/");
    if (segments.includes("test") || segments.at(-1) === "report.md") {leaked.push(part.path);}
  }
  return leaked;
}

test("pstack and superpowers bundles contain no test directories or report.md files", () => {
  assert.deepEqual(leakedBundlePaths(PSTACK.parts), []);
  assert.deepEqual(leakedBundlePaths(SUPERPOWERS.parts), []);
  assert.equal(PSTACK.parts.some((part) => part.path === "skills/tdd/SKILL.md"), true);
  assert.equal(SUPERPOWERS.parts.some((part) => part.path === "skills/using-superpowers/SKILL.md"), true);
});

test("the generated superpowers bundle matches the vendored snapshot", () => {
  const disk = readFileSync(new URL("../vendor/superpowers/skills/using-superpowers/SKILL.md", import.meta.url), "utf8");
  const part = SUPERPOWERS.parts.find((item) => item.path === "skills/using-superpowers/SKILL.md");
  assert.equal(part?.body, disk);
  assert.equal(SUPERPOWERS.commit, "d884ae04edebef577e82ff7c4e143debd0bbec99");
});

test("pstack and superpowers content is injected only while installed and enabled", async () => {
  const store = new MemoryStore();
  await resolveEnabled(store, USER, AT);

  const none = await run(store);
  assert.equal(none.some((plugin) => plugin.id === "pstack" || plugin.id === "superpowers"), false);
  assert.equal(none.some((plugin) => plugin.id === "push-app"), true);

  await installPlugin(store, USER, "pstack", {}, AT);
  await installPlugin(store, USER, "superpowers", {}, AT);
  await disablePlugin(store, USER, "pstack", AT);
  const disabled = await run(store);
  assert.equal(disabled.some((plugin) => plugin.id === "pstack"), false);
  const powers = disabled.find((plugin) => plugin.id === "superpowers");
  assert.equal(powers?.bundle?.version, "6.1.1");
  assert.equal(powers?.bundle?.license, "MIT");
  assert.match(part(powers, "using-superpowers")?.body ?? "", /Invoke relevant or requested skills BEFORE any response/);
  const hook = powers?.bundle?.parts.find((item) => item.kind === "hook" && item.path === "hooks/hooks-cursor.json");
  assert.match(hook?.body ?? "", /sessionStart/);

  await enablePlugin(store, USER, "pstack", AT);
  const both = await run(store);
  const pstack = both.find((plugin) => plugin.id === "pstack");
  assert.equal(pstack?.bundle?.commit, "aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb");
  assert.match(part(pstack, "principle-prove-it-works")?.body ?? "", /Prove It Works/);
  assert.equal(part(pstack, "principle-prove-it-works")?.kind, "rule");
  assert.match(part(pstack, "poteto-mode")?.body ?? "", /poteto's agent style/);
  assert.equal(part(pstack, "poteto-mode")?.kind, "command");
  const agent = pstack?.bundle?.parts.find((item) => item.path === "agents/poteto-agent.md");
  assert.equal(agent?.kind, "agent");
  assert.match(agent?.body ?? "", /Poteto subagent/);
  assert.equal(both.some((plugin) => plugin.id === "push-app"), true);

  await disablePlugin(store, USER, "superpowers", AT);
  await uninstallPlugin(store, USER, "pstack", AT);
  const removed = await run(store);
  assert.equal(removed.some((plugin) => plugin.id === "pstack" || plugin.id === "superpowers"), false);
  assert.equal(removed.find((plugin) => plugin.id === "push-app")?.tools?.some((tool) => tool.name === "get_my_profile"), true);
});

test("a version that needs permissions the user has not granted waits for re-approval", async () => {
  const store = new MemoryStore();
  await store.insertInstall({
    userId: USER, pluginId: "pstack", enabled: true, version: "0.15.51", config: {},
    grantedPermissions: ["skills"], at: AT,
  });
  const listed = (await listPlugins(store, USER, AT)).find((plugin) => plugin.id === "pstack");
  assert.equal(listed?.reapprovalRequired, true);
  assert.deepEqual(listed?.addedPermissions, ["agents", "commands", "rules"]);

  const before = await run(store);
  assert.equal(before.some((plugin) => plugin.id === "pstack"), false);
  assert.equal(part(before.find((plugin) => plugin.id === "pstack"), "poteto-mode"), undefined);

  const enabled = await enablePlugin(store, USER, "pstack", AT);
  assert.equal(enabled.reapprovalRequired, false);
  assert.deepEqual(enabled.addedPermissions, []);
  const after = await run(store);
  assert.match(part(after.find((plugin) => plugin.id === "pstack"), "poteto-mode")?.body ?? "", /poteto's agent style/);
});

test("turning Push App off removes its tools and leaves an enabled skill bundle", async () => {
  const store = new MemoryStore();
  await installPlugin(store, USER, "superpowers", {}, AT);
  await disablePlugin(store, USER, "push-app", AT);
  const plugins = await run(store);
  assert.equal(plugins.some((plugin) => plugin.id === "push-app"), false);
  assert.match(part(plugins.find((plugin) => plugin.id === "superpowers"), "test-driven-development")?.body ?? "", /Write the test first/);
});
