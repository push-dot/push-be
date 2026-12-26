import { isJsonObject } from "./http.ts";
import type { Json, JsonObject } from "./http.ts";
import { mergeableOf } from "./actions.ts";
import type { Action, ActionTarget } from "./actions.ts";
import type { Publish, PublishFile, PublishStatus } from "./publish.ts";
import type { AttachmentMeta, EventKind, MessageRole, PluginInstall, Session, SessionOutcome, SessionStatus } from "./types.ts";
import { errorForLog } from "./error-log.ts";

export function rowsOf(value: unknown): Array<JsonObject> {
  if (!Array.isArray(value)) {return [];}
  const rows: Array<JsonObject> = [];
  for (const item of value) {
    const json = toJson(item);
    if (isJsonObject(json)) {rows.push(json);}
  }
  return rows;
}

function toJson(value: unknown): Json {
  if (value instanceof Date) {return value.toISOString();}
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {return value;}
  if (Array.isArray(value)) {return value.map(toJson);}
  if (typeof value === "object") {
    const out: JsonObject = {};
    for (const [key, item] of Object.entries(value)) {out[key] = toJson(item);}
    return out;
  }
  return null;
}

export const str = (row: JsonObject, key: string): string => (typeof row[key] === "string" ? row[key] : "");

/** Neon HTTP timestamps look like `2026-12-13 11:08:35.577+00`. Callers get ISO 8601 UTC. */
export function isoTimestamp(value: string): string {
  const trimmed = value.trim();
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}(?::?\d{2})?)?$/i.exec(trimmed);
  if (!match) {return trimmed;}
  const date = match[1] ?? "";
  const time = match[2] ?? "";
  const fraction = match[3] ?? "";
  let zone = match[4] ?? "Z";
  if (zone.toUpperCase() === "Z") {zone = "Z";}
  else if (/^[+-]\d{2}$/.test(zone)) {zone = `${zone}:00`;}
  else if (/^[+-]\d{4}$/.test(zone)) {zone = `${zone.slice(0, 3)}:${zone.slice(3)}`;}
  const parsed = Date.parse(`${date}T${time}${fraction}${zone}`);
  if (Number.isNaN(parsed)) {return trimmed;}
  return new Date(parsed).toISOString();
}

export const time = (row: JsonObject, key: string): string => isoTimestamp(str(row, key));

const strOrNull = (row: JsonObject, key: string): string | null => {
  const value = row[key];
  if (value === null || value === undefined || value === "") {return null;}
  return typeof value === "string" ? value : null;
};

function statusOf(value: Json): SessionStatus {
  if (value === "idle" || value === "running" || value === "waiting_input" || value === "completed" || value === "failed") {return value;}
  return "failed";
}

function outcomeOf(value: Json | undefined): SessionOutcome | null {
  if (value === "succeeded" || value === "interrupted" || value === "cancelled" || value === "failed") {return value;}
  return null;
}

export function roleOf(value: Json): MessageRole {
  if (value === "user" || value === "assistant" || value === "system") {return value;}
  return "system";
}

export function kindOf(value: Json): EventKind {
  if (value === "token" || value === "status" || value === "tool" || value === "diff" || value === "done" || value === "error" || value === "cancelled" || value === "publish_pending" || value === "action_pending") {return value;}
  return "error";
}

const stringsOf = (value: Json | undefined): Array<string> =>
  arrayOf(value).filter((item): item is string => typeof item === "string");

export function objectOf(value: Json | undefined): JsonObject {
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (isJsonObject(parsed)) {return parsed;}
    } catch (error) {
      console.error(`stored json not read: ${errorForLog(error)}`);
    }
    return {};
  }
  return isJsonObject(value) ? value : {};
}

export function sessionOf(row: JsonObject): Session {
  return {
    id: str(row, "id"),
    ownerUserId: str(row, "owner_user_id"),
    title: str(row, "title"),
    status: statusOf(row.status ?? null),
    repoFullName: strOrNull(row, "repo_full_name"),
    prUrl: strOrNull(row, "pr_url"),
    conversationId: strOrNull(row, "conversation_id"),
    approvalId: strOrNull(row, "approval_id"),
    botId: strOrNull(row, "bot_id"),
    model: strOrNull(row, "model"),
    keySource: row.key_source === "OWN_KEY" ? "OWN_KEY" : "CREDITS",
    idempotencyKey: strOrNull(row, "idempotency_key"),
    outcome: outcomeOf(row.last_outcome),
    endedAt: strOrNull(row, "ended_at") ? time(row, "ended_at") : null,
    createdAt: time(row, "created_at"),
    updatedAt: time(row, "updated_at"),
  };
}

function arrayOf(value: Json | undefined): Array<Json> {
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? rowsOf(parsed) : [];
    } catch { return []; }
  }
  return Array.isArray(value) ? value : [];
}

function publishStatusOf(value: Json | undefined): PublishStatus {
  if (value === "PENDING" || value === "PUBLISHED" || value === "DISCARDED" || value === "FAILED") {return value;}
  return "FAILED";
}

function publishFileOf(value: Json): PublishFile | null {
  if (!isJsonObject(value) || typeof value.path !== "string") {return null;}
  const status = value.status === "added" || value.status === "deleted" || value.status === "renamed" ? value.status : "modified";
  return { path: value.path, status, added: Number(value.added) || 0, removed: Number(value.removed) || 0 };
}

export function publishOf(row: JsonObject): Publish {
  const error = row.error === null || row.error === undefined ? null : objectOf(row.error);
  return {
    id: str(row, "id"),
    sessionId: str(row, "session_id"),
    runId: str(row, "run_id"),
    status: publishStatusOf(row.status),
    repo: str(row, "repo_full_name"),
    branch: str(row, "branch"),
    baseBranch: str(row, "base_branch"),
    commitSha: str(row, "commit_sha"),
    title: str(row, "title"),
    summary: str(row, "summary"),
    files: arrayOf(row.files).map(publishFileOf).filter((file): file is PublishFile => file !== null),
    diff: str(row, "diff"),
    diffTruncated: row.diff_truncated === true || row.diff_truncated === "t" || row.diff_truncated === "true",
    objectKey: strOrNull(row, "object_key"),
    prUrl: strOrNull(row, "pr_url"),
    publishedAs: row.published_as === "user" || row.published_as === "app" ? row.published_as : null,
    error: error ? { code: String(error.code ?? ""), message: String(error.message ?? "") } : null,
    idempotencyKey: strOrNull(row, "idempotency_key"),
    createdAt: time(row, "created_at"),
    publishedAt: strOrNull(row, "published_at") ? time(row, "published_at") : null,
  };
}

const int = (value: Json | undefined): number | null => (typeof value === "number" && Number.isSafeInteger(value) ? value : null);

export function actionOf(row: JsonObject): Action {
  const type = row.type === "merge" || row.type === "issue" ? row.type : "comment";
  const status = row.status === "PENDING" || row.status === "DONE" || row.status === "DISCARDED" ? row.status : "FAILED";
  const target = objectOf(row.target);
  const kind: ActionTarget["kind"] = target.kind === "pull_request" || target.kind === "issue" ? target.kind : "repo";
  const merge = row.merge === null || row.merge === undefined ? null : objectOf(row.merge);
  const result = row.result === null || row.result === undefined ? null : objectOf(row.result);
  const error = row.error === null || row.error === undefined ? null : objectOf(row.error);
  const pr = merge ? objectOf(merge.pr) : {};
  const checks = merge ? objectOf(merge.checks) : {};
  return {
    id: str(row, "id"),
    sessionId: str(row, "session_id"),
    type,
    status,
    repo: str(row, "repo_full_name"),
    target: { kind, number: int(target.number), url: typeof target.url === "string" ? target.url : null },
    title: strOrNull(row, "title"),
    body: typeof row.body === "string" ? row.body : null,
    merge: merge ? {
      pr: { number: int(pr.number) ?? 0, url: typeof pr.url === "string" ? pr.url : "" },
      method: "squash",
      mergeable: mergeableOf(merge.mergeable),
      checks: {
        state: checks.state === "success" || checks.state === "failure" || checks.state === "pending" ? checks.state : "none",
        passed: int(checks.passed) ?? 0, failed: int(checks.failed) ?? 0, pending: int(checks.pending) ?? 0,
      },
    } : null,
    result: result ? {
      url: typeof result.url === "string" ? result.url : "",
      number: int(result.number), sha: typeof result.sha === "string" ? result.sha : null, commentId: int(result.commentId),
    } : null,
    actedAs: row.acted_as === "user" || row.acted_as === "app" ? row.acted_as : null,
    error: error ? { code: String(error.code ?? ""), message: String(error.message ?? "") } : null,
    idempotencyKey: strOrNull(row, "idempotency_key"),
    createdAt: time(row, "created_at"),
    decidedAt: strOrNull(row, "decided_at") ? time(row, "decided_at") : null,
    triedAt: typeof row.tried_at === "string" ? row.tried_at : null,
  };
}

export const jsonOrNull = (value: unknown): string | null => (value === null ? null : JSON.stringify(value));

export function installOf(row: JsonObject): PluginInstall {
  return {
    userId: str(row, "user_id"),
    pluginId: str(row, "plugin_id"),
    enabled: row.enabled === true || row.enabled === "t" || row.enabled === "true",
    version: str(row, "version"),
    config: objectOf(row.config),
    grantedPermissions: stringsOf(row.granted_permissions),
    createdAt: time(row, "created_at"),
    updatedAt: time(row, "updated_at"),
  };
}

function attachmentKindOf(value: Json | undefined): AttachmentMeta["kind"] {
  return value === "image" || value === "pdf" ? value : "text";
}

export function attachmentOf(row: JsonObject): AttachmentMeta {
  return {
    id: str(row, "id"),
    ownerUserId: str(row, "owner_user_id"),
    sessionId: strOrNull(row, "session_id"),
    messageId: strOrNull(row, "message_id"),
    name: str(row, "name"),
    mediaType: str(row, "media_type"),
    kind: attachmentKindOf(row.kind),
    sizeBytes: Number(row.size_bytes),
    objectKey: str(row, "object_key"),
    createdAt: time(row, "created_at"),
  };
}
