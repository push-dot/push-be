/**
 * Postgres store for the `code` schema. The worker and the Durable Object
 * each open a Neon client. Event seq is MAX+1 in one statement. Two
 * overlapping inserts can pick the same seq, so a unique violation is retried.
 * Default installs also skip a row when a dismissal exists, in the same statement.
 */

import { isJsonObject } from "./http.ts";
import type { Json, JsonObject } from "./http.ts";
import { mergeableOf } from "./actions.ts";
import type { KeySource } from "./models.ts";
import type { Action, ActionTarget } from "./actions.ts";
import type { Publish, PublishFile, PublishStatus } from "./publish.ts";
import type {
  AttachmentMeta, CodeEvent, CodeMessage, EventKind, EventPage, MessageRole, NewSession, PluginInstall, Session, SessionOutcome, SessionStatus, SessionStore,
} from "./types.ts";

export interface SqlStatement {
  text: string;
  params?: Array<unknown>;
}

export interface Sql {
  query(text: string, params?: Array<unknown>): Promise<Array<JsonObject>>;
  /** Runs every statement in one transaction, in order, and returns each statement's rows. */
  transaction(statements: Array<SqlStatement>): Promise<Array<Array<JsonObject>>>;
}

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

const str = (row: JsonObject, key: string): string => (typeof row[key] === "string" ? row[key] : "");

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

const time = (row: JsonObject, key: string): string => isoTimestamp(str(row, key));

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

function roleOf(value: Json): MessageRole {
  if (value === "user" || value === "assistant" || value === "system") {return value;}
  return "system";
}

function kindOf(value: Json): EventKind {
  if (value === "token" || value === "status" || value === "tool" || value === "diff" || value === "done" || value === "error" || value === "cancelled" || value === "publish_pending" || value === "action_pending") {return value;}
  return "error";
}

function uniqueViolation(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {return false;}
  return error.code === "23505";
}

const stringsOf = (value: Json | undefined): Array<string> =>
  arrayOf(value).filter((item): item is string => typeof item === "string");

function objectOf(value: Json | undefined): JsonObject {
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (isJsonObject(parsed)) {return parsed;}
    } catch { /* stored json was not an object */ }
    return {};
  }
  return isJsonObject(value) ? value : {};
}

function sessionOf(row: JsonObject): Session {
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

function publishOf(row: JsonObject): Publish {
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

function actionOf(row: JsonObject): Action {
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
  };
}

const jsonOrNull = (value: unknown): string | null => (value === null ? null : JSON.stringify(value));

function installOf(row: JsonObject): PluginInstall {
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

function attachmentOf(row: JsonObject): AttachmentMeta {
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

const ATTACHMENT_COLUMNS = "id, owner_user_id, session_id, message_id, name, media_type, kind, size_bytes, object_key, created_at";

export function postgresStore(sql: Sql): SessionStore {
  const q = (textSql: string, params: Array<unknown> = []): Promise<Array<JsonObject>> => sql.query(textSql, params);

  return {
    async insertSession(row: NewSession): Promise<Session | null> {
      const rows = await q(
        `INSERT INTO code.code_sessions
           (id, owner_user_id, title, status, repo_full_name, pr_url, conversation_id, approval_id, bot_id, model, key_source, idempotency_key, created_at, updated_at)
         VALUES ($1,$2,$3,'idle',$4,NULL,$5,$6,$7,$10,$11,$8,$9,$9)
         ON CONFLICT (owner_user_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
         RETURNING id, owner_user_id, title, status, repo_full_name, pr_url, conversation_id, approval_id, bot_id, model, key_source, idempotency_key, last_outcome, ended_at, created_at, updated_at`,
        [row.id, row.ownerUserId, row.title, row.repoFullName, row.conversationId, row.approvalId, row.botId, row.idempotencyKey, row.at, row.model, row.keySource ?? "CREDITS"],
      );
      return rows[0] ? sessionOf(rows[0]) : null;
    },
    async findByIdempotency(userId: string, idempotencyKey: string): Promise<Session | null> {
      const rows = await q(
        `SELECT id, owner_user_id, title, status, repo_full_name, pr_url, conversation_id, approval_id, bot_id, model, key_source, idempotency_key, last_outcome, ended_at, created_at, updated_at
         FROM code.code_sessions WHERE owner_user_id = $1 AND idempotency_key = $2`,
        [userId, idempotencyKey],
      );
      return rows[0] ? sessionOf(rows[0]) : null;
    },
    async listSessions(userId: string, limit: number): Promise<Array<Session>> {
      const rows = await q(
        `SELECT id, owner_user_id, title, status, repo_full_name, pr_url, conversation_id, approval_id, bot_id, model, key_source, idempotency_key, last_outcome, ended_at, created_at, updated_at
         FROM code.code_sessions WHERE owner_user_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`,
        [userId, limit],
      );
      return rows.map(sessionOf);
    },
    async getSession(id: string): Promise<Session | null> {
      const rows = await q(
        `SELECT id, owner_user_id, title, status, repo_full_name, pr_url, conversation_id, approval_id, bot_id, model, key_source, idempotency_key, last_outcome, ended_at, created_at, updated_at
         FROM code.code_sessions WHERE id = $1`,
        [id],
      );
      return rows[0] ? sessionOf(rows[0]) : null;
    },
    async usedOwnKey(id: string): Promise<boolean> {
      const rows = await q(`SELECT 1 FROM code_run_credits WHERE session_id = $1 AND own_key IS NOT NULL LIMIT 1`, [id]);
      return rows.length > 0;
    },
    async deleteSession(id: string): Promise<void> {
      await q(`DELETE FROM code.code_sessions WHERE id = $1`, [id]);
    },
    async setStatus(id: string, status: SessionStatus, at: string, outcome?: SessionOutcome | null): Promise<void> {
      if (outcome === undefined) {
        await q(`UPDATE code.code_sessions SET status = $2, updated_at = $3 WHERE id = $1`, [id, status, at]);
        return;
      }
      if (outcome === null) {
        await q(
          `UPDATE code.code_sessions SET status = $2, updated_at = $3, last_outcome = NULL, ended_at = NULL WHERE id = $1`,
          [id, status, at],
        );
        return;
      }
      await q(
        `UPDATE code.code_sessions SET status = $2, updated_at = $3, last_outcome = $4, ended_at = $3 WHERE id = $1`,
        [id, status, at, outcome],
      );
    },
    async runningCounts(userId: string, since: string): Promise<{ mine: number; total: number }> {
      const rows = await q(
        `SELECT count(*) FILTER (WHERE owner_user_id = $1) AS mine, count(*) AS total
           FROM code.code_sessions WHERE status = 'running' AND updated_at > $2`,
        [userId, since],
      );
      return { mine: Number(rows[0]?.mine ?? 0), total: Number(rows[0]?.total ?? 0) };
    },
    async acquireRunSlots(holder, userId, caps, ttlMs): Promise<"ok" | "user" | "service"> {
      const userScope = `code:user:${userId}`;
      const results = await sql.transaction([
        { text: "SELECT pg_advisory_xact_lock(hashtext('code:total'))" },
        {
          text: "DELETE FROM concurrency_slots WHERE scope IN ($1, 'code:total') AND expires_at <= now()",
          params: [userScope],
        },
        {
          text: `INSERT INTO concurrency_slots (scope, holder, expires_at)
                 SELECT s, $2, now() + ($5::int * interval '1 millisecond')
                 FROM unnest(ARRAY[$1, 'code:total']) AS s
                 WHERE (SELECT count(*) FROM concurrency_slots WHERE scope = $1) < $3
                   AND (SELECT count(*) FROM concurrency_slots WHERE scope = 'code:total') < $4
                 ON CONFLICT (scope, holder) DO UPDATE SET expires_at = EXCLUDED.expires_at
                 RETURNING scope`,
          params: [userScope, holder, caps.perUser, caps.total, ttlMs],
        },
        {
          text: "SELECT (SELECT count(*) FROM concurrency_slots WHERE scope = $1) AS mine",
          params: [userScope],
        },
      ]);
      if ((results[2]?.length ?? 0) > 0) {return "ok";}
      return Number(results[3]?.[0]?.mine ?? 0) >= caps.perUser ? "user" : "service";
    },
    async releaseRunSlots(holder, userId): Promise<void> {
      await q(
        "DELETE FROM concurrency_slots WHERE holder = $1 AND scope IN ($2, 'code:total')",
        [holder, `code:user:${userId}`],
      );
    },
    async setKeySource(id: string, keySource: KeySource, at: string): Promise<void> {
      await q(`UPDATE code.code_sessions SET key_source = $2, updated_at = $3 WHERE id = $1`, [id, keySource, at]);
    },
    async setModel(id: string, model: string, at: string): Promise<void> {
      await q(`UPDATE code.code_sessions SET model = $2, updated_at = $3 WHERE id = $1`, [id, model, at]);
    },
    async setPrUrl(id: string, prUrl: string, at: string): Promise<void> {
      await q(`UPDATE code.code_sessions SET pr_url = $2, updated_at = $3 WHERE id = $1`, [id, prUrl, at]);
    },
    async addMessage(row: { id: string; sessionId: string; role: MessageRole; body: string; at: string }): Promise<CodeMessage> {
      await q(
        `INSERT INTO code.code_messages (id, session_id, role, body, created_at) VALUES ($1,$2,$3,$4,$5)`,
        [row.id, row.sessionId, row.role, row.body, row.at],
      );
      return { id: row.id, sessionId: row.sessionId, role: row.role, body: row.body, createdAt: isoTimestamp(row.at) };
    },
    async listMessages(sessionId: string, limit?: number): Promise<Array<CodeMessage>> {
      const rows = limit === undefined
        ? await q(
          `SELECT id, session_id, role, body, created_at FROM code.code_messages WHERE session_id = $1 ORDER BY created_at, id`,
          [sessionId],
        )
        : await q(
          `SELECT id, session_id, role, body, created_at FROM (
             SELECT id, session_id, role, body, created_at FROM code.code_messages
             WHERE session_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2
           ) AS recent ORDER BY created_at, id`,
          [sessionId, limit],
        );
      return rows.map((row) => ({
        id: String(row.id),
        sessionId: String(row.session_id),
        role: roleOf(row.role ?? null),
        body: String(row.body),
        createdAt: time(row, "created_at"),
      }));
    },
    async maxEventSeq(sessionId: string): Promise<number> {
      const rows = await q(
        `SELECT COALESCE(MAX(seq), 0) AS seq FROM code.code_events WHERE session_id = $1`,
        [sessionId],
      );
      return Number(rows[0]?.seq ?? 0);
    },
    async addEvent(row: { sessionId: string; kind: EventKind; payload: JsonObject; at: string }): Promise<CodeEvent> {
      const statement = `INSERT INTO code.code_events (session_id, seq, kind, payload, created_at)
         VALUES ($1, (SELECT COALESCE(MAX(seq), 0) + 1 FROM code.code_events WHERE session_id = $1), $2, $3::jsonb, $4)
         RETURNING seq, created_at`;
      const params = [row.sessionId, row.kind, JSON.stringify(row.payload), row.at];
      let saved: CodeEvent | null = null;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          const rows = await q(statement, params);
          const rowSaved = rows[0];
          saved = {
            sessionId: row.sessionId,
            seq: Number(rowSaved?.seq ?? 0),
            kind: row.kind,
            payload: row.payload,
            createdAt: rowSaved ? time(rowSaved, "created_at") : isoTimestamp(row.at),
          };
          break;
        } catch (error) {
          if (!uniqueViolation(error) || attempt === 4) {throw error;}
        }
      }
      if (!saved) {throw new Error("event seq was not allocated");}
      return saved;
    },
    async eventsAfter(sessionId: string, seq: number, page?: EventPage): Promise<Array<CodeEvent>> {
      const rows = await q(
        `SELECT seq, kind, payload, created_at FROM code.code_events
         WHERE session_id = $1 AND seq > $2 AND ($3::bigint IS NULL OR seq < $3)
         ORDER BY seq
         LIMIT $4`,
        [sessionId, seq, page?.before ?? null, page?.limit ?? null],
      );
      return rows.map((row) => ({
        sessionId,
        seq: Number(row.seq),
        kind: kindOf(row.kind ?? null),
        payload: objectOf(row.payload),
        createdAt: time(row, "created_at"),
      }));
    },
    async recentEvents(sessionId: string, limit: number): Promise<Array<CodeEvent>> {
      const rows = await q(
        `SELECT seq, kind, payload, created_at FROM (
           SELECT seq, kind, payload, created_at FROM code.code_events
           WHERE session_id = $1 ORDER BY seq DESC LIMIT $2
         ) AS recent ORDER BY seq`,
        [sessionId, limit],
      );
      return rows.map((row) => ({
        sessionId,
        seq: Number(row.seq),
        kind: kindOf(row.kind ?? null),
        payload: objectOf(row.payload),
        createdAt: time(row, "created_at"),
      }));
    },
    async insertAttachment(row): Promise<AttachmentMeta> {
      const rows = await q(
        `INSERT INTO code.code_attachments (id, owner_user_id, name, media_type, kind, size_bytes, object_key, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING ${ATTACHMENT_COLUMNS}`,
        [row.id, row.ownerUserId, row.name, row.mediaType, row.kind, row.sizeBytes, row.objectKey, row.at],
      );
      if (!rows[0]) {throw new Error("attachment insert returned no row");}
      return attachmentOf(rows[0]);
    },
    async attachmentUsage(userId): Promise<{ files: number; bytes: number }> {
      const rows = await q(
        `SELECT count(*)::int AS files, coalesce(sum(size_bytes), 0)::bigint AS bytes
         FROM code.code_attachments WHERE owner_user_id = $1`,
        [userId],
      );
      return { files: Number(rows[0]?.files ?? 0), bytes: Number(rows[0]?.bytes ?? 0) };
    },
    async deleteUnusedAttachments(userId, before): Promise<void> {
      await q(
        `DELETE FROM code.code_attachments WHERE owner_user_id = $1 AND message_id IS NULL AND created_at < $2`,
        [userId, before],
      );
    },
    async findAttachments(userId, ids): Promise<Array<AttachmentMeta>> {
      if (!ids.length) {return [];}
      const rows = await q(
        `SELECT ${ATTACHMENT_COLUMNS} FROM code.code_attachments WHERE owner_user_id = $1 AND id = ANY($2::uuid[])`,
        [userId, ids],
      );
      return rows.map(attachmentOf);
    },
    async bindAttachments(sessionId, messageId, ids): Promise<number> {
      if (!ids.length) {return 0;}
      const rows = await q(
        `UPDATE code.code_attachments SET session_id = $1, message_id = $2
         WHERE id = ANY($3::uuid[]) AND message_id IS NULL RETURNING id`,
        [sessionId, messageId, ids],
      );
      return rows.length;
    },
    async getAttachments(ids): Promise<Array<AttachmentMeta>> {
      if (!ids.length) {return [];}
      const rows = await q(`SELECT ${ATTACHMENT_COLUMNS} FROM code.code_attachments WHERE id = ANY($1::uuid[])`, [ids]);
      const byId = new Map(rows.map((row) => [str(row, "id"), attachmentOf(row)]));
      return ids.flatMap((id) => {
        const item = byId.get(id);
        return item ? [item] : [];
      });
    },
    async deleteStaleAttachments(before): Promise<void> {
      await q(`DELETE FROM code.code_attachments WHERE message_id IS NULL AND created_at < $1`, [before]);
    },
    async pendingPurges(limit): Promise<Array<string>> {
      const rows = await q(`SELECT object_key FROM code.code_attachment_purges ORDER BY created_at LIMIT $1`, [limit]);
      return rows.map((row) => str(row, "object_key"));
    },
    async clearPurges(keys): Promise<void> {
      if (!keys.length) {return;}
      await q(`DELETE FROM code.code_attachment_purges WHERE object_key = ANY($1::text[])`, [keys]);
    },
    async sessionAttachments(sessionId): Promise<Array<AttachmentMeta>> {
      const rows = await q(
        `SELECT ${ATTACHMENT_COLUMNS} FROM code.code_attachments WHERE session_id = $1 AND message_id IS NOT NULL
         ORDER BY created_at, id`,
        [sessionId],
      );
      return rows.map(attachmentOf);
    },
    async getPublish(sessionId): Promise<Publish | null> {
      const rows = await q(`SELECT * FROM code.code_publishes WHERE session_id = $1`, [sessionId]);
      return rows[0] ? publishOf(rows[0]) : null;
    },
    async putPublish(row): Promise<void> {
      await q(
        `INSERT INTO code.code_publishes (session_id, id, run_id, status, repo_full_name, branch, base_branch, commit_sha, title, summary,
           files, diff, diff_truncated, object_key, pr_url, error, idempotency_key, created_at, published_at, published_as)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, $14, $15, $16::jsonb, $17, $18, $19, $20)
         ON CONFLICT (session_id) DO UPDATE SET id = EXCLUDED.id, run_id = EXCLUDED.run_id, status = EXCLUDED.status,
           repo_full_name = EXCLUDED.repo_full_name, branch = EXCLUDED.branch, base_branch = EXCLUDED.base_branch,
           commit_sha = EXCLUDED.commit_sha, title = EXCLUDED.title, summary = EXCLUDED.summary, files = EXCLUDED.files,
           diff = EXCLUDED.diff, diff_truncated = EXCLUDED.diff_truncated, object_key = EXCLUDED.object_key,
           pr_url = EXCLUDED.pr_url, error = EXCLUDED.error, idempotency_key = EXCLUDED.idempotency_key,
           created_at = EXCLUDED.created_at, published_at = EXCLUDED.published_at, published_as = EXCLUDED.published_as`,
        [row.sessionId, row.id, row.runId, row.status, row.repo, row.branch, row.baseBranch, row.commitSha, row.title, row.summary,
          JSON.stringify(row.files), row.diff, row.diffTruncated, row.objectKey, row.prUrl, row.error ? JSON.stringify(row.error) : null,
          row.idempotencyKey, row.createdAt, row.publishedAt, row.publishedAs],
      );
    },
    async updatePublish(next, from): Promise<boolean> {
      const rows = await q(
        `UPDATE code.code_publishes SET status = $2, object_key = $3, pr_url = $4, error = $5::jsonb, idempotency_key = $6, published_at = $7, published_as = $9
          WHERE id = $1 AND status = ANY($8::text[]) RETURNING id`,
        [next.id, next.status, next.objectKey, next.prUrl, next.error ? JSON.stringify(next.error) : null, next.idempotencyKey, next.publishedAt, from, next.publishedAs],
      );
      return rows.length > 0;
    },
    async listActions(sessionId, status): Promise<Array<Action>> {
      const rows = status
        ? await q(`SELECT * FROM code.code_actions WHERE session_id = $1 AND status = $2 ORDER BY created_at DESC, id DESC`, [sessionId, status])
        : await q(`SELECT * FROM code.code_actions WHERE session_id = $1 ORDER BY created_at DESC, id DESC`, [sessionId]);
      return rows.map(actionOf);
    },
    async getAction(sessionId, id): Promise<Action | null> {
      const rows = await q(`SELECT * FROM code.code_actions WHERE session_id = $1 AND id = $2`, [sessionId, id]);
      return rows[0] ? actionOf(rows[0]) : null;
    },
    async insertAction(row): Promise<void> {
      await q(
        `INSERT INTO code.code_actions (id, session_id, type, status, repo_full_name, target, title, body, merge, result, acted_as, error,
           idempotency_key, created_at, decided_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9::jsonb, $10::jsonb, $11, $12::jsonb, $13, $14, $15)`,
        [row.id, row.sessionId, row.type, row.status, row.repo, JSON.stringify(row.target), row.title, row.body, jsonOrNull(row.merge),
          jsonOrNull(row.result), row.actedAs, jsonOrNull(row.error), row.idempotencyKey, row.createdAt, row.decidedAt],
      );
    },
    async updateAction(next, from): Promise<boolean> {
      const rows = await q(
        `UPDATE code.code_actions SET status = $2, result = $3::jsonb, acted_as = $4, error = $5::jsonb, idempotency_key = $6, decided_at = $7
          WHERE id = $1 AND status = ANY($8::text[]) RETURNING id`,
        [next.id, next.status, jsonOrNull(next.result), next.actedAs, jsonOrNull(next.error), next.idempotencyKey, next.decidedAt, from],
      );
      return rows.length > 0;
    },
    async listInstalls(userId: string): Promise<Array<PluginInstall>> {
      const rows = await q(
        `SELECT user_id, plugin_id, enabled, version, config, granted_permissions, created_at, updated_at
         FROM code.plugin_installs WHERE user_id = $1`,
        [userId],
      );
      return rows.map(installOf);
    },
    async getInstall(userId: string, pluginId: string): Promise<PluginInstall | null> {
      const rows = await q(
        `SELECT user_id, plugin_id, enabled, version, config, granted_permissions, created_at, updated_at
         FROM code.plugin_installs WHERE user_id = $1 AND plugin_id = $2`,
        [userId, pluginId],
      );
      return rows[0] ? installOf(rows[0]) : null;
    },
    async insertInstall(row): Promise<void> {
      await q(
        `INSERT INTO code.plugin_installs (user_id, plugin_id, enabled, version, config, granted_permissions, created_at, updated_at)
         SELECT $1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $7
         WHERE NOT EXISTS (
           SELECT 1 FROM code.plugin_dismissals WHERE user_id = $1 AND plugin_id = $2
         )
         ON CONFLICT (user_id, plugin_id) DO NOTHING`,
        [row.userId, row.pluginId, row.enabled, row.version, JSON.stringify(row.config), JSON.stringify(row.grantedPermissions), row.at],
      );
    },
    async updateInstall(userId, pluginId, version, config, grantedPermissions, at): Promise<boolean> {
      const rows = await q(
        `UPDATE code.plugin_installs SET version = $3, config = $4::jsonb, granted_permissions = $5::jsonb, updated_at = $6
         WHERE user_id = $1 AND plugin_id = $2 RETURNING plugin_id`,
        [userId, pluginId, version, JSON.stringify(config), JSON.stringify(grantedPermissions), at],
      );
      return rows.length > 0;
    },
    async setEnabled(userId, pluginId, enabled, at, grantedPermissions): Promise<boolean> {
      const rows = grantedPermissions === undefined
        ? await q(
          `UPDATE code.plugin_installs SET enabled = $3, updated_at = $4 WHERE user_id = $1 AND plugin_id = $2 RETURNING plugin_id`,
          [userId, pluginId, enabled, at],
        )
        : await q(
          `UPDATE code.plugin_installs SET enabled = $3, granted_permissions = $5::jsonb, updated_at = $4 WHERE user_id = $1 AND plugin_id = $2 RETURNING plugin_id`,
          [userId, pluginId, enabled, at, JSON.stringify(grantedPermissions)],
        );
      return rows.length > 0;
    },
    async removeInstall(userId, pluginId): Promise<void> {
      await q(`DELETE FROM code.plugin_installs WHERE user_id = $1 AND plugin_id = $2`, [userId, pluginId]);
    },
    async recordInstallEvent(event): Promise<void> {
      await q(
        `INSERT INTO code.plugin_install_events
           (user_id, plugin_id, action, from_version, to_version, from_permissions, to_permissions, created_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)`,
        [event.userId, event.pluginId, event.action, event.fromVersion, event.toVersion,
          jsonOrNull(event.fromPermissions), jsonOrNull(event.toPermissions), event.at],
      );
    },
    async listDismissals(userId): Promise<Array<string>> {
      const rows = await q(`SELECT plugin_id FROM code.plugin_dismissals WHERE user_id = $1`, [userId]);
      return rows.map((row) => String(row.plugin_id));
    },
    async dismiss(userId, pluginId, at): Promise<void> {
      await q(
        `INSERT INTO code.plugin_dismissals (user_id, plugin_id, created_at) VALUES ($1,$2,$3)
         ON CONFLICT (user_id, plugin_id) DO NOTHING`,
        [userId, pluginId, at],
      );
    },
    async undismiss(userId, pluginId): Promise<void> {
      await q(`DELETE FROM code.plugin_dismissals WHERE user_id = $1 AND plugin_id = $2`, [userId, pluginId]);
    },
  };
}
