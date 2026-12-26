import type { KeyCompany } from "./models.ts";
import type { ResolvedPlugin } from "./plugins.ts";
import type { Sandbox } from "./sandbox.ts";
import { RunError } from "./agent-error.ts";
import { WORKSPACE, PATH, lastLines } from "./agent-output.ts";

/**
 * models.ts ids to the ids OpenRouter serves them under, with their context window (OpenRouter
 * /api/v1/models, 2026-12-16). OpenCode gives a model it does not know a 0 output limit and text-only
 * input, so each one is declared with its limits, tool calling, and image input (all six take images).
 */
/** What the agent gets as OPENROUTER_API_KEY when the key proxy adds the real one. */
export const PROXIED_KEY = "push-proxied";

/** Holds the token of a run on the user's own key. */
export const TOKEN_ENV = "PUSH_RUN_TOKEN";

export const OPENROUTER_MODEL: ReadonlyMap<string, string> = new Map([
  ["deepseek/deepseek-v4.1-flash-1017", "deepseek/deepseek-v4.1-flash-1017"],
  ["anthropic/claude-haiku-5-5", "anthropic/claude-haiku-5.5"],
  ["anthropic/claude-sonnet-5-5", "anthropic/claude-sonnet-5.5"],
  ["openai/gpt-6-luna", "openai/gpt-6-luna"],
  ["anthropic/claude-opus-5-5", "anthropic/claude-opus-5.5"],
  ["openai/gpt-6.1-terra", "openai/gpt-6.1-terra"],
]);

const CONTEXT: ReadonlyMap<string, number> = new Map([
  ["deepseek/deepseek-v4.1-flash-1017", 1_048_576],
  ["anthropic/claude-haiku-5.5", 1_000_000],
  ["anthropic/claude-sonnet-5.5", 1_000_000],
  ["openai/gpt-6-luna", 1_050_000],
  ["anthropic/claude-opus-5.5", 1_000_000],
  ["openai/gpt-6.1-terra", 1_050_000],
]);

/** The most a single model reply may write. */
const OUTPUT_TOKENS = 32_000;

/** The plugin of the image that keeps a masked number from being written over a real one (container/guard.ts). */
const PLUGINS = ["file:///usr/local/share/push/guard-plugin.ts"];

/** OpenCode's config: one OpenRouter provider holding the Code models. The key comes from the env, not this text. */
export function opencodeConfig(model: string): string {
  return JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    autoupdate: false,
    share: "disabled",
    plugin: PLUGINS,
    model: `push/${model}`,
    provider: {
      push: {
        npm: "@openrouter/ai-sdk-provider",
        name: "Push",
        options: { apiKey: "{env:OPENROUTER_API_KEY}" },
        models: Object.fromEntries([...OPENROUTER_MODEL.values()].map((id) => [id, {
          name: id,
          tool_call: true,
          attachment: true,
          modalities: { input: ["text", "image"], output: ["text"] },
          limit: { context: CONTEXT.get(id) ?? 200_000, output: OUTPUT_TOKENS },
        }])),
      },
    },
    permission: { edit: "allow", bash: "allow", webfetch: "allow", external_directory: "deny" },
  });
}

/** OpenCode's own package for each company. Both are part of the program. */
const COMPANY_PACKAGE: Readonly<Record<KeyCompany, string>> = { ANTHROPIC: "@ai-sdk/anthropic", OPENAI: "@ai-sdk/openai" };

/** What a company calls a models.ts model. */
export const companyModel = (model: string): string => model.slice(model.indexOf("/") + 1);

/**
 * OpenCode's config for a run on the user's own key: the company itself and the run's model, nothing else. The small model
 * (titles) is the same one, so that no call of the run goes anywhere else.
 */
export function ownKeyConfig(company: KeyCompany, model: string): string {
  const id = companyModel(model);
  return JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    autoupdate: false,
    share: "disabled",
    plugin: PLUGINS,
    model: `push/${id}`,
    small_model: `push/${id}`,
    enabled_providers: ["push"],
    provider: {
      push: {
        npm: COMPANY_PACKAGE[company],
        name: "Push",
        options: { apiKey: `{env:${TOKEN_ENV}}` },
        models: {
          [id]: {
            name: id,
            tool_call: true,
            reasoning: true,
            attachment: true,
            modalities: { input: ["text", "image"], output: ["text"] },
            limit: { context: CONTEXT.get(OPENROUTER_MODEL.get(model) ?? "") ?? 200_000, output: OUTPUT_TOKENS },
          },
        },
      },
    },
    permission: { edit: "allow", bash: "allow", webfetch: "allow", external_directory: "deny" },
  });
}

/** OpenCode's global config folder in the container. It reads skills, agents and commands from here. */
export const AGENT_CONFIG = "/home/agent/.config/opencode";

/**
 * OpenCode installs its plugin package into the config folder in the background of every run. On half a CPU that work holds the whole
 * process for minutes, and the run stands still. Nothing in this container uses the package. OpenCode 1.19.6 skips the install when
 * node_modules exists and the lock file's root names the package.
 */
const NO_INSTALL = JSON.stringify({ packages: { "": { dependencies: { "@opencode-ai/plugin": "1.19.6" } } } });

/**
 * Enabled plugin bundles as files under the agent's config folder, one subfolder per plugin, so
 * OpenCode finds `skills/**\/SKILL.md` and `agents/**\/*.md` the way it finds its own. Push App ships
 * tools, not files: they are bot actions that need approval cards, and the coding agent does not get them.
 */
export function pluginFiles(plugins: Array<ResolvedPlugin>): Array<{ path: string; body: string }> {
  const files: Array<{ path: string; body: string }> = [];
  for (const plugin of plugins) {
    for (const part of plugin.bundle?.parts ?? []) {
      const segments = part.path.split("/").filter(Boolean);
      if (segments.length < 2 || segments.some((segment) => segment === "." || segment === "..")) {continue;}
      files.push({ path: [segments[0], plugin.id, ...segments.slice(1)].join("/"), body: part.body });
    }
  }
  return files;
}

/** Replaces the config folder with the given files. Reads them as JSON from stdin. */
export const INSTALL_PLUGINS = `const fs = require("fs"), path = require("path");
const root = ${JSON.stringify(AGENT_CONFIG)};
let text = "";
process.stdin.setEncoding("utf8").on("data", (chunk) => { text += chunk; }).on("end", () => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(path.join(root, "node_modules"));
  fs.writeFileSync(path.join(root, "package-lock.json"), ${JSON.stringify(NO_INSTALL)});
  for (const file of JSON.parse(text)) {
    const target = path.resolve(root, file.path);
    if (!target.startsWith(root + "/")) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.body);
  }
});`;

export async function installPlugins(sandbox: Sandbox, plugins: Array<ResolvedPlugin>, signal: AbortSignal, scrub: (text: string) => string): Promise<void> {
  const proc = await sandbox.exec(["node", "-e", INSTALL_PLUGINS], {
    cwd: WORKSPACE, env: { PATH, HOME: "/home/agent" }, signal, stdin: JSON.stringify(pluginFiles(plugins)),
  });
  const lines: Array<string> = [];
  for await (const line of proc.lines) {lines.push(scrub(line));}
  if (await proc.exitCode !== 0) {throw new RunError("PLUGIN_INSTALL_FAILED", lastLines(lines));}
}
