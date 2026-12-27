from __future__ import annotations

import asyncio
import logging
from typing import TYPE_CHECKING, Any
from uuid import UUID, uuid4

from app.clock import utcnow
from app.db import DB, NotFoundError
from app.domain import entities as ent
from app.domain.errors import integration_required, internal, unreadable_source, validation_field
from app.domain.pagination import Page, PageRequest
from app.domain.sensitive_numbers import mask_sensitive_numbers
from app.domain.validators import code_point_len, hash_bytes, validate_https_url
from app.infrastructure.store_evidence import EvidenceStore, SourceStore
from app.infrastructure.store_operations import OperationStore
from app.jsonutil import to_jsonable

if TYPE_CHECKING:
    from app.harness.core_client import CoreClient

IMPORT_FORMATS = {"TEXT", "MARKDOWN", "PDF", "DOCX", "GITHUB"}
INGEST_PATH = "/api/v1/internal/ingest"
# Ingest is best-effort and runs inline with the user's write; a slow core must not stall that response.
INGEST_REQUEST_TIMEOUT_S = 3.0

logger = logging.getLogger(__name__)


async def request_ingest(core: CoreClient | None, user_id: UUID, target: dict[str, Any]) -> None:
    if core is None:
        from app.queue.done_notices import core_from_env
        core = core_from_env()
    if core is None:
        return
    try:
        await asyncio.wait_for(core.call("POST", INGEST_PATH, user_id=str(user_id), json=target), INGEST_REQUEST_TIMEOUT_S)
    except Exception:
        logger.warning("ingest request failed for %s", target, exc_info=True)


def validate_evidence_input(kind: str, title: str, source_text: str,
                            source_url: str | None, skills: list[str],
                            supersedes_id: UUID | None) -> None:
    if not ent.valid_evidence_kind(kind):
        raise validation_field("kind", "unsupported kind")
    if not 1 <= len(title) <= 200:
        raise validation_field("title", "title must be 1-200 characters")
    if not 1 <= len(source_text) <= 100000:
        raise validation_field("sourceText", "sourceText must be 1-100000 characters")
    if len(skills) > 100:
        raise validation_field("skills", "at most 100 skills")
    if any(not 1 <= len(s) <= 100 for s in skills):
        raise validation_field("skills", "each skill must be 1-100 characters")
    if source_url is not None:
        try:
            validate_https_url(source_url)
        except ValueError:
            raise validation_field("sourceUrl", "must be an http(s) URL without credentials") from None


class EvidenceService:
    def __init__(self, db: DB):
        self.db = db
        self.evidence = EvidenceStore(db)
        self.sources = SourceStore(db)
        self.ops = OperationStore(db)
        self.core = None

    async def list(self, user_id: UUID, kind: str | None, query: str, page: PageRequest) -> Page[ent.CareerEvidence]:
        try:
            return await self.evidence.list(user_id, kind, query, page)
        except Exception as err:
            raise internal() from err

    async def import_(self, user_id: UUID, source_id: UUID | None, text: str,
                      source_url: str | None, content_hash: str,
                      format_: str, kind: str = "", title: str = "") -> ent.Operation:
        if format_ not in IMPORT_FORMATS:
            raise validation_field("format", "unsupported format")
        if format_ == "GITHUB":
            raise integration_required("GitHub collection requires a connected integration")
        if source_url is not None:
            try:
                validate_https_url(source_url)
            except ValueError:
                raise validation_field("sourceUrl", "must be an http(s) URL without credentials") from None
        if source_id is not None and not text:
            text = await self._source_text(user_id, source_id)
        now = utcnow()
        op = ent.Operation(
            id=uuid4(), user_id=user_id, type=ent.OP_EVIDENCE_IMPORT, status="",
            pending_payload={"text": text, "sourceUrl": source_url,
                             "contentHash": content_hash, "format": format_,
                             "kind": kind, "title": title},
            created_at=now, updated_at=now)
        await self._progress_import(op)
        created = None

        async def work() -> None:
            nonlocal created
            created = await self._persist_import_result(op)
            await self.ops.create(op)

        await self.db.run(work)
        if created is not None:
            await request_ingest(self.core, user_id, {"evidenceId": str(created)})
        return op

    async def _source_text(self, user_id: UUID, source_id: UUID) -> str:
        try:
            src = await self.sources.get(user_id, source_id)
        except NotFoundError:
            raise validation_field("sourceId", "source not found") from None
        except Exception as err:
            raise internal() from err
        try:
            data = await self.sources.content(user_id, source_id)
        except Exception as err:
            raise internal() from err
        if not data:
            raise unreadable_source()
        if src.mime_type == "application/pdf":
            from app.ingest.pdf_text import read_pdf_text
            try:
                return await read_pdf_text(data)
            except Exception:
                raise unreadable_source() from None
        from app.rag.readers import DOCX, docx_text
        if src.mime_type == DOCX:
            try:
                return mask_sensitive_numbers(await asyncio.to_thread(docx_text, data))
            except Exception:
                raise unreadable_source() from None
        if src.mime_type.startswith("text/") or src.file_name.lower().endswith(
                (".txt", ".md", ".markdown")):
            return mask_sensitive_numbers(data.decode("utf-8", errors="replace"))
        raise validation_field(
            "sourceId", "cannot extract text from " + src.mime_type)

    async def _persist_import_result(self, op: ent.Operation) -> UUID | None:
        if op.status != ent.OP_SUCCEEDED or op.result is None:
            return None
        ev_list = (op.result.value or {}).get("evidence") or []
        if not ev_list:
            return None
        created = ent.CareerEvidence(**{**ev_list[0], "userId": op.user_id})
        await self.evidence.create(created)
        op.result = ent.OperationResult(
            kind=ent.OP_EVIDENCE_IMPORT,
            value={"evidence": [to_jsonable(created)], "warnings": []})
        return created.id

    async def _progress_import(self, op: ent.Operation) -> None:
        p = op.pending_payload or {}
        missing = []
        if not p.get("text"):
            missing.append(ent.InputField(name="text", label="Extracted source text", type="TEXT"))
        if not ent.valid_evidence_kind(p.get("kind") or ""):
            missing.append(ent.InputField(
                name="kind", label="Evidence kind (RESUME|CAREER|EDUCATION|SKILL|PROJECT)",
                type="TEXT"))
        if not p.get("title"):
            missing.append(ent.InputField(name="title", label="Evidence title", type="TEXT"))
        now = utcnow()
        if missing:
            op.status = ent.OP_NEEDS_INPUT
            op.input_request = ent.InputRequest(
                code="IMPORT_DETAILS_REQUIRED",
                message="text, kind and title are required to create evidence",
                fields=missing)
            op.updated_at = now
            return
        text, title = p["text"], p["title"]
        if not isinstance(text, str) or not isinstance(title, str):
            raise validation_field("fields", "text and title must be strings")
        validate_evidence_input(p["kind"], title, text, p.get("sourceUrl"), [], None)
        evidence = ent.CareerEvidence(
            id=uuid4(), user_id=op.user_id, revision=1, kind=p["kind"], title=title,
            source_text=text, source_url=p.get("sourceUrl"), skills=[],
            verification_status=ent.VERIFICATION_USER_PROVIDED,
            provenance=ent.Provenance(
                content_hash=hash_bytes(text.encode()),
                source_location=ent.SourceLocation(
                    start=0, end=code_point_len(text), unit="CODE_POINT")),
            created_at=now, updated_at=now)
        op.result = ent.OperationResult(
            kind=ent.OP_EVIDENCE_IMPORT,
            value={"evidence": [to_jsonable(evidence)], "warnings": []})
        op.status = ent.OP_SUCCEEDED
        op.updated_at = now

    async def complete_import_input(self, op: ent.Operation, fields: dict[str, Any]) -> UUID | None:
        p = op.pending_payload if isinstance(op.pending_payload, dict) else {}
        allowed = {f.name for f in (op.input_request.fields if op.input_request else [])}
        for k, v in fields.items():
            if k not in allowed:
                raise validation_field(f"fields.{k}", "field not requested")
            p[k] = v
        op.pending_payload = p
        await self._progress_import(op)
        return await self._persist_import_result(op)
