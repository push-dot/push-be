import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { HttpError } from "../src/http.ts";
import { disablePlugin, enablePlugin, ensureDefaults, installPlugin, listPlugins, requirementsMet, resolveEnabled, uninstallPlugin } from "../src/plugins.ts";
import { MemoryStore } from "../src/store.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const AT = "2026-12-12T00:00:00.000Z";

const ids = async (store: MemoryStore): Promise<Array<string>> =>
  (await resolveEnabled(store, USER, AT)).map((plugin) => plugin.id);

test("Push App is installed and enabled until the user turns it off or uninstalls it", async () => {
  const store = new MemoryStore();
  const listed = await listPlugins(store, USER, AT);
  const push = listed.find((plugin) => plugin.id === "push-app");
  const pstack = listed.find((plugin) => plugin.id === "pstack");
  assert.equal(push?.installed, true);
  assert.equal(push?.enabled, true);
  assert.equal(push?.ready, true);
  assert.equal(pstack?.installed, false);
  assert.equal(pstack?.enabled, false);
  assert.deepEqual(await ids(store), ["push-app"]);

  const disabled = await disablePlugin(store, USER, "push-app", AT);
  assert.equal(disabled.installed, true);
  assert.equal(disabled.enabled, false);
  assert.deepEqual(await ids(store), []);

  const uninstalled = await uninstallPlugin(store, USER, "push-app", AT);
  assert.equal(uninstalled.installed, false);
  const again = await listPlugins(store, USER, AT);
  assert.equal(again.find((plugin) => plugin.id === "push-app")?.installed, false);
  assert.deepEqual(await ids(store), []);

  const restored = await installPlugin(store, USER, "push-app", {}, AT);
  assert.equal(restored.installed, true);
  assert.equal(restored.enabled, true);
  assert.deepEqual(await ids(store), ["push-app"]);
});

test("a skill is injected only after install, and disable leaves it installed", async () => {
  const store = new MemoryStore();
  await listPlugins(store, USER, AT);
  const refused = await enablePlugin(store, USER, "pstack", AT).then(() => "", (error: unknown) => (error instanceof HttpError ? error.code : ""));
  assert.equal(refused, "NOT_INSTALLED");

  const installed = await installPlugin(store, USER, "pstack", { model: "small" }, AT);
  assert.equal(installed.installed, true);
  assert.equal(installed.enabled, true);
  assert.equal(installed.installedVersion, "0.15.51");
  assert.deepEqual(installed.config, { model: "small" });
  const resolved = await resolveEnabled(store, USER, AT);
  const skill = resolved.find((plugin) => plugin.id === "pstack");
  assert.equal(skill?.kind, "skill");
  assert.equal(skill?.bundle?.commit, "aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb");
  const prove = skill?.bundle?.parts.find((part) => part.name === "principle-prove-it-works");
  assert.equal(prove?.kind, "rule");
  assert.match(prove?.body ?? "", /Prove It Works/);
  assert.equal(skill?.config.model, "small");

  const off = await disablePlugin(store, USER, "pstack", AT);
  assert.equal(off.installed, true);
  assert.equal(off.enabled, false);
  assert.equal((await resolveEnabled(store, USER, AT)).some((plugin) => plugin.id === "pstack"), false);

  await enablePlugin(store, USER, "pstack", AT);
  assert.equal((await resolveEnabled(store, USER, AT)).some((plugin) => plugin.id === "pstack"), true);

  await uninstallPlugin(store, USER, "pstack", AT);
  assert.equal((await listPlugins(store, USER, AT)).find((plugin) => plugin.id === "pstack")?.installed, false);
});

test("reinstall updates config and version and does not re-enable a plugin the user turned off", async () => {
  const store = new MemoryStore();
  await installPlugin(store, USER, "superpowers", {}, AT);
  await disablePlugin(store, USER, "superpowers", AT);
  const again = await installPlugin(store, USER, "superpowers", { replaced: true }, AT);
  assert.equal(again.enabled, false);
  assert.equal(again.installedVersion, "6.1.1");
  assert.deepEqual(again.config, { replaced: true });
});

test("unknown plugin ids are not installed", async () => {
  const store = new MemoryStore();
  await assert.rejects(() => installPlugin(store, USER, "not-a-plugin", {}, AT), (error: { status?: number }) => error.status === 404);
});

test("requirements keep a plugin out of a session until config satisfies them", () => {
  assert.equal(requirementsMet(["consent"], {}), false);
  assert.equal(requirementsMet(["consent"], { consent: true }), true);
  assert.equal(requirementsMet(["account"], { account: "" }), false);
  assert.equal(requirementsMet(["account"], { account: "gh-1" }), true);
  assert.equal(requirementsMet(["config"], {}), false);
  assert.equal(requirementsMet(["config"], { theme: "quiet" }), true);
  assert.equal(requirementsMet([], {}), true);
});

test("a dismissal beats a stale ensureDefaults snapshot", async () => {
  const store = new MemoryStore();
  const real = store.listDismissals.bind(store);
  let first = true;
  store.listDismissals = (userId: string): Promise<Array<string>> => {
    if (!first) {return real(userId);}
    first = false;
    return real(userId).then(async (rows) => {
      await store.dismiss(USER, "push-app", AT);
      return rows;
    });
  };
  await ensureDefaults(store, USER, AT);
  assert.equal(await store.getInstall(USER, "push-app"), null);
});

test("install, enable, disable, and uninstall each record one event", async () => {
  const store = new MemoryStore();
  await installPlugin(store, USER, "pstack", {}, AT);
  assert.deepEqual(
    store.installEvents.map((event) => [event.action, event.fromVersion, event.toVersion, event.fromPermissions, event.toPermissions]),
    [["install", null, "0.15.51", null, ["agents", "commands", "rules"]]],
  );

  await disablePlugin(store, USER, "pstack", AT);
  await enablePlugin(store, USER, "pstack", AT);
  await uninstallPlugin(store, USER, "pstack", AT);

  assert.deepEqual(store.installEvents.map((event) => event.action), ["install", "disable", "enable", "uninstall"]);
  const enable = store.installEvents[2];
  assert.deepEqual(enable?.fromPermissions, ["agents", "commands", "rules"]);
  assert.deepEqual(enable?.toPermissions, ["agents", "commands", "rules"]);
  const uninstall = store.installEvents[3];
  assert.equal(uninstall?.fromVersion, "0.15.51");
  assert.equal(uninstall.toVersion, null);
  assert.deepEqual(uninstall.fromPermissions, ["agents", "commands", "rules"]);
  assert.equal(uninstall.toPermissions, null);
});

test("the install table does not pin plugin ids in SQL", () => {
  const sql = readFileSync(new URL("../../../db/migrations/0101_code_schema.sql", import.meta.url), "utf8");
  assert.match(sql, /CREATE TABLE code\.plugin_installs/);
  assert.match(sql, /config jsonb NOT NULL DEFAULT '\{\}'/);
  assert.doesNotMatch(sql, /plugin_id text NOT NULL CHECK/);
  assert.match(sql, /CREATE SCHEMA code/);
});
