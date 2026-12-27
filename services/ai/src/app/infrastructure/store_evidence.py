from __future__ import annotations

import hashlib
import logging
from uuid import UUID

from app.db import NotFoundError
from app.domain.entities import CareerEvidence, Source
from app.domain.pagination import Cursor, Page, PageRequest
from app.domain.sensitive_values import removal_reason
from app.infrastructure.files import delete_object, put_object, stored_bytes
from app.infrastructure.store_common import Conds, Store, like_contains, list_page, to_model
from app.jsonutil import dump

_EVIDENCE_COLS = ("id, user_id, revision, kind, title, source_text, source_url, skills, "
                  "verification_status, provenance, supersedes_id, archived, created_at, updated_at")
_SOURCE_COLS = ("id, user_id, file_name, mime_type, size, sha256, path, status, created_at")
_SOURCE_SELECT = (
    _SOURCE_COLS
    + ", COALESCE(to_jsonb(sources)->>'text_quality', 'UNKNOWN') AS text_quality")


class EvidenceStore(Store):
    async def create(self, e: CareerEvidence) -> None:
        await self.q().execute(
            f"INSERT INTO career_evidence ({_EVIDENCE_COLS}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)",
            e.id, e.user_id, e.revision, e.kind, e.title, e.source_text, e.source_url,
            dump(e.skills), e.verification_status, dump(e.provenance), e.supersedes_id,
            e.archived, e.created_at, e.updated_at)

    async def get(self, user_id: UUID, id_: UUID) -> CareerEvidence:
        return to_model(CareerEvidence, await self.one(
            f"SELECT {_EVIDENCE_COLS} FROM career_evidence WHERE id = $1 AND user_id = $2",
            id_, user_id))

    async def list(self, user_id: UUID, kind: str | None, query: str, page: PageRequest) -> Page[CareerEvidence]:
        c = Conds()
        c.add("user_id = {}", user_id)
        c.add("NOT archived")
        if kind:
            c.add("kind = {}", kind)
        if query:
            c.add("(title ILIKE {} ESCAPE '\\' OR source_text ILIKE {} ESCAPE '\\')",
                  like_contains(query), like_contains(query))
        c.cursor(page)
        sql, args = c.query(_EVIDENCE_COLS, "career_evidence", page.effective_limit())
        rows = await self.q().fetch(sql, *args)
        return list_page(rows, page, CareerEvidence, lambda e: Cursor(e.created_at, e.id))

    async def update(self, e: CareerEvidence, expected: int) -> None:
        await self.guard_update(
            "career_evidence", e.id, e.user_id,
            "UPDATE career_evidence SET revision = revision + 1, kind = $3, title = $4, "
            "source_text = $5, source_url = $6, skills = $7, verification_status = $8, "
            "provenance = $9, supersedes_id = $10, archived = $11, updated_at = $12 "
            "WHERE id = $1 AND user_id = $2 AND revision = $13",
            e.id, e.user_id, e.kind, e.title, e.source_text, e.source_url, dump(e.skills),
            e.verification_status, dump(e.provenance), e.supersedes_id, e.archived,
            e.updated_at, expected)

    async def count(self, user_id: UUID) -> int:
        return await self.q().fetchval(
            "SELECT count(*) FROM career_evidence WHERE user_id = $1 AND NOT archived", user_id)


# The purge queue deletes the original too, in case the delete right after this statement fails.
_DROP_ORIGINAL = """WITH changed AS (
    UPDATE sources SET object_key = $3, sha256 = $4, size = $5, mime_type = 'text/plain', page_count = NULL,
      file_name = regexp_replace(file_name, '[.][^.]{1,5}$', '') || '.txt', ocr_text = NULL,
      original_removed = $6, masked_kinds = $7::text[]
    WHERE user_id = $1 AND object_key = $2 RETURNING id),
  binned AS (
    UPDATE material_bin SET snapshot = snapshot || jsonb_build_object('object_key', $3::text, 'sha256', $4::text,
      'size', $5::bigint, 'mime_type', 'text/plain', 'page_count', NULL, 'ocr_text', NULL,
      'file_name', regexp_replace(snapshot->>'file_name', '[.][^.]{1,5}$', '') || '.txt',
      'original_removed', $6::text, 'masked_kinds', to_jsonb($7::text[]))
    WHERE user_id = $1 AND kind = 'file' AND snapshot->>'object_key' = $2),
  queued AS (INSERT INTO file_purges (object_key) VALUES ($2) ON CONFLICT (object_key) DO NOTHING)
  SELECT EXISTS (SELECT 1 FROM application_files WHERE object_key = $2)
    OR EXISTS (SELECT 1 FROM sources WHERE object_key = $2 AND user_id <> $1)"""


class SourceStore(Store):
    async def get(self, user_id: UUID, id_: UUID) -> Source:
        return to_model(Source, await self.one(
            f"SELECT {_SOURCE_SELECT} FROM sources WHERE id = $1 AND user_id = $2 "
            "AND connection_consented(user_id, origin)", id_, user_id))

    async def set_text_quality(self, user_id: UUID, id_: UUID, quality: str) -> None:
        """A READABLE row stays READABLE: the upload read the file, and a later reader that gets nothing does not undo it."""
        status = await self.q().execute(
            "UPDATE sources SET text_quality = $3 WHERE id = $1 AND user_id = $2 "
            "AND NOT (text_quality = 'READABLE' AND $3 = 'UNREADABLE')",
            id_, user_id, quality)
        if quality == "UNREADABLE" and status == "UPDATE 0":
            logging.getLogger(__name__).warning("source %s keeps its quality: a later reader found no text in it", id_)

    async def set_ocr_text(self, user_id: UUID, id_: UUID, text: str) -> None:
        await self.q().execute(
            "UPDATE sources SET ocr_text = $3 WHERE id = $1 AND user_id = $2",
            id_, user_id, text)

    async def drop_original(self, user_id: UUID, id_: UUID, masked: str, kinds: list[str]) -> None:
        """The original holds a sensitive number or a file: every row and bin entry of the user that points at it now holds
        its masked text as a .txt, and the original is deleted. A copy already sent with an application stays."""
        row = await self.one("SELECT object_key FROM sources WHERE id = $1 AND user_id = $2", id_, user_id)
        data = masked.encode()
        sha = hashlib.sha256(data).hexdigest()
        key = f"sources/{user_id}/sha256/{sha}"
        await self.q().execute("DELETE FROM file_purges WHERE object_key = $1", key)
        await put_object(key, data, "text/plain")
        in_use = await self.q().fetchval(
            _DROP_ORIGINAL, user_id, row["object_key"], key, sha, len(data), removal_reason(kinds), kinds or None)
        if not in_use:
            await delete_object(row["object_key"])

    async def delete(self, user_id: UUID, id_: UUID) -> None:
        tag = await self.q().execute(
            "DELETE FROM sources WHERE id = $1 AND user_id = $2", id_, user_id)
        if tag.split()[-1] == "0":
            raise NotFoundError()

    async def content(self, user_id: UUID, id_: UUID) -> bytes:
        row = await self.one(
            "SELECT object_key FROM sources WHERE id = $1 AND user_id = $2",
            id_, user_id)
        return await stored_bytes(row)


_DROP_ATTACHMENT = """WITH changed AS (
    UPDATE conversation_attachments SET object_key = $3, size = $4, mime_type = 'text/plain',
      file_name = regexp_replace(file_name, '[.][^.]{1,5}$', '') || '.txt'
    WHERE id = $1 AND object_key = $2),
  queued AS (
    INSERT INTO file_purges (object_key) VALUES ($2) ON CONFLICT (object_key) DO NOTHING)
  SELECT 1"""


class AttachmentStore(Store):
    """Files a company attached to its chat."""

    async def drop_original(self, attachment_id: UUID, masked: str) -> None:
        """The file holds a number or a file: the row now holds its masked text as a .txt, the file is deleted."""
        row = await self.q().fetchrow(
            "SELECT object_key, conversation_id FROM conversation_attachments WHERE id = $1",
            attachment_id)
        if row is None:
            return
        data = masked.encode()
        key = f"attachments/{row['conversation_id']}/{attachment_id}-masked"
        if row["object_key"] == key:
            return
        await put_object(key, data, "text/plain")
        await self.q().execute(_DROP_ATTACHMENT, attachment_id, row["object_key"], key, len(data))
        await delete_object(row["object_key"])
