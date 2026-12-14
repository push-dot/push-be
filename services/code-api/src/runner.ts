/**
 * The coding-agent backend is not chosen yet. Runners implement this
 * interface. The mock emits a realistic stream so the API and the app can
 * be built against it. `[[wait]]` in the prompt ends in waiting_input.
 * `[[fail]]` ends in failed. `[[throw]]` throws inside the run.
 */

import type { Json, JsonObject } from "./http.ts";
import type { ResolvedPlugin } from "./plugins.ts";
import type { ToolCallContext } from "./push-app.ts";
import type { EventKind } from "./types.ts";

export interface RunnerEvent {
  kind: EventKind;
  payload: JsonObject;
}

export type RunOutcome = "completed" | "waiting_input" | "failed" | "cancelled";

export interface RunInput {
  sessionId: string;
  userId: string;
  prompt: string;
  plugins: Array<ResolvedPlugin>;
  /**
   * Present when Push App is enabled and core calls are configured. Bound to the session user.
   * READ tools run immediately. Writes need `context.approvalId` or they fail with APPROVAL_REQUIRED.
   */
  callTool?: (name: string, args: JsonObject, context?: ToolCallContext) => Promise<Json>;
}

export interface AgentRunner {
  run(input: RunInput, emit: (event: RunnerEvent) => Promise<void>, signal: AbortSignal): Promise<RunOutcome>;
}

export function pluginSnapshot(plugins: Array<ResolvedPlugin>): Array<JsonObject> {
  return plugins.map((plugin) => {
    const item: JsonObject = { id: plugin.id, kind: plugin.kind, version: plugin.version };
    if (plugin.bundle) {
      item.parts = plugin.bundle.parts.map((part) => ({ kind: part.kind, name: part.name }));
    }
    if (plugin.tools) {item.tools = plugin.tools.map((tool) => tool.name);}
    return item;
  });
}

export function runnerFrom(name: string | undefined): AgentRunner {
  const picked = (name || "mock").trim();
  if (picked === "mock") {return new MockRunner();}
  throw new Error(`unknown CODE_RUNNER ${picked}`);
}

async function emitStep(signal: AbortSignal, emit: (event: RunnerEvent) => Promise<void>, event: RunnerEvent): Promise<boolean> {
  if (signal.aborted) {return false;}
  await emit(event);
  return !signal.aborted;
}

export class MockRunner implements AgentRunner {
  readonly seen: Array<RunInput> = [];

  async run(input: RunInput, emit: (event: RunnerEvent) => Promise<void>, signal: AbortSignal): Promise<RunOutcome> {
    this.seen.push(input);
    const step = (event: RunnerEvent): Promise<boolean> => emitStep(signal, emit, event);
    if (!await step({ kind: "status", payload: { phase: "plugins", plugins: pluginSnapshot(input.plugins) } })) {return "cancelled";}
    if (input.prompt.includes("[[wait]]")) {
      if (!await step({ kind: "status", payload: { phase: "waiting_input", text: "어떤 파일을 바꿀까요?" } })) {return "cancelled";}
      return "waiting_input";
    }
    if (input.prompt.includes("[[fail]]")) {
      if (!await step({ kind: "error", payload: { message: "mock failure" } })) {return "cancelled";}
      return "failed";
    }
    if (input.prompt.includes("[[throw]]")) {
      throw new Error("mock runner exploded: SELECT secret FROM users");
    }
    if (!await step({ kind: "status", payload: { phase: "planning", text: "계획을 세우는 중" } })) {return "cancelled";}
    // The prompt can be a long brief: quote its first line only, then break the paragraph.
    const asked = (input.prompt.split("\n").map((line) => line.replace(/^[#\s]+/, "").trim()).find(Boolean) ?? "").slice(0, 80);
    if (!await step({ kind: "token", payload: { text: `${asked ? `"${asked}" ` : ""}요청한 대로 바꿀게요.` } })) {return "cancelled";}
    if (!await step({ kind: "tool", payload: { name: "edit_file", input: { path: "src/example.ts" } } })) {return "cancelled";}
    if (!await step({ kind: "diff", payload: { path: "src/example.ts", patch: "@@ -1 +1 @@\n-old\n+new\n" } })) {return "cancelled";}
    if (!await step({ kind: "token", payload: { text: "\n\n바꿨어요." } })) {return "cancelled";}
    if (!await step({ kind: "done", payload: { summary: "mock runner finished" } })) {return "cancelled";}
    return "completed";
  }
}
