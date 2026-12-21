import type { AgentRunner, RunInput, RunOutcome, RunnerEvent } from "../src/runner.ts";
import { pluginSnapshot } from "../src/runner.ts";

/**
 * A scripted runner for session and handler tests. `[[wait]]` in the prompt ends in waiting_input.
 * `[[fail]]` ends in failed. `[[throw]]` throws inside the run.
 */
async function emitStep(signal: AbortSignal, emit: (event: RunnerEvent) => Promise<void>, event: RunnerEvent): Promise<boolean> {
  if (signal.aborted) {return false;}
  await emit(event);
  return !signal.aborted;
}

export class MockRunner implements AgentRunner {
  readonly seen: Array<RunInput> = [];
  active = 0;
  maxActive = 0;

  async run(input: RunInput, emit: (event: RunnerEvent) => Promise<void>, signal: AbortSignal): Promise<RunOutcome> {
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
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
      if (!await step({ kind: "token", payload: { text: "요청을 반영하고 있어요." } })) {return "cancelled";}
      if (!await step({ kind: "tool", payload: { name: "edit_file", input: { path: "src/example.ts" } } })) {return "cancelled";}
      if (!await step({ kind: "diff", payload: { path: "src/example.ts", patch: "@@ -1 +1 @@\n-old\n+new\n" } })) {return "cancelled";}
      if (!await step({ kind: "token", payload: { text: "\n\n반영했어요." } })) {return "cancelled";}
      if (!await step({ kind: "done", payload: { summary: "mock runner finished" } })) {return "cancelled";}
      return "completed";
    } finally {
      this.active -= 1;
    }
  }
}
