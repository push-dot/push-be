import { maskSensitiveNumbers } from "../../../packages/contracts/src/sensitive-numbers.ts";
import { isJsonObject } from "./http.ts";
import type { Json, JsonObject } from "./http.ts";
import type { RunUsage } from "./core-runs.ts";
import type { RunnerEvent } from "./runner.ts";
import type { Sandbox, SandboxProcess } from "./sandbox.ts";

export const WORKSPACE = "/workspace";

const MAX_FILE_PATCH = 32_000;

const MAX_FILES = 40;

export const PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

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

export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Text of the container that is shown or stored: without keys, numbers masked, and only then clipped. */
const leaving = (text: string, scrub: (text: string) => string, max: number): string => clip(maskSensitiveNumbers(scrub(text)), max);

export const emptyUsage = (): RunUsage => ({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 });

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
  /** What the model wrote, secrets removed, not yet masked. The runner masks it across parts. */
  plain?: string;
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
    // What the model wrote, not a file. `plain` is the raw part: a number may finish in the next one.
    const plain = typeof part.text === "string" ? scrub(part.text) : "";
    if (!plain) {return { events: [], agentSession };}
    const text = maskSensitiveNumbers(plain);
    if (!text.trim()) {return { events: [], plain, agentSession };}
    return { events: [{ kind: "token", payload: { text } }], text, plain, agentSession };
  }
  if (type === "tool_use") {
    const state = objectOf(part.state);
    const input = objectOf(state.input);
    const shown: JsonObject = {};
    for (const key of TOOL_FIELDS) {
      if (typeof input[key] === "string") {shown[key] = leaving(input[key], scrub, 500);}
    }
    const payload: JsonObject = {
      name: typeof part.tool === "string" ? part.tool : "tool",
      status: state.status === "error" ? "error" : "completed",
      input: shown,
    };
    if (typeof state.title === "string" && state.title) {payload.title = leaving(state.title, scrub, 200);}
    if (state.status === "error" && typeof state.error === "string") {payload.error = leaving(state.error, scrub, 500);}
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
    return { events: [], error: leaving(message, scrub, 500), agentSession };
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

const HUNK = /^(@@+ [^@]*@@+)(.*)$/;

/**
 * A unified diff with its numbers masked. The lines of a hunk are read together, so a word on the line before names a
 * number, and without the +, - or space each begins with, which the rule would take for a part of one.
 */
export function maskDiff(patch: string): string {
  const out: Array<string> = [];
  let body: Array<string> = [];
  let inHunk = false;
  const flush = (): void => {
    const texts = body.map((line) => line.slice(1));
    const together = maskSensitiveNumbers(texts.join("\n")).split("\n");
    const masked = together.length === texts.length ? together : texts;
    // Line by line too: numbers on neighbouring lines can read as one longer number, which is none.
    for (const [at, line] of body.entries()) {out.push(line.charAt(0) + maskSensitiveNumbers(masked[at] ?? ""));}
    body = [];
  };
  for (const line of patch.split("\n")) {
    if (inHunk && /^[-+ \\]/.test(line)) {
      body.push(line);
      continue;
    }
    flush();
    const hunk = HUNK.exec(line);
    inHunk = hunk !== null;
    // An index line holds hashes only, and they stay.
    if (hunk) {out.push(`${hunk[1]}${maskSensitiveNumbers(hunk[2] ?? "")}`);} else {out.push(line.startsWith("index ") ? line : maskSensitiveNumbers(line));}
  }
  flush();
  return out.join("\n");
}

/** `git diff` output as one diff event per file. */
export function diffEvents(patch: string, scrub: (text: string) => string): Array<RunnerEvent> {
  const files = patch.split(/^(?=diff --git )/m).filter((chunk) => chunk.startsWith("diff --git "));
  const events: Array<RunnerEvent> = [];
  for (const chunk of files.slice(0, MAX_FILES)) {
    const header = /^diff --git a\/(.+?) b\/(.+)$/m.exec(chunk);
    const path = header ? header[2] : "";
    if (!path) {continue;}
    const masked = maskDiff(scrub(chunk));
    const truncated = masked.length > MAX_FILE_PATCH;
    const payload: JsonObject = { path: maskSensitiveNumbers(path), patch: truncated ? masked.slice(0, MAX_FILE_PATCH) : masked };
    if (truncated) {payload.truncated = true;}
    events.push({ kind: "diff", payload });
  }
  if (files.length > MAX_FILES) {events.push({ kind: "status", payload: { phase: "diff", moreFiles: files.length - MAX_FILES } });}
  return events;
}

export function valueOf(lines: Array<string>, key: string): string {
  const prefix = `${key}=`;
  const line = [...lines].reverse().find((item) => item.startsWith(prefix));
  return line ? line.slice(prefix.length).trim() : "";
}

export function lastLines(lines: Array<string>): string {
  return clip(maskSensitiveNumbers(lines.join("\n")).split("\n").slice(-5).join("\n"), 500);
}

export async function collect(
  sandbox: Sandbox, argv: Array<string>, options: { cwd: string; env: Record<string, string>; signal: AbortSignal }, scrub: (text: string) => string,
): Promise<Collected> {
  const proc: SandboxProcess = await sandbox.exec(argv, options);
  const lines: Array<string> = [];
  let size = 0;
  for await (const line of proc.lines) {
    if (size > 2_000_000) {continue;}
    size += line.length;
    lines.push(scrub(line));
  }
  return { lines, exitCode: await proc.exitCode };
}

export interface Collected {
  lines: Array<string>;
  exitCode: number;
}
