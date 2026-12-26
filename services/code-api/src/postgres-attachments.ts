import { attachmentOf, str } from "./postgres-rows.ts";
import type { Sql } from "./postgres.ts";
import type { AttachmentMeta, SessionStore } from "./types.ts";

const ATTACHMENT_COLUMNS = "id, owner_user_id, session_id, message_id, name, media_type, kind, size_bytes, object_key, created_at";

type AttachmentQueries = Pick<SessionStore, "insertAttachment" | "attachmentUsage" | "deleteUnusedAttachments" | "findAttachments" | "bindAttachments" | "getAttachments" | "deleteStaleAttachments" | "queuePurge" | "pendingPurges" | "clearPurges" | "sessionAttachments">;

export function attachmentQueries(q: Sql["query"]): AttachmentQueries {
  return {
    async insertAttachment(row): Promise<AttachmentMeta> {
      const rows = await q(
        `WITH kept AS (DELETE FROM code.code_attachment_purges WHERE object_key = $7)
         INSERT INTO code.code_attachments (id, owner_user_id, name, media_type, kind, size_bytes, object_key, created_at)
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
    async queuePurge(objectKey, at): Promise<void> {
      await q(`INSERT INTO code.code_attachment_purges (object_key, created_at) VALUES ($1, $2) ON CONFLICT (object_key) DO NOTHING`, [objectKey, at]);
    },
    async pendingPurges(limit, before): Promise<Array<string>> {
      const rows = await q(`SELECT object_key FROM code.code_attachment_purges WHERE created_at < $2 ORDER BY created_at LIMIT $1`, [limit, before]);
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
  };
}
