/**
 * What the session runtime asks of a coding agent. agent.ts is the runner: OpenCode in the session's
 * container. Tests drive the runtime with their own runner (test/mock-runner.ts).
 */

import type { Json, JsonObject } from "./http.ts";
import type { ResolvedPlugin } from "./plugins.ts";
import type { ToolCallContext } from "./push-app.ts";
import type { AttachmentFile, EventKind } from "./types.ts";

export interface RunnerEvent {
  kind: EventKind;
  payload: JsonObject;
}

export type RunOutcome = "completed" | "waiting_input" | "failed" | "cancelled";

export interface RunInput {
  sessionId: string;
  userId: string;
  prompt: string;
  /** Model id from models.ts. Null for a session made before models were stored. */
  model: string | null;
  /** owner/name the run works on, or null for a session without a repository. */
  repoFullName: string | null;
  /** The session's pull request, once a run opened it. Later runs push to the same branch. */
  prUrl: string | null;
  /** Stores the pull request a run opened on the session. */
  setPrUrl?: (url: string) => Promise<void>;
  plugins: Array<ResolvedPlugin>;
  /** Files the user attached to this message, with their bytes. */
  attachments?: Array<AttachmentFile>;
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

/** The runner where no sandbox is bound (a worker without the CodeSession container). Every run fails with SANDBOX_UNAVAILABLE. */
export const NO_SANDBOX: AgentRunner = {
  async run(_input, emit) {
    await emit({ kind: "error", payload: { code: "SANDBOX_UNAVAILABLE", message: "code runs are not available here" } });
    return "failed";
  },
};
