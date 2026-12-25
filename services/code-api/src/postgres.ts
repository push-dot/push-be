/**
 * Postgres store for the `code` schema. The worker and the Durable Object
 * each open a Neon client. Event seq is MAX+1 in one statement. Two
 * overlapping inserts can pick the same seq, so a unique violation is retried.
 * Default installs (postgres-plugins.ts) also skip a row when a dismissal exists, in the same statement.
 */

import type { JsonObject } from "./http.ts";
import type { KeySource } from "./models.ts";
import type { CodeEvent, CodeMessage, EventKind, EventPage, MessageRole, NewSession, Session, SessionOutcome, SessionStatus, SessionStore } from "./types.ts";
import { sessionOf, isoTimestamp, roleOf, time, kindOf, objectOf } from "./postgres-rows.ts";
import { attachmentQueries } from "./postgres-attachments.ts";
import { publishQueries } from "./postgres-publishes.ts";
import { pluginQueries } from "./postgres-plugins.ts";

interface SqlStatement {
  text: string;
  params?: Array<unknown>;
}

export interface Sql {
  query(text: string, params?: Array<unknown>): Promise<Array<JsonObject>>;
  /** Runs every statement in one transaction, in order, and returns each statement's rows. */
  transaction(statements: Array<SqlStatement>): Promise<Array<Array<JsonObject>>>;
}

function uniqueViolation(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {return false;}
  return error.code === "23505";
}

export function postgresStore(sql: Sql): SessionStore {
  const q = (textSql: string, params: Array<unknown> = []): Promise<Array<JsonObject>> => sql.query(textSql, params);

  return {
    ...attachmentQueries(q),
    ...publishQueries(q),
    ...pluginQueries(q),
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
  };
}
