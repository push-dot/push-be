from __future__ import annotations

from typing import Optional
from uuid import UUID

from app.db import NotFoundError
from app.domain.entities import CareerEvidence, Source
from app.domain.pagination import Cursor, Page
from app.infrastructure.files import stored_bytes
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

    async def list(self, user_id: UUID, kind: Optional[str], query: str, page) -> Page:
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


class SourceStore(Store):
    async def get(self, user_id: UUID, id_: UUID) -> Source:
        return to_model(Source, await self.one(
            f"SELECT {_SOURCE_SELECT} FROM sources WHERE id = $1 AND user_id = $2 "
            "AND connection_consented(user_id, origin)", id_, user_id))

    async def set_text_quality(self, user_id: UUID, id_: UUID, quality: str) -> None:
        await self.q().execute(
            "UPDATE sources SET text_quality = $3 WHERE id = $1 AND user_id = $2",
            id_, user_id, quality)

    async def set_ocr_text(self, user_id: UUID, id_: UUID, text: str) -> None:
        await self.q().execute(
            "UPDATE sources SET ocr_text = $3 WHERE id = $1 AND user_id = $2",
            id_, user_id, text)

    async def mark_resident_number(self, user_id: UUID, id_: UUID, masked: str) -> None:
        """The original holds a registration number: keep its masked text, which replaces the original when the user
        asks for it. An answer to the same file counts here too, so nobody is asked twice."""
        await self.q().execute(
            "UPDATE sources SET ocr_text = $3, resident_number = CASE WHEN EXISTS (SELECT 1 FROM sources k "
            "WHERE k.user_id = $2 AND k.sha256 = sources.sha256 AND k.resident_number = 'KEPT') "
            "THEN 'KEPT' ELSE 'FOUND' END "
            "WHERE id = $1 AND user_id = $2 AND resident_number = 'NONE'",
            id_, user_id, masked)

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
