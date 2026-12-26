/**
 * core-api calls around one run, signed as the session user (services/core-api/src/routes/code-runs.ts).
 * Only over the private CORE binding: the public gateway refuses /api/v1/internal/*, and these
 * answers carry a model key and a repository token that must not cross it.
 */

import { checkedKinds } from "../../../packages/contracts/src/sensitive-kinds.ts";
import type { SensitiveKind } from "../../../packages/contracts/src/sensitive-numbers.ts";
import { isNotRead } from "../../../packages/contracts/src/upload-messages.ts";
import type { NotRead } from "../../../packages/contracts/src/upload-messages.ts";
import { errorForLog } from "./error-log.ts";
import { HttpError, base64Of, isJsonObject } from "./http.ts";
import type { Json, JsonObject } from "./http.ts";
import { sendCore } from "./core-call.ts";
import type { Instance } from "./sandbox.ts";
import type { ToolEnv } from "./session-values.ts";

/** A run's credit reservation. Its model key comes after, from CoreRuns.key. */
export interface RunGrant {
  /** GitHub App installation token for the session's repository. Null when the session has none. */
  githubToken: string | null;
  /** The plan's Code limit is used up, so this run takes purchased credits. */
  purchasedCredits?: boolean;
  /** How long each step of core's start took, in ms (core-api code-runs.ts timingMs). Null when core sent none. */
  timing?: JsonObject | null;
}

export interface RunUsage {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

/** Whose GitHub token pushes a publish: the user's (they authorized the app) or the app installation's. */
export type PublishedAs = "user" | "app";

interface PushGrant {
  token: string;
  as: PublishedAs;
}

export interface PullRequestDraft {
  head: string;
  base: string;
  title: string;
  body: string;
}

/** A run whose container was lost through our fault; `changes` when it had saved changes to approve. */
export interface LostRun {
  changes: boolean;
}

export interface CoreRuns {
  /** Reserves the run's credits (and mints the repository token). A refusal throws before any container work. */
  start(input: { runId: string; sessionId: string; model: string; repoFullName: string | null; ownKey: boolean; instance: Instance }): Promise<RunGrant>;
  /**
   * The run's OpenRouter key, capped at its reservation. Revoked when the run settles. Core issues one per
   * run and answers 409 to a second call. A failure has already released the reservation.
   */
  key(runId: string): Promise<string>;
  /**
   * `instance` is the container size the run used; core prices its time by it. `waive` asks core to
   * make a run that ended without a reply free (up to the daily limit); false sends no such field.
   * `keyRefused`: the company refused the user's own key, so core uses it no more until the user saves one.
   * `providerRefused`: OpenRouter refused the run's model calls with 402 and none was answered, so the run is free.
   */
  settle(runId: string, usage: RunUsage, instance: Instance, waive?: boolean, keyRefused?: boolean, providerRefused?: boolean, lost?: LostRun): Promise<boolean>;
  /** Whether the run left changes the person can open and approve. Saying so again changes nothing. */
  changes(runId: string, ready: boolean): Promise<void>;
  /**
   * Nobody runs the session's latest run any more, or the person stopped it (`stopped`). `free`: it costs nothing.
   * `changes`: it left something to approve.
   */
  lost(sessionId: string, stopped: boolean): Promise<{ free: boolean; changes: boolean }>;
  openPullRequest(runId: string, draft: PullRequestDraft): Promise<string>;
  /** A fresh repository token for pushing an approved publish of this run, and whose it is. */
  pushToken(runId: string): Promise<PushGrant>;
}

const BASE = "/api/v1/internal/code-runs";

function stringOf(value: Json | undefined): string {
  return typeof value === "string" ? value : "";
}

/** The numbers of core's step timing, nothing else from it. */
function stepsOf(value: Json | undefined): JsonObject | null {
  if (!isJsonObject(value)) {return null;}
  return Object.fromEntries(Object.entries(value).filter(([, ms]) => typeof ms === "number" && Number.isFinite(ms)));
}

async function postCore(tools: ToolEnv, userId: string, path: string, body: JsonObject): Promise<JsonObject> {
  const secret = tools.secret.trim();
  const binding = tools.binding;
  if (!secret || !binding) {throw new HttpError(503, "NOT_CONFIGURED", "code runs need the CORE binding");}
  const answer = await sendCore(
    { secret, binding, nowMs: tools.nowMs(), userId },
    { method: "POST", path, query: "", body: new TextEncoder().encode(JSON.stringify(body)), idempotencyKey: "" },
  );
  return isJsonObject(answer) ? answer : {};
}

/** The user's own API key for one model call of a run, counted by core. Only over the CORE binding, and never kept. */
export async function ownRunKey(tools: ToolEnv, userId: string, runId: string): Promise<string> {
  const key = stringOf((await postCore(tools, userId, `${BASE}/${runId}/own-key`, {})).key);
  if (!key) {throw new HttpError(502, "RUN_START_FAILED", "core did not answer the key");}
  return key;
}

export interface PdfCheck {
  readable: boolean;
  /** At least one page is a picture of text. */
  scannedPage: boolean;
  /** The text to keep instead of the file, its numbers masked: with a sensitive number or a file inside, else null. */
  maskedText: string | null;
  kinds: Array<SensitiveKind>;
  /** Why the file was not read whole; null when it was. */
  notRead: NotRead | null;
}

/** What an attached PDF holds, read on Push's own server. No answer is a 503, so nothing unchecked is attached. */
export async function checkPdf(tools: ToolEnv, userId: string, pdf: Uint8Array): Promise<PdfCheck> {
  let answer: JsonObject = {};
  try {
    answer = await postCore(tools, userId, "/api/v1/internal/pdf-check", { pdf: base64Of(pdf) });
  } catch (error) {
    console.error(`pdf check failed: ${errorForLog(error)}`);
  }
  if (typeof answer.readable !== "boolean" || typeof answer.scannedPage !== "boolean") {
    throw new HttpError(503, "TEMPORARILY_UNAVAILABLE", "the PDF could not be checked right now", { retryAfterSec: 5 });
  }
  const maskedText = typeof answer.text === "string" ? answer.text : null;
  const kinds = checkedKinds(answer.kinds, maskedText !== null && answer.holdsFiles !== true);
  return { readable: answer.readable, scannedPage: answer.scannedPage, maskedText, kinds, notRead: isNotRead(answer.notRead) ? answer.notRead : null };
}

export interface PictureCheck {
  state: "CLEAN" | "MASKED" | "NUMBER" | "UNREADABLE";
  kinds: Array<SensitiveKind>;
  /** The painted PNG, with MASKED. */
  image: Uint8Array | null;
}

/** What an attached picture shows, read on Push's own server. No answer is a 503, so nothing unchecked is attached. */
export async function checkPicture(tools: ToolEnv, userId: string, picture: Uint8Array): Promise<PictureCheck> {
  let answer: JsonObject = {};
  try {
    answer = await postCore(tools, userId, "/api/v1/internal/picture-mask", { picture: base64Of(picture) });
  } catch (error) {
    console.error(`picture check failed: ${errorForLog(error)}`);
  }
  const { state } = answer;
  const image = state === "MASKED" && typeof answer.image === "string" ? Uint8Array.from(atob(answer.image), (char) => char.charCodeAt(0)) : null;
  if ((state !== "CLEAN" && state !== "MASKED" && state !== "NUMBER" && state !== "UNREADABLE") || (state === "MASKED" && !image)) {
    throw new HttpError(503, "TEMPORARILY_UNAVAILABLE", "the picture could not be checked right now", { retryAfterSec: 5 });
  }
  return { state, image, kinds: checkedKinds(answer.kinds, false) };
}

/** What a push is about: how a run ended, or an action waiting for approval. */
export interface CodePush {
  sessionId: string;
  runId: string;
  outcome: "done" | "failed" | "stopped" | "action";
  actionId?: string;
  actionType?: string;
}

/** Asks core to push the session owner's phone (core decides the copy, the setting and the devices). */
export async function notifyCode(tools: ToolEnv, userId: string, push: CodePush): Promise<void> {
  await postCore(tools, userId, "/api/v1/internal/notifications/code", { userId, ...push });
}

/** The published project core files as a career evidence draft and, in a bot thread, a card. */
export interface PublishedProject {
  sessionId: string;
  publishId: string;
  repo: string;
  prUrl: string | null;
  title: string;
  summary: string;
  files: Array<string>;
}

/** Tells core a publish is live. Fire and forget: a failure never fails the approve. */
export async function notifyPublished(tools: ToolEnv, userId: string, project: PublishedProject): Promise<void> {
  await postCore(tools, userId, `/api/v1/internal/code-sessions/${project.sessionId}/published`, { userId, ...project });
}

export function coreRuns(tools: ToolEnv, userId: string): CoreRuns {
  const post = (path: string, body: JsonObject): Promise<JsonObject> => postCore(tools, userId, path, body);
  return {
    async start(input) {
      const answer = await post(BASE, {
        runId: input.runId, sessionId: input.sessionId, model: input.model, repoFullName: input.repoFullName, ownKey: input.ownKey, instance: input.instance,
      });
      const githubToken = stringOf(answer.githubToken) || null;
      if (input.repoFullName && !githubToken) {throw new HttpError(502, "RUN_START_FAILED", "core did not issue a repository token");}
      return { githubToken, purchasedCredits: answer.purchasedCredits === true, timing: stepsOf(answer.timingMs) };
    },
    async key(runId) {
      const answer = await post(`${BASE}/${runId}/key`, {});
      const key = stringOf(answer.openrouterKey);
      if (!key) {throw new HttpError(502, "RUN_START_FAILED", "core did not issue a run key");}
      return key;
    },
    async settle(runId, usage, instance, waive = false, keyRefused = false, providerRefused = false, lost) {
      const body: JsonObject = { usage: { ...usage }, instance };
      if (waive) {body.waive = true;}
      if (keyRefused) {body.keyRefused = true;}
      if (providerRefused) {body.providerRefused = true;}
      if (lost) {
        body.lost = true;
        if (lost.changes) {body.changes = true;}
      }
      return (await post(`${BASE}/${runId}/settle`, body)).lostFree === true;
    },
    async changes(runId, ready) {
      await post(`${BASE}/${runId}/changes`, { ready });
    },
    async lost(sessionId, stopped) {
      const answer = await post(`${BASE}/lost`, { sessionId, stopped });
      return { free: answer.free === true, changes: answer.changes === true };
    },
    async openPullRequest(runId, draft) {
      const answer = await post(`${BASE}/${runId}/pull-request`, { ...draft });
      const url = stringOf(answer.url);
      if (!url.startsWith("https://github.com/")) {throw new HttpError(502, "GITHUB_API_ERROR", "could not open the pull request");}
      return url;
    },
    async pushToken(runId) {
      const answer = await post(`${BASE}/${runId}/push-token`, {});
      const token = stringOf(answer.githubToken);
      if (!token) {throw new HttpError(502, "GITHUB_API_ERROR", "core did not issue a repository token");}
      return { token, as: answer.as === "user" ? "user" : "app" };
    },
  };
}
