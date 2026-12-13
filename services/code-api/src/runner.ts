/**
 * The coding-agent backend is not chosen yet. Runners implement this
 * interface. The mock emits a realistic stream so the API and the app can
 * be built against it. `[[wait]]` in the prompt ends in waiting_input.
 * `[[fail]]` ends in failed.
 */

import type { Json, JsonObject } from "./http.ts";
import type { ResolvedPlugin } from "./plugins.ts";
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
  /** Present when Push App is enabled and core calls are configured. Bound to the session user. */
  callTool?: (name: string, args: JsonObject) => Promise<Json>;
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

export class MockRunner implements AgentRunner {
  readonly seen: Array<RunInput> = [];

  async run(input: RunInput, emit: (event: RunnerEvent) => Promise<void>, signal: AbortSignal): Promise<RunOutcome> {
    this.seen.push(input);
    await emit({ kind: "status", payload: { phase: "plugins", plugins: pluginSnapshot(input.plugins) } });
    if (signal.aborted) {return "cancelled";}
    if (input.prompt.includes("[[wait]]")) {
      await emit({ kind: "status", payload: { phase: "waiting_input", text: "어떤 파일을 바꿀까요?" } });
      return "waiting_input";
    }
    if (input.prompt.includes("[[fail]]")) {
      await emit({ kind: "error", payload: { message: "mock failure" } });
      return "failed";
    }
    await emit({ kind: "status", payload: { phase: "planning", text: "계획을 세우는 중" } });
    await emit({ kind: "token", payload: { text: `요청을 반영할게요: ${input.prompt.slice(0, 80)}` } });
    if (signal.aborted) {return "cancelled";}
    await emit({ kind: "tool", payload: { name: "edit_file", input: { path: "src/example.ts" } } });
    await emit({ kind: "diff", payload: { path: "src/example.ts", patch: "@@ -1 +1 @@\n-old\n+new\n" } });
    await emit({ kind: "token", payload: { text: "반영했어요." } });
    await emit({ kind: "done", payload: { summary: "mock runner finished" } });
    return "completed";
  }
}
