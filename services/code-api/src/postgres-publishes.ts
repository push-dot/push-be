import type { Action } from "./actions.ts";
import { actionOf, jsonOrNull, publishOf } from "./postgres-rows.ts";
import type { Sql } from "./postgres.ts";
import type { Publish } from "./publish.ts";
import type { SessionStore } from "./types.ts";

type PublishQueries = Pick<SessionStore, "getPublish" | "putPublish" | "updatePublish" | "listActions" | "getAction" | "insertAction" | "updateAction">;

export function publishQueries(q: Sql["query"]): PublishQueries {
  return {
    async getPublish(sessionId): Promise<Publish | null> {
      const rows = await q(`SELECT * FROM code.code_publishes WHERE session_id = $1`, [sessionId]);
      return rows[0] ? publishOf(rows[0]) : null;
    },
    async putPublish(row): Promise<void> {
      await q(
        `WITH kept AS (DELETE FROM code.code_attachment_purges WHERE object_key = $14)
         INSERT INTO code.code_publishes (session_id, id, run_id, status, repo_full_name, branch, base_branch, commit_sha, title, summary,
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
        `UPDATE code.code_actions SET status = $2, result = $3::jsonb, acted_as = $4, error = $5::jsonb, idempotency_key = $6, decided_at = $7, tried_at = $9
          WHERE id = $1 AND status = ANY($8::text[]) RETURNING id`,
        [next.id, next.status, jsonOrNull(next.result), next.actedAs, jsonOrNull(next.error), next.idempotencyKey, next.decidedAt, from, next.triedAt ?? null],
      );
      return rows.length > 0;
    },
  };
}
