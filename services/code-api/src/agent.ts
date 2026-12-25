/**
 * The Code runner. Each run:
 * 1. core reserves credits, and mints a GitHub installation token when the session has a repository
 *    (core-runs.ts). A refused reservation ends the run before any container work;
 * 2. in parallel: core issues an OpenRouter key capped at the reservation, and the session's container
 *    starts, clones the repository onto the session branch push/code-<id> and is set up. The agent
 *    launches only when both are done; either failing stops the other and the run settles;
 * 3. OpenCode (`opencode run --format json`) works on the prompt with the session's model, editing
 *    files and running commands inside the container; its JSON events stream out as token, tool and
 *    status events;
 * 4. the runner commits, but pushes nothing: the new commits go to R2 as a git bundle with their diff, and
 *    wait for the user to approve them (publish.ts). Approve pushes the branch and opens the pull request;
 * 5. core settles the tokens at the model's price and revokes the key, whatever the run's end.
 *
 * A run on the user's own API key (own-key.ts) gets no OpenRouter key in step 2: OpenCode calls the company with a random
 * token of the run, and the proxy outside the container puts the key in. There is no way from such a run to OpenRouter.
 *
 * The GitHub token only reaches the git commands that need it (as an env value of that one command).
 * The model key only reaches the key proxy, never the container. Both are scrubbed from every event before it is stored.
 *
 * With a repository the agent also gets `push-action`, a command that proposes a merge, issue or comment
 * by writing it to a file. After the agent ends, each proposal becomes a pending action (actions.ts) that
 * the user approves or discards. The agent holds no GitHub token and calls nothing itself.
 */

import { changesFiles, Checkpointer, DEFAULT_CHECKPOINT_TIMING } from "./checkpoint.ts";
import type { CheckpointTiming } from "./checkpoint.ts";
import { MAX_PROPOSALS } from "./actions.ts";
import type { ActionDraft } from "./actions.ts";
import { workspaceName } from "./attachments.ts";
import { isEnglish, runLost } from "./run-lost.ts";
import { HttpError, base64Of, isJsonObject } from "./http.ts";
import type { Json, JsonObject } from "./http.ts";
import type { CoreRuns, RunUsage } from "./core-runs.ts";
import { NO_FUNDS_MARK } from "./egress.ts";
import { keyCompanyOf } from "./models.ts";
import type { KeyCompany } from "./models.ts";
import type { ResolvedPlugin } from "./plugins.ts";
import { pluginSnapshot } from "./runner.ts";
import { DiffTally, MAX_BUNDLE, totalsOf } from "./publish.ts";
import type { AgentRunner, CheckpointStore, PublishJob, PublishResult, RunInput, RunOutcome, RunnerEvent } from "./runner.ts";
import { CA_ENV, CA_SOURCE, SandboxError } from "./sandbox.ts";
import type { ReadyTiming, Sandbox, SandboxProcess, StartWhy } from "./sandbox.ts";
import type { AttachmentFile } from "./types.ts";

/**
 * models.ts ids to the ids OpenRouter serves them under, with their context window (OpenRouter
 * /api/v1/models, 2026-12-16). OpenCode gives a model it does not know a 0 output limit and text-only
 * input, so each one is declared with its limits, tool calling, and image input (all six take images).
 */
/** What the agent gets as OPENROUTER_API_KEY when the key proxy adds the real one. */
export const PROXIED_KEY = "push-proxied";
/** Holds the token of a run on the user's own key. */
export const TOKEN_ENV = "PUSH_RUN_TOKEN";
/** A host name the status event may carry, and how many a run reports. */
const HOST_NAME = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;
const MAX_BLOCKED_HOSTS = 20;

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

export interface RunLimits {
  /** Whole run, clone to pull request. */
  wallMs: number;
  /** The agent printed nothing for this long: it is stuck. */
  silentMs: number;
  /** The pause before a failed settle is tried again, times the try's number. */
  retryMs?: number;
}

export const DEFAULT_LIMITS: RunLimits = { wallMs: 30 * 60_000, silentMs: 10 * 60_000 };

/** A settle that fails is tried this many times more, so an ended run is not taken for a lost one. */
const SETTLE_RETRIES = 3;
/** The person's own program filled the memory or the disk: such a run is not lost through our fault. */
const OUT_OF_ROOM = /out of memory|cannot allocate memory|no space left|ENOSPC|ENOMEM|heap limit/i;
/** The exit code of a process that was killed, as by the kernel when memory runs out. */
const KILLED = 137;

const WORKSPACE = "/workspace";
const MAX_TEXT = 4000;
const MAX_FILE_PATCH = 32_000;
const MAX_FILES = 40;
const PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

export class RunError extends Error {
  readonly code: string;
  readonly details: JsonObject | null;
  constructor(code: string, message: string, details: JsonObject | null = null) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

/** Removes the run's secrets, and anything shaped like a key or token, from text that leaves the sandbox. */
export function redactor(secrets: Array<string>): (text: string) => string {
  const exact = secrets.filter((secret) => secret.length >= 8);
  return (text) => {
    let out = text;
    for (const secret of exact) {out = out.split(secret).join("[redacted]");}
    return out
      .replaceAll(/\bsk-(?:ant|proj|svcacct)-[\w-]{20,}/g, "[redacted]")
      .replaceAll(/sk-or-v1-[A-Za-z0-9]+/g, "[redacted]")
      .replaceAll(/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "[redacted]")
      .replaceAll(/x-access-token:[^@\s]+@/g, "x-access-token:[redacted]@");
  };
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

const emptyUsage = (): RunUsage => ({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 });

function count(value: Json | undefined): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function objectOf(value: unknown): JsonObject {
  return isJsonObject(value) ? value : {};
}

/** The tool input fields worth showing. File contents and long arguments stay in the sandbox. */
const TOOL_FIELDS = ["filePath", "path", "pattern", "command", "url", "description"];

export interface AgentLine {
  events: Array<RunnerEvent>;
  usage?: RunUsage;
  error?: string;
  text?: string;
  agentSession?: string;
}

/** One line of `opencode run --format json` as runner events. Lines that are not events give nothing. */
export function parseAgentLine(line: string, scrub: (text: string) => string): AgentLine {
  let raw: unknown;
  try { raw = JSON.parse(line); } catch { return { events: [] }; }
  const event = objectOf(raw);
  const type = event.type;
  const part = objectOf(event.part);
  const agentSession = typeof event.sessionID === "string" ? event.sessionID : undefined;
  if (type === "text") {
    const text = typeof part.text === "string" ? scrub(part.text) : "";
    if (!text.trim()) {return { events: [], agentSession };}
    return { events: [{ kind: "token", payload: { text } }], text, agentSession };
  }
  if (type === "tool_use") {
    const state = objectOf(part.state);
    const input = objectOf(state.input);
    const shown: JsonObject = {};
    for (const key of TOOL_FIELDS) {
      if (typeof input[key] === "string") {shown[key] = clip(scrub(input[key]), 500);}
    }
    const payload: JsonObject = {
      name: typeof part.tool === "string" ? part.tool : "tool",
      status: state.status === "error" ? "error" : "completed",
      input: shown,
    };
    if (typeof state.title === "string" && state.title) {payload.title = clip(scrub(state.title), 200);}
    if (state.status === "error" && typeof state.error === "string") {payload.error = clip(scrub(state.error), 500);}
    return { events: [{ kind: "tool", payload }], agentSession };
  }
  if (type === "step_finish") {
    const tokens = objectOf(part.tokens);
    const cache = objectOf(tokens.cache);
    return {
      events: [],
      usage: {
        input: count(tokens.input), output: count(tokens.output), reasoning: count(tokens.reasoning),
        cacheRead: count(cache.read), cacheWrite: count(cache.write),
      },
      agentSession,
    };
  }
  if (type === "error") {
    const error = objectOf(event.error);
    const data = objectOf(error.data);
    const message = typeof data.message === "string" ? data.message : typeof error.name === "string" ? error.name : "agent error";
    return { events: [], error: clip(scrub(message), 500), agentSession };
  }
  return { events: [], agentSession };
}

export function addUsage(into: RunUsage, add: RunUsage): void {
  into.input += add.input;
  into.output += add.output;
  into.reasoning += add.reasoning;
  into.cacheRead += add.cacheRead;
  into.cacheWrite += add.cacheWrite;
}

/** OpenCode's config: one OpenRouter provider holding the Code models. The key comes from the env, not this text. */
export function opencodeConfig(model: string): string {
  return JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    autoupdate: false,
    share: "disabled",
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
const companyModel = (model: string): string => model.slice(model.indexOf("/") + 1);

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

/** `git diff` output as one diff event per file. */
export function diffEvents(patch: string, scrub: (text: string) => string): Array<RunnerEvent> {
  const files = patch.split(/^(?=diff --git )/m).filter((chunk) => chunk.startsWith("diff --git "));
  const events: Array<RunnerEvent> = [];
  for (const chunk of files.slice(0, MAX_FILES)) {
    const header = /^diff --git a\/(.+?) b\/(.+)$/m.exec(chunk);
    const path = header ? header[2] : "";
    if (!path) {continue;}
    const truncated = chunk.length > MAX_FILE_PATCH;
    const payload: JsonObject = { path, patch: scrub(truncated ? chunk.slice(0, MAX_FILE_PATCH) : chunk) };
    if (truncated) {payload.truncated = true;}
    events.push({ kind: "diff", payload });
  }
  if (files.length > MAX_FILES) {events.push({ kind: "status", payload: { phase: "diff", moreFiles: files.length - MAX_FILES } });}
  return events;
}

/** OpenCode's global config folder in the container. It reads skills, agents and commands from here. */
const AGENT_CONFIG = "/home/agent/.config/opencode";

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

/** Where `push-action` lives and where it writes proposals. Outside the repository, so nothing commits them. */
const ACTION_BIN = `${WORKSPACE}/.push/bin`;
export const ACTIONS_FILE = `${WORKSPACE}/.push/actions.jsonl`;

/** The agent's tool: checks its arguments and appends one proposal to ACTIONS_FILE. Talks to no network. */
export const PUSH_ACTION = `#!/usr/bin/env node
const fs = require("fs");
const USAGE = \`usage:
  push-action merge [--title <squash commit title>] [--body <commit message>]
  push-action issue --title <title> [--body <text> | --body-file <path>]
  push-action comment (--body <text> | --body-file <path>) [--pr <number> | --issue <number>]
Proposes a GitHub action on this session's repository: merge squash-merges the session's own pull request;
comment defaults to that pull request. Nothing happens on GitHub until the user approves it after this run.\`;
const fail = (message) => { console.error(message + "\\n" + USAGE); process.exit(2); };
const [type, ...rest] = process.argv.slice(2);
if (type === "--help" || type === "-h") { console.log(USAGE); process.exit(0); }
if (!["merge", "issue", "comment"].includes(type)) fail("unknown action: " + (type ?? ""));
const opts = {};
for (let i = 0; i < rest.length; i += 2) {
  const key = String(rest[i]).replace(/^--/, "");
  if (!["title", "body", "body-file", "pr", "issue"].includes(key) || rest[i + 1] === undefined) fail("bad option: " + rest[i]);
  opts[key] = rest[i + 1];
}
if (opts["body-file"] !== undefined) opts.body = fs.readFileSync(opts["body-file"], "utf8");
if (opts.pr !== undefined && opts.issue !== undefined) fail("give --pr or --issue, not both");
const number = opts.pr ?? opts.issue;
if (number !== undefined && !/^[1-9][0-9]*$/.test(number)) fail("--pr and --issue take a number");
if (type === "issue" && !(opts.title || "").trim()) fail("issue needs --title");
if (type === "comment" && !(opts.body || "").trim()) fail("comment needs --body or --body-file");
const target = number === undefined ? null : { kind: opts.pr !== undefined ? "pull_request" : "issue", number: Number(number) };
const line = JSON.stringify({ type, title: opts.title ?? null, body: opts.body ?? null, target });
fs.appendFileSync(${JSON.stringify(ACTIONS_FILE)}, line + "\\n");
console.log("Proposed " + type + ". The user approves or discards it after this run; nothing has happened on GitHub yet.");
`;

/** Read by OpenCode from its global config folder, so every run with a repository knows the tool. */
export const ACTION_RULES = `# GitHub actions

You have no GitHub token and cannot push, merge, open issues or comment on GitHub yourself. The commits you
make are offered to the user for approval after the run. To suggest a merge of this session's pull request,
a new issue, or a comment, run \`push-action\` (\`push-action --help\` shows how). Each one waits for the
user's approval; propose one only when the user asked for it or it clearly helps.
`;

/** Read by OpenCode from its global config folder on every run: how replies to the user look. */
export const REPLY_RULES = `# Replies to the user

Reply in the user's language. In Korean, use 해요체.
한 문단은 두 문장까지 쓰고, 문단 사이에는 빈 줄을 하나 둬요. 앱이 빈 줄마다 말풍선을 나눠요. 목록은 한 줄에 하나씩 써요. 사용자에게 묻는 말은 줄을 바꿔 따로 써요.
질문과 본문은 보통 글씨로 써요. 제목(#)과 굵은 글씨(**)는 쓰지 않아요. 제목 모양은 카드 제목만 써요.
`;

/** Installs push-action and the rules (JSON from stdin), and empties the proposals of an earlier run. */
const PLACE_ACTION_TOOL = `const fs = require("fs"), path = require("path");
let text = "";
process.stdin.setEncoding("utf8").on("data", (chunk) => { text += chunk; }).on("end", () => {
  const input = JSON.parse(text);
  fs.mkdirSync(${JSON.stringify(ACTION_BIN)}, { recursive: true });
  fs.writeFileSync(path.join(${JSON.stringify(ACTION_BIN)}, "push-action"), input.tool, { mode: 0o755 });
  fs.mkdirSync(${JSON.stringify(AGENT_CONFIG)}, { recursive: true });
  fs.writeFileSync(path.join(${JSON.stringify(AGENT_CONFIG)}, "AGENTS.md"), input.rules);
  fs.rmSync(${JSON.stringify(ACTIONS_FILE)}, { force: true });
});`;

/** One line of ACTIONS_FILE as a draft, or null when it is not one push-action writes. */
export function actionDraftOf(line: string): ActionDraft | null {
  let raw: unknown;
  try { raw = JSON.parse(line); } catch { return null; }
  if (!isJsonObject(raw)) {return null;}
  const type = raw.type;
  if (type !== "merge" && type !== "issue" && type !== "comment") {return null;}
  const target = isJsonObject(raw.target) ? raw.target : null;
  const number = target && typeof target.number === "number" && Number.isSafeInteger(target.number) && target.number > 0 ? target.number : 0;
  const kind = target?.kind === "pull_request" || target?.kind === "issue" ? target.kind : null;
  if (target && (!number || !kind)) {return null;}
  return {
    type,
    title: typeof raw.title === "string" ? raw.title : null,
    body: typeof raw.body === "string" ? raw.body : null,
    target: kind ? { kind, number } : null,
  };
}

export const ATTACHMENT_DIR = ".push-attachments";

/**
 * Replaces <cwd>/.push-attachments with this message's files (JSON from stdin: name and base64 body)
 * and keeps the folder out of git through .git/info/exclude.
 */
export const PLACE_ATTACHMENTS = `const fs = require("fs"), path = require("path");
const root = path.join(process.cwd(), ${JSON.stringify(ATTACHMENT_DIR)});
let text = "";
process.stdin.setEncoding("utf8").on("data", (chunk) => { text += chunk; }).on("end", () => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  for (const file of JSON.parse(text)) {
    const target = path.resolve(root, file.name);
    if (path.dirname(target) !== root) continue;
    fs.writeFileSync(target, Buffer.from(file.body, "base64"));
  }
  const exclude = path.join(process.cwd(), ".git", "info", "exclude");
  const line = "/" + ${JSON.stringify(ATTACHMENT_DIR)} + "/";
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf8") : "";
  if (!current.split("\\n").includes(line)) fs.appendFileSync(exclude, (current && !current.endsWith("\\n") ? "\\n" : "") + line + "\\n");
});`;

/** The prompt the agent gets: the user's text, then where each attached file is. */
export function promptWithAttachments(prompt: string, files: Array<{ name: string; mediaType: string; kind: string; path: string }>): string {
  if (!files.length) {return prompt;}
  const lines = files.map((file) => {
    const how = file.kind === "text" ? "text file" : `${file.kind}; open it with the read tool to see it`;
    return `- ${file.path} (${file.name}, ${file.mediaType}, ${how})`;
  });
  return `${prompt}\n\nThe user attached these files. They are in the working directory, not tracked by git; do not commit them:\n${lines.join("\n")}`;
}

export function branchOf(sessionId: string): string {
  return `push/code-${sessionId.replaceAll("-", "").slice(0, 8).toLowerCase()}`;
}

function titleOf(prompt: string): string {
  const line = prompt.split("\n").map((part) => part.trim()).find(Boolean) ?? "Code changes";
  return clip(line, 72);
}

/** The line stored when the agent ended without text: what it left for the user to review. */
function blankReply(prompt: string, files: number, actions: number): string {
  const english = isEnglish(prompt);
  if (files === 0 && actions > 0) {
    return english ? "I've added an action for you to review." : "확인할 작업을 올려 두었어요.";
  }
  if (files === 0) {return english ? "Please review the changes." : "변경 내용을 확인해 주세요.";}
  return english ? `Please review the ${files} changed files.` : `변경한 파일 ${files}개를 확인해 주세요.`;
}

/** git reads the token from this env value through the credential helper, so no URL or file holds it. */
function gitAuthEnv(token: string) {
  return {
    PUSH_GIT_TOKEN: token,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "credential.helper",
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "credential.helper",
    GIT_CONFIG_VALUE_1: "!f() { test \"$1\" = get && echo username=x-access-token && echo \"password=$PUSH_GIT_TOKEN\"; }; f",
  };
}

/** Where the session's unapproved commits are unpacked (a git bundle), if it has any. */
const BUNDLE_FILE = `${WORKSPACE}/.push/pending.bundle`;

/**
 * Puts the session branch where the user left it: the pushed branch (or the base branch), then the
 * unapproved commits from the bundle on top. Commits and edits a discarded publish left are dropped.
 */
const PREPARE_REPO = `set -euo pipefail
cd ${WORKSPACE}
# A fresh clone is already current: only a kept checkout fetches.
if [ -d repo/.git ]; then
  cd repo
  git fetch --quiet --no-tags origin
else
  git clone --quiet --no-tags "https://github.com/$PUSH_REPO.git" repo
  cd repo
fi
base="$(git symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##')"
git reset --quiet --hard 2>/dev/null || true
git clean -fdq
if git rev-parse --verify --quiet "refs/remotes/origin/$PUSH_BRANCH" >/dev/null; then
  git checkout --quiet -B "$PUSH_BRANCH" "origin/$PUSH_BRANCH"
elif [ -n "$base" ]; then
  git checkout --quiet -B "$PUSH_BRANCH" "origin/$base"
else
  git checkout --quiet -B "$PUSH_BRANCH"
fi
if [ -s "${BUNDLE_FILE}" ]; then
  git fetch --quiet "${BUNDLE_FILE}" HEAD
  git reset --quiet --hard FETCH_HEAD
fi
echo "base=$base"
echo "head=$(git rev-parse --verify --quiet HEAD || true)"`;

/** Writes the bundle (base64 on stdin) to the file, or removes it when stdin is empty. */
const placeBundleScript = (file: string): string => `const fs = require("fs"), path = require("path");
const file = ${JSON.stringify(file)};
let text = "";
process.stdin.setEncoding("utf8").on("data", (chunk) => { text += chunk; }).on("end", () => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (text) fs.writeFileSync(file, Buffer.from(text, "base64"));
  else fs.rmSync(file, { force: true });
});`;

/** Packs the commits the remote does not have into BUNDLE_FILE.out and prints their head and size. */
const PACK = `set -euo pipefail
out="${BUNDLE_FILE}.out"
rm -f "$out"
git bundle create --quiet "$out" HEAD --not --remotes=origin
echo "sha=$(git rev-parse HEAD)"
echo "size=$(wc -c < "$out" | tr -d ' ')"`;

/** Where a checkpoint bundle is written (and, on restore, placed). */
export const CHECKPOINT_FILE = `${WORKSPACE}/.push/checkpoint.bundle`;

/**
 * Bundles the working tree as one commit on top of HEAD without touching the agent's branch, index or files:
 * a temporary index, `git add -A` (so .gitignore'd files stay out), and a ref of its own. Prints the tree; with
 * the tree unchanged since PUSH_LAST_TREE it stops there, else it prints the parent, commit and bundle size too.
 */
export const CHECKPOINT = `set -euo pipefail
idx=.git/push-checkpoint.index
if [ -f .git/index ]; then cp .git/index "$idx"; else rm -f "$idx"; fi
export GIT_INDEX_FILE="$idx"
git add -A
tree="$(git write-tree)"
echo "tree=$tree"
if [ "$tree" = "\${PUSH_LAST_TREE:-}" ]; then echo "same=1"; exit 0; fi
parent="$(git rev-parse --verify --quiet HEAD || true)"
if [ -n "$parent" ]; then commit="$(git commit-tree "$tree" -p "$parent" -m checkpoint)"; else commit="$(git commit-tree "$tree" -m checkpoint)"; fi
git update-ref refs/push/checkpoint "$commit"
out="${CHECKPOINT_FILE}"
rm -f "$out"
git bundle create --quiet "$out" refs/push/checkpoint --not --remotes=origin
echo "parent=$parent"
echo "commit=$commit"
echo "size=$(wc -c < "$out" | tr -d ' ')"`;

/**
 * Puts a placed checkpoint back as uncommitted changes on top of PUSH_PARENT, the commit it was taken on. That is
 * the checkout's HEAD (PUSH_HEAD), or a commit the agent made after it (the bundle carries those commits).
 * Any other checkpoint is refused. A failure leaves the clean checkout.
 */
export const RESTORE = `set -euo pipefail
trap 'git reset --quiet --hard "$PUSH_HEAD" || true' ERR
git fetch --quiet "${CHECKPOINT_FILE}" refs/push/checkpoint
if [ "$PUSH_PARENT" != "$PUSH_HEAD" ] && ! git merge-base --is-ancestor "$PUSH_HEAD" "$PUSH_PARENT"; then echo "refused=1"; exit 0; fi
git reset --quiet --hard FETCH_HEAD
git reset --quiet --mixed "$PUSH_PARENT"
echo "restored=1"`;

/** The empty tree: the diff base of a repository without a default branch. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const PREPARE_SCRATCH = `set -euo pipefail
mkdir -p ${WORKSPACE}/scratch
cd ${WORKSPACE}/scratch
if [ ! -d .git ]; then git init --quiet; fi
echo "base="`;

/** Commits the run's edits. "ahead" counts the commits the remote does not have, this run's and earlier unapproved ones. */
const COMMIT = `set -euo pipefail
git add -A
if ! git diff --cached --quiet; then git commit --quiet -m "$PUSH_MESSAGE"; fi
echo "ahead=$(git rev-list --count HEAD --not --remotes=origin 2>/dev/null || echo 0)"`;

const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: "Push Code",
  GIT_AUTHOR_EMAIL: "code@push.app",
  GIT_COMMITTER_NAME: "Push Code",
  GIT_COMMITTER_EMAIL: "code@push.app",
};

/** The model as OpenCode names it, and what tells it where to call. */
interface Launch {
  model: string;
  env: Record<string, string>;
}

interface Collected {
  lines: Array<string>;
  exitCode: number;
}

export interface ContainerRunnerDeps {
  sandbox: Sandbox;
  core: (userId: string) => CoreRuns;
  limits?: RunLimits;
  nowMs?: () => number;
  /** How often checkpoints are taken. Tests shorten it. */
  checkpoint?: CheckpointTiming;
}

/** Cold-start phases measured in a run, in ms. Null when the run did not reach the phase, or (start, ready) the container was warm. */
type PhaseMs = {
  /** core's credit reservation (and repository token). */
  grant: number | null;
  /** core's own steps inside grant (lookup, stale, reserve, github; github overlaps reserve). */
  grantSteps: JsonObject | null;
  /** core issuing the run's OpenRouter key, alongside warmCheck through setup. */
  key: number | null;
  /** The probe that tells a warm container from a new one, before start. */
  warmCheck: number | null;
  start: number | null;
  ready: number | null;
  clone: number | null;
  /** After the checkout: plugins, push-action, attachments and the plugins status event. The agent launches after this and key. */
  setup: number | null;
  firstOutput: number | null;
  /** The agent process, launch to exit. */
  agent: number | null;
  /** After the agent until the run's last event: diff, commit, bundle, publish draft and proposed actions. */
  commit: number | null;
};

export class ContainerRunner implements AgentRunner {
  private readonly sandbox: Sandbox;
  private readonly core: (userId: string) => CoreRuns;
  private readonly limits: RunLimits;
  /** The current run's program ran out of memory or disk. */
  private outOfRoom = false;
  private readonly nowMs: () => number;
  private readonly checkpointTiming: CheckpointTiming;
  /** OpenCode's own session in this container, so a follow-up message keeps the conversation. */
  private agentSession: string | null = null;
  /** The running run's event sink and the hosts it already reported as blocked. Null between runs. */
  private blocks: { emit: (event: RunnerEvent) => Promise<void>; hosts: Set<string> } | null = null;

  /** The running run on the user's own key. Null between runs and for a run on credits. */
  private own: { runId: string; company: KeyCompany; stop: AbortController } | null = null;

  /** What the key proxy saw of the running run's model calls. Never read from the container. */
  private calls: { runId: string; answered: boolean; refused: boolean } | null = null;

  constructor(deps: ContainerRunnerDeps) {
    this.sandbox = deps.sandbox;
    this.core = deps.core;
    this.limits = deps.limits ?? DEFAULT_LIMITS;
    this.nowMs = deps.nowMs ?? Date.now;
    this.checkpointTiming = deps.checkpoint ?? DEFAULT_CHECKPOINT_TIMING;
  }

  /** One status event per distinct blocked host per run (at most MAX_BLOCKED_HOSTS: the container picks the names). Dropped between runs. */
  async networkBlocked(host: string): Promise<void> {
    const blocks = this.blocks;
    if (!blocks || !HOST_NAME.test(host) || blocks.hosts.has(host) || blocks.hosts.size >= MAX_BLOCKED_HOSTS) {return;}
    blocks.hosts.add(host);
    await blocks.emit({ kind: "status", payload: { phase: "network_blocked", host, message: `${host}에 접속하지 못했어요. 허용된 주소가 아니에요.` } });
  }

  modelAnswer(runId: string, answered: boolean): void {
    const calls = this.calls;
    if (calls?.runId !== runId) {return;}
    if (answered) {calls.answered = true;} else {calls.refused = true;}
  }

  /** The key was deleted, refused, out of money or limits: the run ends with that code, never as cancelled, and never goes on with credits. */
  endOwnRun(code: string, why: { runId?: string; retryAfterSec?: number | null } = {}): void {
    const own = this.own;
    if (!own || own.stop.signal.aborted || (why.runId !== undefined && why.runId !== own.runId)) {return;}
    const details: JsonObject = { company: own.company };
    if (code === "CODE_KEY_RATE_LIMITED") {details.retryAfterSec = why.retryAfterSec ?? null;}
    own.stop.abort(new RunError(code, "the run on the user's own API key ended", details));
  }

  /** The CA settings every network tool needs when the container reaches the internet only through the gate. */
  private net(): Record<string, string> {
    return this.sandbox.allowlist ? { ...CA_ENV } : {};
  }

  async run(input: RunInput, emit: (event: RunnerEvent) => Promise<void>, signal: AbortSignal): Promise<RunOutcome> {
    const model = input.model ?? "";
    const routed = OPENROUTER_MODEL.get(model);
    if (!routed) {
      await emit({ kind: "error", payload: { code: "MODEL_REQUIRED", message: "choose a model for this session" } });
      return "failed";
    }
    const company = input.ownKey ? keyCompanyOf(model) : null;
    if (input.ownKey && !company) {
      await emit({ kind: "error", payload: { code: "MODEL_NOT_ALLOWED", message: "this model runs on credits only" } });
      return "failed";
    }
    const core = this.core(input.userId);
    const runId = crypto.randomUUID();
    const keyStop = new AbortController();
    this.own = company ? { runId, company, stop: keyStop } : null;
    const calls = { runId, answered: false, refused: false };
    this.calls = calls;
    const usage = emptyUsage();
    const wall = AbortSignal.timeout(this.limits.wallMs);
    const stop = AbortSignal.any([signal, wall, keyStop.signal]);
    let scrub = redactor([]);
    let started = false;
    let proxied = false;
    let waive = false;
    const began = this.nowMs();
    this.blocks = { emit, hosts: new Set() };
    this.outOfRoom = false;
    // Set once the run saved changes to approve; core hears it at once, and again with the settle.
    let hasChanges = false;
    let settled = false;
    /** Ends the run at core. True when core made a lost run free. */
    const settle = async (lost: boolean): Promise<boolean> => {
      settled = true;
      for (let attempt = 0; ; attempt++) {
        try {
          return await core.settle(runId, usage, this.sandbox.instance, waive, codeOf(keyStop.signal.reason) === "CODE_KEY_REFUSED",
            !company && calls.refused && !calls.answered, lost ? { changes: hasChanges } : undefined);
        } catch (error) {
          // A run whose settle never arrives counts as lost: core then makes it free or charges its key's spend.
          if (attempt >= SETTLE_RETRIES) {
            console.error(`code run ${runId} settle failed: ${error instanceof HttpError ? error.code : "error"}`);
            return false;
          }
          await new Promise((resolve) => { setTimeout(resolve, (this.limits.retryMs ?? 1000) * (attempt + 1)); });
        }
      }
    };
    const ms: PhaseMs = {
      grant: null, grantSteps: null, key: null, warmCheck: null, start: null, ready: null, clone: null, setup: null, firstOutput: null, agent: null, commit: null,
    };
    /** Logs the run's timing as one line (code_run_timing) and returns it for the run's last event. Holds no secret or prompt. */
    const timing = (): JsonObject => {
      const record: JsonObject = { instance: this.sandbox.instance, coldStart: ms.start !== null, ms: { ...ms, total: this.nowMs() - began } };
      console.info(JSON.stringify({ event: "code_run_timing", sessionId: input.sessionId, runId, ...record }));
      return record;
    };
    try {
      await emit({ kind: "status", payload: { phase: "preparing", model } });
      const grant = await core.start({ runId, sessionId: input.sessionId, model, repoFullName: input.repoFullName, ownKey: company !== null, instance: this.sandbox.instance });
      ms.grant = this.nowMs() - began;
      ms.grantSteps = grant.timing ?? null;
      started = true;
      scrub = redactor([grant.githubToken ?? ""]);
      const branch = branchOf(input.sessionId);
      const repo = input.repoFullName;
      const cwd = repo ? `${WORKSPACE}/repo` : `${WORKSPACE}/scratch`;
      // The key and the container are made ready together. A failed key stops the container work at once
      // (core has released the reservation); a failed container waits for the key so settle revokes it.
      const keyAt = this.nowMs();
      // A run on the user's own key never asks for a key of ours.
      const keying = company ? Promise.resolve(randomToken()) : core.key(runId).finally(() => { ms.key = this.nowMs() - keyAt; });
      const halt = new AbortController();
      keying.catch(() => halt.abort());
      const [keyed, prepared] = await Promise.allSettled([
        keying,
        this.prepare(input, { githubToken: grant.githubToken, branch, cwd }, AbortSignal.any([stop, halt.signal]), scrub, emit, ms),
      ]);
      if (keyed.status === "rejected") {throw keyed.reason;}
      const secret = keyed.value;
      scrub = redactor([secret, grant.githubToken ?? ""]);
      if (prepared.status === "rejected") {throw prepared.reason;}
      const { base, files } = prepared.value;
      const running: JsonObject = { phase: "running", model };
      if (repo) {running.branch = branch;}
      if (grant.purchasedCredits) {running.purchasedCredits = true;}
      await emit({ kind: "status", payload: running });
      const prompt = promptWithAttachments(input.prompt, files);
      const texts: Array<string> = [];
      const agentAt = this.nowMs();
      const emitAgent = (event: RunnerEvent): Promise<void> => {
        ms.firstOutput ??= this.nowMs() - agentAt;
        return emit(event);
      };
      const proxy = this.sandbox.keyProxy;
      if (!proxy) {throw new SandboxError("KEY_PROXY_UNAVAILABLE", "the key proxy is off; refusing to put the real key in the container");}
      proxied = true;
      let launch: Launch;
      if (company) {
        launch = { model: companyModel(model), env: { [TOKEN_ENV]: secret, OPENCODE_CONFIG_CONTENT: ownKeyConfig(company, model) } };
        await proxy.setOwnRun({ runId, userId: input.userId, token: secret, company, model: launch.model });
      } else {
        launch = { model: routed, env: { OPENROUTER_API_KEY: PROXIED_KEY, OPENCODE_CONFIG_CONTENT: opencodeConfig(routed) } };
        await proxy.setKey(secret, runId);
      }
      const checkpointer = repo && input.checkpoint ? this.checkpointer(input.checkpoint, cwd, stop, () => scrub) : null;
      let agentError: string | null = null;
      let ended = false;
      try {
        agentError = await this.agent(prompt, launch, cwd, repo ? `${ACTION_BIN}:${PATH}` : PATH, stop, scrub, usage, texts, emitAgent, checkpointer);
        ended = agentError === null;
      } finally {
        // A run that ends badly (the agent failed, stalled, timed out, or was cancelled) gets one last checkpoint of what it changed.
        await checkpointer?.stop(ended ? undefined : AbortSignal.timeout(this.checkpointTiming.finalMs));
      }
      const agentDone = this.nowMs();
      ms.agent = agentDone - agentAt;
      if (agentError?.includes(NO_FUNDS_MARK)) {
        console.error("code run refused: the AI provider answered 402");
        // No word about credits: after an answer the run is charged.
        throw new RunError("AGENT_FAILED", isEnglish(input.prompt) ? "I can't answer right now. Please try again later." : "지금은 답을 만들 수 없어요. 잠시 뒤 다시 해 주세요.");
      }
      if (agentError) {throw new RunError("AGENT_FAILED", agentError);}
      const diff = await this.collect(["bash", "-c", "git add -A && git -c core.quotepath=off diff --cached --no-color --no-ext-diff"], { cwd, env: { PATH }, signal: stop }, scrub);
      const changes = diff.exitCode === 0 ? diffEvents(diff.lines.join("\n"), scrub) : [];
      for (const event of changes) {await emit(event);}
      let summary = clip(texts.join("\n\n").trim(), MAX_TEXT);
      const saved = async (): Promise<void> => {
        hasChanges = true;
        await core.changes(runId, true).catch(() => { console.error(`code run ${runId} could not report its changes`); });
      };
      const publishId = repo ? await this.stage(input, { runId, repo, branch, base, cwd, model, summary, stop, scrub, emit, saved }) : null;
      if (repo) {await input.checkpoint?.clear().catch(() => { console.error(`code run ${runId} checkpoint clear failed`); });}
      const proposed = repo ? await this.proposeActions(input, stop, scrub, emit) : 0;
      if (!summary) {
        const changedFiles = changes.filter((event) => event.kind === "diff").length;
        if (changedFiles === 0 && !publishId && proposed === 0) {
          console.error(`code run ${runId} ended without a reply (${texts.length} agent text blocks)`);
          waive = true;
          throw new RunError("EMPTY_REPLY", "the agent ended without a reply");
        }
        summary = blankReply(input.prompt, changedFiles, proposed);
        await emit({ kind: "token", payload: { text: summary } });
        console.info(`code run ${runId} blank reply replaced (${texts.length} agent text blocks)`);
      }
      const done: JsonObject = { summary, model, usage: { ...usage }, filesChanged: changes.filter((event) => event.kind === "diff").length };
      if (input.prUrl) {done.prUrl = input.prUrl;}
      if (publishId) {done.publishId = publishId;}
      if (grant.purchasedCredits) {done.purchasedCredits = true;}
      ms.commit = this.nowMs() - agentDone;
      done.timing = timing();
      await emit({ kind: "done", payload: done });
      return "completed";
    } catch (error) {
      if (signal.aborted) {
        if (started) {timing();}
        return "cancelled";
      }
      const failure = failureOf(keyStop.signal.aborted ? keyStop.signal.reason : error, wall.aborted && !keyStop.signal.aborted, scrub);
      console.error(`code run ${runId} failed: ${failure.code}`);
      // The container is gone, and neither the person's program nor a limit of the run took it down: our fault.
      const lost = started && !wall.aborted && !keyStop.signal.aborted && !(error instanceof HttpError) && !this.outOfRoom
        && !OUT_OF_ROOM.test(String(failure.message)) && await this.sandbox.alive?.() === false;
      let payload = failure;
      if (lost) {
        const free = await settle(true);
        payload = runLost(input.prompt, hasChanges ? "CHANGES" : free ? "FREE" : "CHARGED");
      }
      if (started) {payload.timing = timing();}
      await emit({ kind: "error", payload });
      return "failed";
    } finally {
      this.blocks = null;
      this.own = null;
      // A finished run's key must not stay usable through the container's intercept.
      if (proxied) {
        const { keyProxy } = this.sandbox;
        await (company ? keyProxy?.setOwnRun(null) : keyProxy?.setKey(""))?.catch((error: unknown) => {
          console.error(`code run ${runId} key proxy reset failed: ${error instanceof SandboxError ? error.code : "error"}`);
        });
      }
      if (started && !settled) {await settle(false);}
    }
  }

  /**
   * Starts (or reuses) the container, checks out the session branch, and places plugins, push-action and
   * attachments: everything before the agent that needs no model key. Records warmCheck through setup.
   */
  private async prepare(
    input: RunInput, run: { githubToken: string | null; branch: string; cwd: string },
    stop: AbortSignal, scrub: (text: string) => string, emit: (event: RunnerEvent) => Promise<void>, ms: PhaseMs,
  ): Promise<{ base: string; files: Array<{ name: string; mediaType: string; kind: string; path: string }> }> {
    const { boot, checkMs } = await this.ready(stop, { sessionId: input.sessionId, reason: "run" });
    ms.warmCheck = checkMs;
    if (boot) {
      this.agentSession = null;
      ms.start = boot.startMs;
      ms.ready = boot.readyMs;
    }
    const repo = input.repoFullName;
    const cloning = this.nowMs();
    if (repo) {await this.placeBundle(input.pending ?? null, stop, scrub);}
    const prepared = await this.collect(["bash", "-c", repo ? PREPARE_REPO : PREPARE_SCRATCH], {
      cwd: WORKSPACE,
      env: run.githubToken
        ? { PATH, PUSH_REPO: repo ?? "", PUSH_BRANCH: run.branch, ...this.net(), ...gitAuthEnv(run.githubToken) }
        : { PATH, PUSH_REPO: "", PUSH_BRANCH: run.branch, ...this.net() },
      signal: stop,
    }, scrub);
    const cloned = this.nowMs();
    ms.clone = cloned - cloning;
    if (prepared.exitCode !== 0) {throw new RunError("REPO_CHECKOUT_FAILED", lastLines(prepared.lines));}
    await this.installPlugins(input.plugins, stop, scrub);
    await this.placeActionTool(stop, scrub, repo ? `${REPLY_RULES}\n${ACTION_RULES}` : REPLY_RULES);
    if (repo && input.checkpoint) {await this.restore(input.checkpoint, valueOf(prepared.lines, "head"), run.cwd, stop, scrub, emit);}
    if (input.plugins.length) {await emit({ kind: "status", payload: { phase: "plugins", plugins: pluginSnapshot(input.plugins) } });}
    const files = await this.placeAttachments(input.attachments ?? [], run.cwd, stop, scrub);
    ms.setup = this.nowMs() - cloned;
    return { base: valueOf(prepared.lines, "base"), files };
  }

  /**
   * `boot` is the start timing when the container was (re)started, so its workspace and agent session are new,
   * and null when it was warm. `checkMs` is how long telling the two apart took.
   */
  private async ready(signal: AbortSignal, why: StartWhy): Promise<{ boot: ReadyTiming | null; checkMs: number }> {
    const checking = this.nowMs();
    const probe = await this.sandbox.exec(["test", "-d", `${WORKSPACE}/.push`], { env: { PATH }, signal }).catch(() => null);
    const known = probe ? await probe.exitCode.catch(() => 1) === 0 : false;
    const checkMs = this.nowMs() - checking;
    if (known) {return { boot: null, checkMs };}
    const boot = await this.sandbox.ready(signal, why);
    const mark = await this.sandbox.exec(["mkdir", "-p", `${WORKSPACE}/.push`], { env: { PATH }, signal });
    await mark.exitCode;
    return { boot, checkMs };
  }

  private async agent(
    prompt: string, launch: Launch, cwd: string, path: string, stop: AbortSignal, scrub: (text: string) => string,
    usage: RunUsage, texts: Array<string>, emit: (event: RunnerEvent) => Promise<void>, checkpointer: Checkpointer | null,
  ): Promise<string | null> {
    const silent = new AbortController();
    const signal = AbortSignal.any([stop, silent.signal]);
    const argv = ["opencode", "run", "--format", "json", "--model", `push/${launch.model}`, "--dangerously-skip-permissions"];
    if (this.agentSession) {argv.push("--session", this.agentSession);}
    argv.push("--", prompt);
    const base = {
        PATH: path,
        HOME: "/home/agent",
        CI: "1",
        GIT_TERMINAL_PROMPT: "0",
        ...launch.env,
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        // The repository's own opencode.json must not reroute the model or the key.
        OPENCODE_DISABLE_PROJECT_CONFIG: "1",
        ...GIT_IDENTITY,
    };
    // Bun (opencode) honours NODE_EXTRA_CA_CERTS: the proxy's TLS is signed by Cloudflare's CA.
    const env = this.sandbox.allowlist
      ? { ...base, ...CA_ENV }
      : { ...base, NODE_EXTRA_CA_CERTS: CA_SOURCE, SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt" };
    const proc = await this.sandbox.exec(argv, { cwd, env, signal });
    let timer = setTimeout(() => silent.abort(), this.limits.silentMs);
    const onStop = (): void => proc.kill();
    signal.addEventListener("abort", onStop, { once: true });
    let error: string | null = null;
    try {
      for await (const line of proc.lines) {
        clearTimeout(timer);
        timer = setTimeout(() => silent.abort(), this.limits.silentMs);
        const parsed = parseAgentLine(line, scrub);
        if (parsed.agentSession) {this.agentSession = parsed.agentSession;}
        if (parsed.usage) {addUsage(usage, parsed.usage);}
        if (parsed.error) {error = parsed.error;}
        // What the tools themselves print, not what the agent says about the code.
        if (OUT_OF_ROOM.test(parsed.error ?? "") || (!line.startsWith("{") && OUT_OF_ROOM.test(line))) {this.outOfRoom = true;}
        if (parsed.text) {texts.push(parsed.text);}
        for (const event of parsed.events) {
          await emit(event);
          if (event.kind === "tool" && changesFiles(event.payload.name)) {checkpointer?.note();}
        }
        if (signal.aborted) {break;}
      }
      const code = await proc.exitCode.catch(() => -1);
      if (code === KILLED && !signal.aborted) {this.outOfRoom = true;}
      if (silent.signal.aborted && !stop.aborted) {throw new RunError("AGENT_STALLED", "the agent stopped responding");}
      if (stop.aborted) {throw stop.reason ?? new DOMException("The operation was aborted", "AbortError");}
      if (code !== 0) {return error ?? `the agent exited with ${code}`;}
      return error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onStop);
      proc.kill();
    }
  }

  /**
   * Commits the run's edits and leaves them for approval: a bundle of the commits the remote lacks, and
   * their diff against the base branch. Pushes nothing. Returns the publish id, or null with no new commits.
   */
  private async stage(input: RunInput, run: {
    runId: string; repo: string; branch: string; base: string; cwd: string; model: string; summary: string;
    stop: AbortSignal; scrub: (text: string) => string; emit: (event: RunnerEvent) => Promise<void>; saved: () => Promise<void>;
  }): Promise<string | null> {
    const title = titleOf(input.prompt);
    const committed = await this.collect(["bash", "-c", COMMIT], {
      cwd: run.cwd,
      env: { PATH, PUSH_MESSAGE: `${title}\n\nModel: ${run.model}`, ...GIT_IDENTITY },
      signal: run.stop,
    }, run.scrub);
    if (committed.exitCode !== 0) {throw new RunError("COMMIT_FAILED", lastLines(committed.lines));}
    if (Number(valueOf(committed.lines, "ahead")) <= 0) {return null;}
    if (!input.savePublish) {throw new RunError("PUBLISH_UNAVAILABLE", "changes cannot be kept for approval here");}
    const packed = await this.collect(["bash", "-c", PACK], { cwd: run.cwd, env: { PATH }, signal: run.stop }, run.scrub);
    if (packed.exitCode !== 0) {throw new RunError("PUBLISH_FAILED", lastLines(packed.lines));}
    if (Number(valueOf(packed.lines, "size")) > MAX_BUNDLE) {throw new RunError("PUBLISH_TOO_LARGE", "the changes are larger than 10 MiB");}
    const bundle = await this.readBundle(run.cwd, run.stop);
    const tally = new DiffTally();
    const range = run.base ? [`origin/${run.base}...HEAD`] : [EMPTY_TREE, "HEAD"];
    const diff = await this.sandbox.exec(["git", "-c", "core.quotepath=off", "diff", "--no-color", "--no-ext-diff", "-M", ...range], {
      cwd: run.cwd, env: { PATH }, signal: run.stop,
    });
    for await (const line of diff.lines) {tally.add(run.scrub(line));}
    if (await diff.exitCode !== 0) {throw new RunError("PUBLISH_FAILED", "could not compute the diff");}
    const saved = await input.savePublish({
      runId: run.runId, repo: run.repo, branch: run.branch, baseBranch: run.base, commitSha: valueOf(packed.lines, "sha"),
      title, summary: run.summary, files: tally.files, diff: tally.diff, diffTruncated: tally.truncated, bundle,
    });
    await run.saved();
    await run.emit({
      kind: "publish_pending",
      payload: { publishId: saved.id, files: saved.files.map((file) => ({ ...file })), totals: { ...totalsOf(saved.files) } },
    });
    return saved.id;
  }

  /** Takes a checkpoint now and then while the agent works. `scrub` is read at each use: the run's secrets are not all known at the start. */
  private checkpointer(store: CheckpointStore, cwd: string, stop: AbortSignal, scrub: () => (text: string) => string): Checkpointer {
    let lastTree = "";
    const take = async (signal: AbortSignal): Promise<void> => {
      const taken = await this.collect(["bash", "-c", CHECKPOINT], { cwd, env: { PATH, PUSH_LAST_TREE: lastTree, ...GIT_IDENTITY }, signal }, scrub());
      if (taken.exitCode !== 0) {throw new RunError("CHECKPOINT_FAILED", lastLines(taken.lines));}
      const tree = valueOf(taken.lines, "tree");
      if (valueOf(taken.lines, "same")) {return;}
      if (Number(valueOf(taken.lines, "size")) > MAX_BUNDLE) {
        lastTree = tree;
        console.error("code checkpoint skipped: CHECKPOINT_TOO_LARGE");
        return;
      }
      const bytes = await this.readBundle(cwd, signal, CHECKPOINT_FILE);
      await store.put(bytes, { parent: valueOf(taken.lines, "parent") });
      lastTree = tree;
    };
    return new Checkpointer(take, this.checkpointTiming, this.nowMs, stop);
  }

  /**
   * Puts the session's checkpoint back as uncommitted changes when it was taken on the commit the checkout is
   * now on; a checkpoint of another commit (a publish was approved or discarded since) is dropped. A checkpoint
   * that cannot be restored is only logged: the run starts from the clean checkout.
   */
  private async restore(
    store: CheckpointStore, head: string, cwd: string, stop: AbortSignal, scrub: (text: string) => string, emit: (event: RunnerEvent) => Promise<void>,
  ): Promise<void> {
    try {
      const found = await store.get();
      if (!found) {return;}
      if (!head) {
        await store.clear();
        return;
      }
      await this.placeBundle(found.bytes, stop, scrub, CHECKPOINT_FILE);
      const restored = await this.collect(["bash", "-c", RESTORE], { cwd, env: { PATH, PUSH_HEAD: head, PUSH_PARENT: found.parent }, signal: stop }, scrub);
      if (restored.exitCode !== 0) {throw new RunError("CHECKPOINT_RESTORE_FAILED", lastLines(restored.lines));}
      if (valueOf(restored.lines, "refused")) {
        await store.clear();
        return;
      }
      await emit({ kind: "status", payload: { phase: "restored", at: found.createdAt } });
    } catch (error) {
      if (stop.aborted) {throw error;}
      console.error(`code checkpoint restore failed: ${error instanceof RunError ? error.code : "error"}`);
    }
  }

  /** Pushes an approved publish: the branch is rebuilt from its bundle, so a container that slept since the run is fine. */
  async publish(job: PublishJob, signal: AbortSignal): Promise<PublishResult> {
    const { publish } = job;
    if (!publish.branch.startsWith("push/code-") || publish.branch === publish.baseBranch) {
      throw new RunError("PROTECTED_BRANCH", "only the session branch can be pushed");
    }
    const core = this.core(job.userId);
    const { token, as } = await core.pushToken(publish.runId);
    const scrub = redactor([token]);
    if ((await this.ready(signal, { sessionId: job.sessionId, reason: "publish" })).boot) {this.agentSession = null;}
    await this.placeBundle(job.bundle, signal, scrub);
    const cwd = `${WORKSPACE}/repo`;
    const prepared = await this.collect(["bash", "-c", PREPARE_REPO], {
      cwd: WORKSPACE, env: { PATH, PUSH_REPO: publish.repo, PUSH_BRANCH: publish.branch, ...this.net(), ...gitAuthEnv(token) }, signal,
    }, scrub);
    if (prepared.exitCode !== 0) {throw new RunError("REPO_CHECKOUT_FAILED", lastLines(prepared.lines));}
    if (valueOf(prepared.lines, "head") !== publish.commitSha) {throw new RunError("PUBLISH_STALE", "the approved commits could not be restored");}
    const pushed = await this.collect(["git", "push", "--quiet", "origin", `${publish.commitSha}:refs/heads/${publish.branch}`], {
      cwd, env: { PATH, ...this.net(), ...gitAuthEnv(token) }, signal,
    }, scrub);
    if (pushed.exitCode !== 0) {throw new RunError("PUSH_FAILED", lastLines(pushed.lines));}
    if (job.prUrl) {return { prUrl: job.prUrl, publishedAs: as };}
    if (!publish.baseBranch) {return { prUrl: null, publishedAs: as };}
    const body = [
      scrub(clip(publish.summary || publish.title, 4000)),
      "",
      `Push Code session: ${job.sessionId}`,
    ].join("\n");
    const prUrl = await core.openPullRequest(publish.runId, { head: publish.branch, base: publish.baseBranch, title: publish.title, body });
    return { prUrl, publishedAs: as };
  }

  private async placeActionTool(signal: AbortSignal, scrub: (text: string) => string, rules: string): Promise<void> {
    const proc = await this.sandbox.exec(["node", "-e", PLACE_ACTION_TOOL], {
      cwd: WORKSPACE, env: { PATH, HOME: "/home/agent" }, signal, stdin: JSON.stringify({ tool: PUSH_ACTION, rules }),
    });
    const lines: Array<string> = [];
    for await (const line of proc.lines) {lines.push(scrub(line));}
    if (await proc.exitCode !== 0) {throw new RunError("ACTION_TOOL_FAILED", lastLines(lines));}
  }

  /**
   * The proposals push-action left, scrubbed like every event (the model could copy its key into one), as
   * pending actions. A refused one is reported, not fatal: the run's work stands.
   */
  private async proposeActions(input: RunInput, signal: AbortSignal, scrub: (text: string) => string, emit: (event: RunnerEvent) => Promise<void>): Promise<number> {
    const propose = input.proposeAction;
    if (!propose) {return 0;}
    const read = await this.collect(["bash", "-c", `test -f ${ACTIONS_FILE} && cat ${ACTIONS_FILE} || true`], { cwd: WORKSPACE, env: { PATH }, signal }, scrub);
    const drafts = read.lines.map(actionDraftOf).filter((draft): draft is ActionDraft => draft !== null).slice(0, MAX_PROPOSALS);
    let created = 0;
    for (const draft of drafts) {
      const proposal = await propose(draft);
      if ("refused" in proposal) {
        await emit({ kind: "status", payload: { phase: "action_refused", actionType: draft.type, code: proposal.refused } });
      } else if (proposal.created) {
        created += 1;
        const { action } = proposal;
        await emit({
          kind: "action_pending",
          payload: { actionId: action.id, actionType: action.type, repo: action.repo, target: { ...action.target }, title: action.title },
        });
      }
    }
    return created;
  }

  private async placeBundle(bundle: Uint8Array | null, signal: AbortSignal, scrub: (text: string) => string, file = BUNDLE_FILE): Promise<void> {
    const proc = await this.sandbox.exec(["node", "-e", placeBundleScript(file)], {
      cwd: WORKSPACE, env: { PATH }, signal, stdin: bundle ? base64Of(bundle) : "",
    });
    const lines: Array<string> = [];
    for await (const line of proc.lines) {lines.push(scrub(line));}
    if (await proc.exitCode !== 0) {throw new RunError("REPO_CHECKOUT_FAILED", lastLines(lines));}
  }

  /** The packed bundle's bytes. Read raw: base64 has nothing a scrub would match. */
  private async readBundle(cwd: string, signal: AbortSignal, file = `${BUNDLE_FILE}.out`): Promise<Uint8Array> {
    const proc = await this.sandbox.exec(["base64", file], { cwd, env: { PATH }, signal });
    const parts: Array<string> = [];
    for await (const line of proc.lines) {parts.push(line.trim());}
    if (await proc.exitCode !== 0) {throw new RunError("PUBLISH_FAILED", "could not read the bundle");}
    return Uint8Array.from(atob(parts.join("")), (char) => char.codePointAt(0) ?? 0);
  }

  private async placeAttachments(
    files: Array<AttachmentFile>, cwd: string, signal: AbortSignal, scrub: (text: string) => string,
  ): Promise<Array<{ name: string; mediaType: string; kind: string; path: string }>> {
    const placed = files.map((file, index) => ({ file, name: workspaceName(file.name, index) }));
    const proc = await this.sandbox.exec(["node", "-e", PLACE_ATTACHMENTS], {
      cwd, env: { PATH }, signal,
      stdin: JSON.stringify(placed.map((item) => ({ name: item.name, body: base64Of(item.file.content) }))),
    });
    const lines: Array<string> = [];
    for await (const line of proc.lines) {lines.push(scrub(line));}
    if (await proc.exitCode !== 0) {throw new RunError("ATTACHMENTS_FAILED", lastLines(lines));}
    return placed.map((item) => ({
      name: item.file.name, mediaType: item.file.mediaType, kind: item.file.kind, path: `${ATTACHMENT_DIR}/${item.name}`,
    }));
  }

  private async installPlugins(plugins: Array<ResolvedPlugin>, signal: AbortSignal, scrub: (text: string) => string): Promise<void> {
    const proc = await this.sandbox.exec(["node", "-e", INSTALL_PLUGINS], {
      cwd: WORKSPACE, env: { PATH, HOME: "/home/agent" }, signal, stdin: JSON.stringify(pluginFiles(plugins)),
    });
    const lines: Array<string> = [];
    for await (const line of proc.lines) {lines.push(scrub(line));}
    if (await proc.exitCode !== 0) {throw new RunError("PLUGIN_INSTALL_FAILED", lastLines(lines));}
  }

  private async collect(
    argv: Array<string>, options: { cwd: string; env: Record<string, string>; signal: AbortSignal }, scrub: (text: string) => string,
  ): Promise<Collected> {
    const proc: SandboxProcess = await this.sandbox.exec(argv, options);
    const lines: Array<string> = [];
    let size = 0;
    for await (const line of proc.lines) {
      if (size > 2_000_000) {continue;}
      size += line.length;
      lines.push(scrub(line));
    }
    const exitCode = await proc.exitCode;
    if (exitCode === KILLED && !options.signal.aborted) {this.outOfRoom = true;}
    return { lines, exitCode };
  }
}

function valueOf(lines: Array<string>, key: string): string {
  const prefix = `${key}=`;
  const line = [...lines].reverse().find((item) => item.startsWith(prefix));
  return line ? line.slice(prefix.length).trim() : "";
}

function lastLines(lines: Array<string>): string {
  return clip(lines.slice(-5).join("\n"), 500);
}

const codeOf = (reason: unknown): string => (reason instanceof RunError ? reason.code : "");

/** The token the container gets in place of the user's key. It works only from this container and until the run ends. */
const randomToken = (): string => `push-run-${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll("-", "");

/** Refusals of a run start whose details the app shows. */
const WITH_DETAILS: ReadonlySet<string> = new Set([
  "CODE_LIMIT_REACHED", "CODE_KEY_REQUIRED", "CODE_KEY_REFUSED", "CONNECTION_CONSENT_REQUIRED", "TERMS_UPDATE_REQUIRED",
]);

function failureOf(error: unknown, timedOut: boolean, scrub: (text: string) => string): JsonObject {
  if (timedOut) {return { code: "RUN_TIMEOUT", message: "the run took longer than 30 minutes" };}
  if (error instanceof RunError || error instanceof SandboxError) {
    const failure: JsonObject = { code: error.code, message: scrub(error.message) };
    if (error instanceof RunError && error.details) {failure.details = error.details;}
    return failure;
  }
  if (error instanceof HttpError) {
    const failure: JsonObject = { code: error.code, message: scrub(error.message) };
    if (WITH_DETAILS.has(error.code) && isJsonObject(error.details)) {failure.details = error.details;}
    return failure;
  }
  return { code: "RUN_FAILED", message: "the run failed" };
}
