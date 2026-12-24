/**
 * What the session runtime asks of a coding agent. agent.ts is the runner: OpenCode in the session's
 * container. Tests drive the runtime with their own runner (test/mock-runner.ts).
 */

import type { Action, ActionDraft } from "./actions.ts";
import type { PublishedAs } from "./core-runs.ts";
import type { Json, JsonObject } from "./http.ts";
import type { ResolvedPlugin } from "./plugins.ts";
import type { Publish, PublishDraft } from "./publish.ts";
import type { ToolCallContext } from "./push-app.ts";
import type { AttachmentFile, EventKind } from "./types.ts";

export interface RunnerEvent {
  kind: EventKind;
  payload: JsonObject;
}

export type RunOutcome = "completed" | "waiting_input" | "failed" | "cancelled";

/** A checkpoint: a git bundle of one commit holding the working tree, on top of `parent` (the HEAD it was taken from). */
export interface StoredCheckpoint {
  bytes: Uint8Array;
  parent: string;
  createdAt: string;
}

/** The session's latest checkpoint. Only one is kept, and it is not part of the user's storage quota. */
export interface CheckpointStore {
  get(): Promise<StoredCheckpoint | null>;
  put(bytes: Uint8Array, meta: { parent: string }): Promise<void>;
  clear(): Promise<void>;
}

export interface RunInput {
  sessionId: string;
  userId: string;
  prompt: string;
  /** Model id from models.ts. Null for a session made before models were stored. */
  model: string | null;
  /** The model is paid with the user's own API key. */
  ownKey?: boolean;
  /** owner/name the run works on, or null for a session without a repository. */
  repoFullName: string | null;
  /** The session's pull request, once a run opened it. Later runs push to the same branch. */
  prUrl: string | null;
  /** Stores the pull request a run opened on the session. */
  setPrUrl?: (url: string) => Promise<void>;
  plugins: Array<ResolvedPlugin>;
  /** Bundle of the session's unapproved commits. The run starts from them instead of the pushed branch. */
  pending?: Uint8Array | null;
  /** The session's mid-run checkpoint of uncommitted work. Present for runs with a repository and the R2 bucket. */
  checkpoint?: CheckpointStore;
  /** Stores the run's commits as the session's publish, waiting for approval. Absent without the R2 bucket. */
  savePublish?: (draft: PublishDraft) => Promise<Publish>;
  /** Stores a GitHub action the agent proposed, pending the user's approval. Absent without a repository. */
  proposeAction?: (draft: ActionDraft) => Promise<Proposal>;
  /** Files the user attached to this message, with their bytes. */
  attachments?: Array<AttachmentFile>;
  /**
   * Present when Push App is enabled and core calls are configured. Bound to the session user.
   * READ tools run immediately. Writes need `context.approvalId` or they fail with APPROVAL_REQUIRED.
   * Not connected to the coding agent (agent.ts does not read it). Before anyone connects it, the privacy policy and the
   * agreement for own API keys must change: both say that Code sends no other Push data to an AI company.
   */
  callTool?: (name: string, args: JsonObject, context?: ToolCallContext) => Promise<Json>;
}

/** A stored proposal (created false: it repeated a pending action), or the code of why it was refused. */
export type Proposal = { action: Action; created: boolean } | { refused: string };

/** An approved publish to push. */
export interface PublishJob {
  sessionId: string;
  userId: string;
  publish: Publish;
  bundle: Uint8Array;
  /** The session's pull request, when an earlier publish opened it. */
  prUrl: string | null;
}

/** What an approved publish became. */
export interface PublishResult {
  /** The pull request, or null without a base branch. */
  prUrl: string | null;
  publishedAs: PublishedAs;
}

export interface AgentRunner {
  run(input: RunInput, emit: (event: RunnerEvent) => Promise<void>, signal: AbortSignal): Promise<RunOutcome>;
  /** Pushes the publish's commits to its branch and opens the pull request. */
  publish?(job: PublishJob, signal: AbortSignal): Promise<PublishResult>;
  /** The container tried to reach a host the allowlist refuses. Dropped when no run is active. */
  networkBlocked?(host: string): Promise<void>;
  /** The key proxy saw a model call of the run `runId` answered, or refused with 402. */
  modelAnswer?(runId: string, answered: boolean): void;
  /** Ends the running run on the user's own key with this code. Dropped when none is running, or another than `runId`. */
  endOwnRun?(code: string, why?: { runId?: string; retryAfterSec?: number | null }): void;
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
