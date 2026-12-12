/**
 * Postgres store for the `code` schema. The worker and the Durable Object
 * each open a Neon client. Events for one session are written by one DO,
 * so the seq subquery does not race with another writer.
 */

import { isJsonObject } from "./http.ts";
import type { Json, JsonObject } from "./http.ts";
import type {
  CodeEvent, CodeMessage, EventKind, MessageRole, NewSession, PluginInstall, Session, SessionStatus, SessionStore,
} from "./types.ts";

export interface Sql {
  query(text: string, params?: Array<unknown>): Promise<Array<JsonObject>>;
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

const strOrNull = (row: JsonObject, key: string): string | null => {
  const value = row[key];
  if (value === null || value === undefined || value === "") {return null;}
  return typeof value === "string" ? value : null;
};

function statusOf(value: Json): SessionStatus {
  if (value === "idle" || value === "running" || value === "waiting_input" || value === "completed" || value === "failed") {return value;}
  return "failed";
}

function roleOf(value: Json): MessageRole {
  if (value === "user" || value === "assistant" || value === "system") {return value;}
  return "system";
}

function kindOf(value: Json): EventKind {
  if (value === "token" || value === "status" || value === "tool" || value === "diff" || value === "done" || value === "error" || value === "cancelled") {return value;}
  return "error";
}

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
    idempotencyKey: strOrNull(row, "idempotency_key"),
    createdAt: str(row, "created_at"),
    updatedAt: str(row, "updated_at"),
  };
}

function installOf(row: JsonObject): PluginInstall {
  return {
    userId: str(row, "user_id"),
    pluginId: str(row, "plugin_id"),
    enabled: row.enabled === true || row.enabled === "t" || row.enabled === "true",
    version: str(row, "version"),
    config: objectOf(row.config),
    createdAt: str(row, "created_at"),
    updatedAt: str(row, "updated_at"),
  };
}

export function postgresStore(sql: Sql): SessionStore {
  const q = (textSql: string, params: Array<unknown> = []): Promise<Array<JsonObject>> => sql.query(textSql, params);

  return {
    async insertSession(row: NewSession): Promise<Session | null> {
      const rows = await q(
        `INSERT INTO code.code_sessions
           (id, owner_user_id, title, status, repo_full_name, pr_url, conversation_id, approval_id, idempotency_key, created_at, updated_at)
         VALUES ($1,$2,$3,'idle',$4,NULL,$5,$6,$7,$8,$8)
         ON CONFLICT (owner_user_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
         RETURNING id, owner_user_id, title, status, repo_full_name, pr_url, conversation_id, approval_id, idempotency_key, created_at, updated_at`,
        [row.id, row.ownerUserId, row.title, row.repoFullName, row.conversationId, row.approvalId, row.idempotencyKey, row.at],
      );
      return rows[0] ? sessionOf(rows[0]) : null;
    },
    async findByIdempotency(userId: string, idempotencyKey: string): Promise<Session | null> {
      const rows = await q(
        `SELECT id, owner_user_id, title, status, repo_full_name, pr_url, conversation_id, approval_id, idempotency_key, created_at, updated_at
         FROM code.code_sessions WHERE owner_user_id = $1 AND idempotency_key = $2`,
        [userId, idempotencyKey],
      );
      return rows[0] ? sessionOf(rows[0]) : null;
    },
    async listSessions(userId: string, limit: number): Promise<Array<Session>> {
      const rows = await q(
        `SELECT id, owner_user_id, title, status, repo_full_name, pr_url, conversation_id, approval_id, idempotency_key, created_at, updated_at
         FROM code.code_sessions WHERE owner_user_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`,
        [userId, limit],
      );
      return rows.map(sessionOf);
    },
    async getSession(id: string): Promise<Session | null> {
      const rows = await q(
        `SELECT id, owner_user_id, title, status, repo_full_name, pr_url, conversation_id, approval_id, idempotency_key, created_at, updated_at
         FROM code.code_sessions WHERE id = $1`,
        [id],
      );
      return rows[0] ? sessionOf(rows[0]) : null;
    },
    async setStatus(id: string, status: SessionStatus, at: string): Promise<void> {
      await q(`UPDATE code.code_sessions SET status = $2, updated_at = $3 WHERE id = $1`, [id, status, at]);
    },
    async addMessage(row: { id: string; sessionId: string; role: MessageRole; body: string; at: string }): Promise<CodeMessage> {
      await q(
        `INSERT INTO code.code_messages (id, session_id, role, body, created_at) VALUES ($1,$2,$3,$4,$5)`,
        [row.id, row.sessionId, row.role, row.body, row.at],
      );
      return { id: row.id, sessionId: row.sessionId, role: row.role, body: row.body, createdAt: row.at };
    },
    async listMessages(sessionId: string): Promise<Array<CodeMessage>> {
      const rows = await q(
        `SELECT id, session_id, role, body, created_at FROM code.code_messages WHERE session_id = $1 ORDER BY created_at, id`,
        [sessionId],
      );
      return rows.map((row) => ({
        id: String(row.id),
        sessionId: String(row.session_id),
        role: roleOf(row.role ?? null),
        body: String(row.body),
        createdAt: str(row, "created_at"),
      }));
    },
    async addEvent(row: { sessionId: string; kind: EventKind; payload: JsonObject; at: string }): Promise<CodeEvent> {
      const rows = await q(
        `INSERT INTO code.code_events (session_id, seq, kind, payload, created_at)
         VALUES ($1, (SELECT COALESCE(MAX(seq), 0) + 1 FROM code.code_events WHERE session_id = $1), $2, $3::jsonb, $4)
         RETURNING seq, created_at`,
        [row.sessionId, row.kind, JSON.stringify(row.payload), row.at],
      );
      const saved = rows[0];
      return {
        sessionId: row.sessionId,
        seq: Number(saved?.seq ?? 0),
        kind: row.kind,
        payload: row.payload,
        createdAt: saved ? str(saved, "created_at") : row.at,
      };
    },
    async eventsAfter(sessionId: string, seq: number): Promise<Array<CodeEvent>> {
      const rows = await q(
        `SELECT seq, kind, payload, created_at FROM code.code_events WHERE session_id = $1 AND seq > $2 ORDER BY seq`,
        [sessionId, seq],
      );
      return rows.map((row) => ({
        sessionId,
        seq: Number(row.seq),
        kind: kindOf(row.kind ?? null),
        payload: objectOf(row.payload),
        createdAt: str(row, "created_at"),
      }));
    },
    async listInstalls(userId: string): Promise<Array<PluginInstall>> {
      const rows = await q(
        `SELECT user_id, plugin_id, enabled, version, config, created_at, updated_at
         FROM code.plugin_installs WHERE user_id = $1`,
        [userId],
      );
      return rows.map(installOf);
    },
    async getInstall(userId: string, pluginId: string): Promise<PluginInstall | null> {
      const rows = await q(
        `SELECT user_id, plugin_id, enabled, version, config, created_at, updated_at
         FROM code.plugin_installs WHERE user_id = $1 AND plugin_id = $2`,
        [userId, pluginId],
      );
      return rows[0] ? installOf(rows[0]) : null;
    },
    async insertInstall(row): Promise<void> {
      await q(
        `INSERT INTO code.plugin_installs (user_id, plugin_id, enabled, version, config, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6,$6)
         ON CONFLICT (user_id, plugin_id) DO NOTHING`,
        [row.userId, row.pluginId, row.enabled, row.version, JSON.stringify(row.config), row.at],
      );
    },
    async setEnabled(userId, pluginId, enabled, at): Promise<boolean> {
      const rows = await q(
        `UPDATE code.plugin_installs SET enabled = $3, updated_at = $4 WHERE user_id = $1 AND plugin_id = $2 RETURNING plugin_id`,
        [userId, pluginId, enabled, at],
      );
      return rows.length > 0;
    },
    async removeInstall(userId, pluginId): Promise<void> {
      await q(`DELETE FROM code.plugin_installs WHERE user_id = $1 AND plugin_id = $2`, [userId, pluginId]);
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
