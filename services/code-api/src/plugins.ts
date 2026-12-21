/**
 * Plugin catalog lives in the worker, not in a checked SQL list, so a new
 * plugin (including a third-party one) is a catalog entry. The install table
 * stores whatever id the catalog names.
 *
 * A row means installed. Enabled is a second flag. Only installed AND enabled
 * plugins that meet their requirements are handed to the runner.
 * Push App is default-installed: the first read inserts the row. Uninstall
 * records a dismissal so the default does not come back.
 */

import { PSTACK } from "./bundles/pstack.ts";
import { SUPERPOWERS } from "./bundles/superpowers.ts";
import { HttpError, fieldError, isJsonObject } from "./http.ts";
import type { JsonObject } from "./http.ts";
import type { PluginBundle, PluginPartKind } from "./manifest.ts";
import { verifyBundle } from "./plugin-pins.ts";
import { PUSH_APP_TOOLS } from "./push-app.ts";
import type { PushAppTool } from "./push-app.ts";
import type { PluginInstall, SessionStore } from "./types.ts";

export type PluginKind = "skill" | "tools";

export type PluginRequirement = "config" | "account" | "consent";

export interface CatalogPlugin {
  id: string;
  name: string;
  description: string;
  version: string;
  kind: PluginKind;
  defaultInstalled: boolean;
  requirements: Array<PluginRequirement>;
  /** Real skills, hooks, rules, and commands. Absent for tool-only plugins. */
  bundle?: PluginBundle;
}

export const CATALOG: ReadonlyArray<CatalogPlugin> = [
  {
    id: "pstack",
    name: "pstack",
    description: "if you want to go fast, go deep first. pstack helps you write less, but higher quality code. rigorous agent workflows you can parallelize with confidence.",
    version: PSTACK.version,
    kind: "skill",
    defaultInstalled: false,
    requirements: [],
    bundle: PSTACK,
  },
  {
    id: "superpowers",
    name: "superpowers",
    description: "Core skills library: TDD, debugging, collaboration patterns, and proven techniques",
    version: SUPERPOWERS.version,
    kind: "skill",
    defaultInstalled: false,
    requirements: [],
    bundle: SUPERPOWERS,
  },
  {
    id: "push-app",
    name: "Push App",
    description: "Lets the agent use Push app features (postings, profile, calendar, offers) as the signed-in user.",
    version: "1",
    kind: "tools",
    defaultInstalled: true,
    requirements: [],
  },
];

const PLUGIN_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CONFIG_MAX = 8192;

const PART_PERMISSIONS: Record<PluginPartKind, string> = {
  skill: "skills",
  agent: "agents",
  hook: "hooks",
  command: "commands",
  rule: "rules",
};

export const permissionsOf = (plugin: CatalogPlugin): Array<string> => {
  if (!plugin.bundle) {return plugin.kind === "tools" ? ["tools:push-app"] : [];}
  return [...new Set(plugin.bundle.parts.map((part) => PART_PERMISSIONS[part.kind]))].sort();
};

export interface PluginView {
  id: string;
  name: string;
  description: string;
  version: string;
  kind: PluginKind;
  defaultInstalled: boolean;
  requirements: Array<PluginRequirement>;
  installed: boolean;
  enabled: boolean;
  installedVersion: string | null;
  config: JsonObject;
  ready: boolean;
  permissions: Array<string>;
  addedPermissions: Array<string>;
  reapprovalRequired: boolean;
}

export interface ResolvedPlugin {
  id: string;
  name: string;
  kind: PluginKind;
  version: string;
  config: JsonObject;
  requirements: Array<PluginRequirement>;
  /** Present only when the plugin is installed and enabled. The runner reads these parts. */
  bundle?: PluginBundle;
  tools?: ReadonlyArray<PushAppTool>;
}

export function catalogPlugin(id: string): CatalogPlugin | null {
  if (!PLUGIN_ID.test(id)) {return null;}
  return CATALOG.find((plugin) => plugin.id === id) ?? null;
}

/** A future plugin that needs settings, an account link, or consent stays out of the run until config says so. */
export function requirementsMet(requirements: ReadonlyArray<PluginRequirement>, config: JsonObject): boolean {
  if (requirements.includes("consent") && config.consent !== true) {return false;}
  if (requirements.includes("account") && (typeof config.account !== "string" || config.account.length === 0)) {return false;}
  if (requirements.includes("config") && Object.keys(config).length === 0) {return false;}
  return true;
}

export function parseConfig(value: unknown): JsonObject {
  if (value === undefined) {return {};}
  if (!isJsonObject(value)) {throw fieldError("config", "must be a json object");}
  if (JSON.stringify(value).length > CONFIG_MAX) {throw fieldError("config", "must be at most 8 KiB");}
  return value;
}

function view(plugin: CatalogPlugin, row: PluginInstall | null): PluginView {
  const config = row?.config ?? {};
  const installed = row !== null;
  const enabled = installed && row.enabled;
  const permissions = permissionsOf(plugin);
  const addedPermissions = installed ? permissions.filter((permission) => !row.grantedPermissions.includes(permission)) : [];
  return {
    id: plugin.id,
    name: plugin.name,
    description: plugin.description,
    version: plugin.version,
    kind: plugin.kind,
    defaultInstalled: plugin.defaultInstalled,
    requirements: plugin.requirements,
    installed,
    enabled,
    installedVersion: row?.version ?? null,
    config,
    ready: installed && enabled && requirementsMet(plugin.requirements, config),
    permissions,
    addedPermissions,
    reapprovalRequired: installed && addedPermissions.length > 0,
  };
}

function toResolved(plugin: CatalogPlugin, row: PluginInstall): ResolvedPlugin {
  const resolved: ResolvedPlugin = {
    id: plugin.id,
    name: plugin.name,
    kind: plugin.kind,
    version: row.version,
    config: row.config,
    requirements: plugin.requirements,
  };
  if (plugin.bundle) {resolved.bundle = plugin.bundle;}
  if (plugin.id === "push-app") {resolved.tools = PUSH_APP_TOOLS;}
  return resolved;
}

/** Insert default-installed plugins the user has not dismissed. Idempotent. */
export async function ensureDefaults(store: SessionStore, userId: string, at: string): Promise<void> {
  const [installs, dismissed] = await Promise.all([store.listInstalls(userId), store.listDismissals(userId)]);
  const have = new Set(installs.map((row) => row.pluginId));
  const gone = new Set(dismissed);
  for (const plugin of CATALOG) {
    if (!plugin.defaultInstalled || have.has(plugin.id) || gone.has(plugin.id)) {continue;}
    await store.insertInstall({
      userId, pluginId: plugin.id, enabled: true, version: plugin.version, config: {}, grantedPermissions: permissionsOf(plugin), at,
    });
  }
}

export async function listPlugins(store: SessionStore, userId: string, at: string): Promise<Array<PluginView>> {
  await ensureDefaults(store, userId, at);
  const installs = await store.listInstalls(userId);
  return CATALOG.map((plugin) => view(plugin, installs.find((row) => row.pluginId === plugin.id) ?? null));
}

const hashRefusals = new Set<string>();

export async function resolveEnabled(
  store: SessionStore, userId: string, at: string, catalog: ReadonlyArray<CatalogPlugin> = CATALOG,
): Promise<Array<ResolvedPlugin>> {
  await ensureDefaults(store, userId, at);
  const installs = await store.listInstalls(userId);
  const out: Array<ResolvedPlugin> = [];
  for (const plugin of catalog) {
    const row = installs.find((item) => item.pluginId === plugin.id);
    if (!row?.enabled || !requirementsMet(plugin.requirements, row.config)) {continue;}
    if (permissionsOf(plugin).some((permission) => !row.grantedPermissions.includes(permission))) {continue;}
    if (plugin.bundle && !(await verifyBundle(plugin))) {
      if (!hashRefusals.has(plugin.id)) {
        hashRefusals.add(plugin.id);
        console.error(JSON.stringify({ pluginRefused: plugin.id, reason: "hash" }));
      }
      continue;
    }
    out.push(toResolved(plugin, row));
  }
  return out;
}

function requirePlugin(id: string): CatalogPlugin {
  const plugin = catalogPlugin(id);
  if (!plugin) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  return plugin;
}

export async function installPlugin(
  store: SessionStore, userId: string, pluginId: string, config: JsonObject, at: string,
): Promise<PluginView> {
  const plugin = requirePlugin(pluginId);
  const permissions = permissionsOf(plugin);
  await store.undismiss(userId, pluginId);
  const existing = await store.getInstall(userId, pluginId);
  if (!existing) {
    await store.insertInstall({ userId, pluginId, enabled: true, version: plugin.version, config, grantedPermissions: permissions, at });
  } else {
    const updated = await store.updateInstall(userId, pluginId, plugin.version, config, permissions, at);
    if (!updated) {throw new HttpError(500, "INTERNAL", "internal error");}
  }
  await store.recordInstallEvent({
    userId, pluginId, action: "install",
    fromVersion: existing?.version ?? null, toVersion: plugin.version,
    fromPermissions: existing?.grantedPermissions ?? null, toPermissions: permissions,
    at,
  });
  const row = await store.getInstall(userId, pluginId);
  if (!row) {throw new HttpError(500, "INTERNAL", "internal error");}
  return view(plugin, row);
}

export async function uninstallPlugin(store: SessionStore, userId: string, pluginId: string, at: string): Promise<PluginView> {
  const plugin = requirePlugin(pluginId);
  const existing = await store.getInstall(userId, pluginId);
  // Dismiss before delete so a concurrent ensureDefaults cannot put a default row back.
  if (plugin.defaultInstalled) {await store.dismiss(userId, pluginId, at);}
  await store.removeInstall(userId, pluginId);
  await store.recordInstallEvent({
    userId, pluginId, action: "uninstall",
    fromVersion: existing?.version ?? null, toVersion: null,
    fromPermissions: existing?.grantedPermissions ?? null, toPermissions: null,
    at,
  });
  return view(plugin, null);
}

async function setFlag(store: SessionStore, userId: string, pluginId: string, enabled: boolean, at: string): Promise<PluginView> {
  const plugin = requirePlugin(pluginId);
  await ensureDefaults(store, userId, at);
  const before = await store.getInstall(userId, pluginId);
  const ok = await store.setEnabled(userId, pluginId, enabled, at, enabled ? permissionsOf(plugin) : undefined);
  if (!ok) {throw new HttpError(409, "NOT_INSTALLED", "plugin is not installed");}
  const row = await store.getInstall(userId, pluginId);
  if (!row) {throw new HttpError(409, "NOT_INSTALLED", "plugin is not installed");}
  await store.recordInstallEvent({
    userId, pluginId, action: enabled ? "enable" : "disable",
    fromVersion: before?.version ?? null, toVersion: row.version,
    fromPermissions: before?.grantedPermissions ?? null, toPermissions: row.grantedPermissions,
    at,
  });
  return view(plugin, row);
}

export function enablePlugin(store: SessionStore, userId: string, pluginId: string, at: string): Promise<PluginView> {
  return setFlag(store, userId, pluginId, true, at);
}

export function disablePlugin(store: SessionStore, userId: string, pluginId: string, at: string): Promise<PluginView> {
  return setFlag(store, userId, pluginId, false, at);
}
