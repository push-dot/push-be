import { HttpError } from "./http.ts";
import type { JsonObject } from "./http.ts";
import { notifyCode } from "./core-runs.ts";
import type { CodePush } from "./core-runs.ts";
import type { ToolEnv } from "./session-values.ts";
import type { EventKind, SessionStore } from "./types.ts";

/** What a push needs of the session's runtime. */
export interface PushDeps {
  store: SessionStore;
  tools: ToolEnv;
  waitUntil: ((promise: Promise<unknown>) => void) | undefined;
}

/** The phone push for an event, or null: only a finished change, a stop, a failure and a waiting action are news. */
function pushOf(runId: string | undefined, sessionId: string, kind: EventKind, payload: JsonObject): CodePush | null {
  const base = { sessionId, runId: runId ?? crypto.randomUUID() };
  if (kind === "done") {return typeof payload.publishId === "string" && payload.publishId ? { ...base, outcome: "done" } : null;}
  if (kind === "error") {return { ...base, outcome: "failed" };}
  if (kind === "cancelled") {return { ...base, outcome: "stopped" };}
  if (kind === "action_pending" && typeof payload.actionId === "string" && typeof payload.actionType === "string") {
    return { ...base, outcome: "action", actionId: payload.actionId, actionType: payload.actionType };
  }
  return null;
}

/** Fire and forget: never delays or fails the run. The app hides a push itself while it shows the session. */
export function pushFor(deps: PushDeps, runId: string | undefined, sessionId: string, kind: EventKind, payload: JsonObject): void {
  const push = pushOf(runId, sessionId, kind, payload);
  if (!push) {return;}
  const task = (async (): Promise<void> => {
    const session = await deps.store.getSession(sessionId);
    if (!session) {
      console.info(JSON.stringify({ event: "code_push_decision", sessionId, outcome: push.outcome, result: "no_session" }));
      return;
    }
    await notifyCode(deps.tools,session.ownerUserId, push);
    console.info(JSON.stringify({ event: "code_push_decision", sessionId, outcome: push.outcome, result: "sent" }));
  })().catch((error: unknown) => {
    console.error(`code push failed: ${error instanceof HttpError ? error.code : "error"}`);
    console.info(JSON.stringify({ event: "code_push_decision", sessionId, outcome: push.outcome, result: "failed", error: error instanceof HttpError ? error.code : "error" }));
  });
  deps.waitUntil?.(task);
}
