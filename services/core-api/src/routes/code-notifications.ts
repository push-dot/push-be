/**
 * POST /api/v1/internal/notifications/code: code-api tells the session owner's phone how a Code run ended,
 * or that an action waits for approval. Signed as the session user like the other code-api calls.
 * Only push-bot devices get it (Code exists only there); notify_ai_done is the one switch for it.
 */

import { one } from "../db.ts";
import { HttpError, asBool, data, fieldError, requireUuid } from "../http.ts";
import type { JsonObject } from "../json.ts";
import { sendNotification } from "../push/notify.ts";
import type { Notice } from "../push/notify.ts";
import type { Ctx } from "../types.ts";
import { CLAIM, claimedSend } from "./notification-briefing.ts";
import { readObject } from "./recruiting-shared.ts";

export const CODE_NOTIFICATION = "/api/v1/internal/notifications/code";

const OUTCOMES = ["done", "failed", "stopped", "action"] as const;
type CodeOutcome = typeof OUTCOMES[number];

// The object after the title is the thing to look at, with its own particle (을/를).
const ACTION_WORDS = new Map([["merge", "머지를"], ["issue", "이슈 만들기를"], ["comment", "댓글을"]]);

const SESSION = `SELECT s.title, COALESCE(us.notify_ai_done, true) AS allowed
  FROM code.code_sessions s LEFT JOIN user_settings us ON us.user_id = s.owner_user_id
  WHERE s.id = $1 AND s.owner_user_id = $2`;

const outcomeOf = (value: unknown): CodeOutcome => {
  const found = OUTCOMES.find((outcome) => outcome === value);
  if (!found) {throw fieldError("outcome", "must be done, failed, stopped or action");}
  return found;
};

/** The words of one push. `title` is the session title; an empty one is 코드 작업 / Code task. */
const codeCopy = (outcome: CodeOutcome, title: string, actionType = "") => {
  const name = { ko: title || "코드 작업", en: title || "Code task" };
  if (outcome === "done") {
    return {
      title: { ko: "코드 작업이 끝났어요", en: "Code is done" },
      body: { ko: `${name.ko} · 바뀐 내용을 확인하고 올려 주세요`, en: `${name.en} · Review the changes and publish them` },
    };
  }
  if (outcome === "action") {
    const review = actionType === "merge" ? "Review the merge" : actionType === "issue" ? "Review the new issue" : "Review the comment";
    return {
      title: { ko: "승인할 작업이 있어요", en: "Code needs your approval" },
      body: { ko: `${name.ko} · ${ACTION_WORDS.get(actionType)} 확인해 주세요`, en: `${name.en} · ${review}` },
    };
  }
  return {
    title: { ko: "코드 작업이 멈췄어요", en: "Code stopped" },
    body: { ko: `${name.ko} · 무엇이 멈췄는지 확인해 주세요`, en: `${name.en} · See what stopped it` },
  };
};

const recordCodeNotification = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  const userId = requireUuid(String(body.userId ?? ""), "userId");
  if (userId !== ctx.user.id) {throw new HttpError(403, "FORBIDDEN", "not your session");}
  const sessionId = requireUuid(String(body.sessionId ?? ""), "sessionId");
  const runId = requireUuid(String(body.runId ?? ""), "runId");
  const outcome = outcomeOf(body.outcome);
  let actionId = "";
  let actionType = "";
  if (outcome === "action") {
    actionId = requireUuid(String(body.actionId ?? ""), "actionId");
    actionType = String(body.actionType ?? "");
    if (!ACTION_WORDS.has(actionType)) {throw fieldError("actionType", "must be merge, issue or comment");}
  }
  const row = await one(ctx.deps.query, SESSION, [sessionId, userId]);
  if (!row || !asBool(row.allowed)) {return data(201, { id: null }, ctx.rid);}
  const name = String(row.title ?? "").trim();
  const key = outcome === "action" ? `code-action:${actionId}` : `code-${outcome}:${runId}`;
  const code: JsonObject = outcome === "action" ? { outcome, actionId, actionType } : { outcome };
  const copy = codeCopy(outcome, name, actionType);
  const notice: Notice = {
    userId, type: "AI_DONE", source: "bot", app: "push-bot", title: copy.title, body: copy.body,
    target: { kind: "code_session", id: sessionId, url: `/code/${sessionId}`, code },
  };
  const id = await claimedSend(ctx, async (scoped) => {
    const claim = await one(scoped.deps.query, CLAIM, [key, ctx.now.toISOString()]);
    return claim ? sendNotification(scoped, notice) : null;
  });
  return data(201, { id }, ctx.rid);
};

export const dispatchCodeNotification = async (ctx: Ctx, path: string): Promise<Response | null> =>
  ctx.request.method === "POST" && path === CODE_NOTIFICATION ? recordCodeNotification(ctx) : null;
