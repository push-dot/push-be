import { maskSensitiveNumbersInJson } from "../../../packages/contracts/src/sensitive-numbers.ts";
import { MAX_PROPOSALS } from "./actions.ts";
import type { ActionDraft } from "./actions.ts";
import { isJsonObject } from "./http.ts";
import type { RunInput, RunnerEvent } from "./runner.ts";
import type { Sandbox } from "./sandbox.ts";
import { AGENT_CONFIG } from "./agent-config.ts";
import { RunError } from "./agent-error.ts";
import { WORKSPACE, PATH, collect, lastLines } from "./agent-output.ts";

/** Where `push-action` lives and where it writes proposals. Outside the repository, so nothing commits them. */
export const ACTION_BIN = `${WORKSPACE}/.push/bin`;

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
export const replyRules = (english: boolean): string => english
  ? `# Replies to the user

Reply in the user's language.
Keep a paragraph to two sentences and leave one empty line between paragraphs. The app splits bubbles at every empty line. Write lists one item per line. Put a question to the user on its own line.
Write in plain text. Don't use headings (#) or bold (**).
`
  : `# Replies to the user

Reply in the user's language. In Korean, use 해요체.
한 문단은 두 문장까지 쓰고, 문단 사이에는 빈 줄을 하나 둬요. 앱이 빈 줄마다 말풍선을 나눠요. 목록은 한 줄에 하나씩 써요. 사용자에게 묻는 말은 줄을 바꿔 따로 써요.
질문과 본문은 보통 글씨로 써요. 제목(#)과 굵은 글씨(**)는 쓰지 않아요. 제목 모양은 카드 제목만 써요.
`;

/** Installs push-action and the rules (JSON from stdin), and empties the proposals of an earlier run. */
export const PLACE_ACTION_TOOL = `const fs = require("fs"), path = require("path");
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

export async function placeActionTool(sandbox: Sandbox, signal: AbortSignal, scrub: (text: string) => string, rules: string): Promise<void> {
  const proc = await sandbox.exec(["node", "-e", PLACE_ACTION_TOOL], {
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
export async function proposeActions(sandbox: Sandbox, input: RunInput, signal: AbortSignal, scrub: (text: string) => string, emit: (event: RunnerEvent) => Promise<void>): Promise<number> {
  const propose = input.proposeAction;
  if (!propose) {return 0;}
  const read = await collect(sandbox, ["bash", "-c", `test -f ${ACTIONS_FILE} && cat ${ACTIONS_FILE} || true`], { cwd: WORKSPACE, env: { PATH }, signal }, scrub);
  const drafts = read.lines.map((line) => actionDraftOf(maskSensitiveNumbersInJson(line))).filter((draft): draft is ActionDraft => draft !== null).slice(0, MAX_PROPOSALS);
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
