from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Any, cast
from uuid import UUID, uuid4

from app.db import DB
from app.domain.errors import DomainError
from app.domain.profile_draft import draft_to_document
from app.domain.sensitive_numbers import mask_sensitive_numbers
from app.embedding.tei import saving
from app.framework.permit import AiPermit
from app.framework.profile_draft_llm import parse_profile_draft_llm
from app.harness.consent import TRANSFER_CODES
from app.infrastructure.files import stored_bytes
from app.infrastructure.store_evidence import AttachmentStore, SourceStore
from app.ingest.inside import read_inside
from app.ingest.pdf_check import pdf_holds_files
from app.ingest.pdf_text import read_pdf_raw
from app.ingest.text_quality import UNREADABLE, assess_text_quality
from app.ingest.vision_text import ensure_ocr_text
from app.queue.worker import JobContext, JobFailed
from app.rag.readers import (
    read_document,
    read_evidence,
    read_job,
    read_posting,
    read_source,
)
from app.rag.tenant import Tenant

if TYPE_CHECKING:
    from app.config import Config
    from app.rag.pipeline import Ingestor
    from app.rag.store import RagNodeStore


class _QueryDB:
    def __init__(self, query: Callable[[], Any]):
        self._query = query

    def q(self) -> Any:
        return self._query()


def _sources(query: Callable[[], Any]) -> SourceStore:
    return SourceStore(cast("DB", _QueryDB(query)))


def _attachments(query: Callable[[], Any]) -> AttachmentStore:
    return AttachmentStore(cast("DB", _QueryDB(query)))


async def _ocr_or_consent(db: Any, user_id: UUID, source_id: Any, **kw: Any) -> tuple[str, str | None]:
    """The scan's text and, when it was not read before the AI transfer notice is confirmed, that code."""
    try:
        return await ensure_ocr_text(db, user_id, source_id, **kw), None
    except DomainError as err:
        if err.code not in TRANSFER_CODES:
            raise
        return "", err.code


def _uuid(value: object) -> UUID | None:
    return None if value is None else UUID(str(value))


def _must_go(source: dict[str, Any]) -> bool:
    """A number, or a file nobody has read inside one whose own text can be kept."""
    return bool(source.get("resident_number") or (source.get("holds_files") and source["text_quality"] != UNREADABLE))


def _missing() -> JobFailed:
    return JobFailed({"code": "NOT_FOUND", "message": "resource not found"})


async def _each(missing: Callable[[Any], Awaitable[list[dict[str, Any]]]], heartbeat: Callable[[], Awaitable[None]], step: Callable[[dict[str, Any]], Awaitable[object]]) -> int:
    done = 0
    after = None
    while True:
        batch = await missing(after)
        if not batch:
            return done
        for row in batch:
            await step(row)
            await heartbeat()
            done += 1
        after = batch[-1]["id"]


async def reindex_all(query: Callable[[], Any], store: RagNodeStore, ingestor: Ingestor, heartbeat: Callable[[], Awaitable[None]], config: Config | None = None) -> int:
    model = ingestor.embedder.model
    source_store = _sources(query)

    async def sources(after: UUID | None) -> list[dict[str, Any]]:
        return await store.sources_missing(model, after)

    async def one_source(row: dict[str, Any]) -> None:
        source = await read_source(query(), row["id"])
        if source is not None:
            text = source["text"]
            quality = source["text_quality"]
            if _must_go(source):
                await source_store.drop_original(cast("UUID", _uuid(row["user_id"])), row["id"], text, source["kinds"])
            elif quality == UNREADABLE:
                recovered, _ = await _ocr_or_consent(
                    _QueryDB(query), cast("UUID", _uuid(row["user_id"])), row["id"],
                    config=config, plan="FREE")
                if recovered:
                    text = recovered
                    quality = assess_text_quality(text)
            await source_store.set_text_quality(cast("UUID", _uuid(row["user_id"])), row["id"], quality)
            await ingestor.ingest_text(
                Tenant(user_id=_uuid(row["user_id"])), "source", row["id"], text)
        else:
            await ingestor.ingest_text(
                Tenant(user_id=_uuid(row["user_id"])), "source", row["id"], "")

    async def evidence(after: UUID | None) -> list[dict[str, Any]]:
        return await store.evidence_missing(model, after)

    async def one_evidence(row: dict[str, Any]) -> None:
        item = await read_evidence(query(), row["id"])
        await ingestor.ingest_text(
            Tenant(user_id=_uuid(row["user_id"])), "evidence", row["id"], item["text"] if item else "")

    async def documents(after: UUID | None) -> list[dict[str, Any]]:
        return await store.documents_missing(model, after)

    async def one_document(row: dict[str, Any]) -> None:
        item = await read_document(query(), row["id"])
        await ingestor.ingest_text(
            Tenant(user_id=_uuid(row["user_id"])), "document", row["id"], item["text"] if item else "",
            document_id=row["id"])

    async def jobs(after: UUID | None) -> list[dict[str, Any]]:
        return await store.jobs_missing(model, after)

    async def one_job(row: dict[str, Any]) -> None:
        item = await read_job(query(), row["id"])
        await ingestor.ingest_text(
            Tenant(user_id=_uuid(row["user_id"])), "job", row["id"], item["text"] if item else "")

    async def postings(after: UUID | None) -> list[dict[str, Any]]:
        return await store.postings_missing(model, after)

    async def one_posting(row: dict[str, Any]) -> None:
        posting = await read_posting(query(), row["id"])
        company_id = _uuid(posting["company_id"]) if posting else _uuid(row.get("company_id"))
        await ingestor.ingest_text(
            Tenant(company_id=company_id, user_id=None if company_id else _uuid(row.get("user_id"))),
            "posting", row["id"], posting["text"] if posting else "")

    done = await _each(sources, heartbeat, one_source)
    done += await _each(evidence, heartbeat, one_evidence)
    done += await _each(documents, heartbeat, one_document)
    done += await _each(jobs, heartbeat, one_job)
    return done + await _each(postings, heartbeat, one_posting)


async def _plan_of(conn: Any, user_id: UUID | None) -> str:
    row = await conn.fetchrow("SELECT plan FROM users WHERE id = $1", user_id)
    if row is None or not row["plan"]:
        return "FREE"
    return str(row["plan"])


async def _fill_profile_document(
    query: Callable[[], Any], user_id: UUID | None, source_id: UUID, document_id: UUID, *, parse_draft: Callable[..., Awaitable[dict[str, Any]]], config: Config | None,
) -> dict[str, Any]:
    conn = query()
    source = await read_source(conn, source_id)
    if source is None or _uuid(source["user_id"]) != user_id:
        raise _missing()
    # A run that stopped after its version leaves it as it is, and pays for no second draft.
    if await conn.fetchrow(
            "SELECT 1 FROM document_versions WHERE document_id = $1 AND user_id = $2 LIMIT 1", document_id, user_id):
        return {"documentId": str(document_id)}
    text = source["text"]
    quality = source["text_quality"]
    plan = None
    if _must_go(source):
        await _sources(query).drop_original(cast("UUID", user_id), source_id, text, source["kinds"])
    elif quality == UNREADABLE:
        plan = await _plan_of(conn, user_id)
        text, blocked = await _ocr_or_consent(
            _QueryDB(query), cast("UUID", user_id), source_id, config=config, plan=plan)
        if blocked:
            raise JobFailed({
                "code": blocked,
                "message": "this scanned file is read after the AI transfer notice is confirmed"})
        quality = assess_text_quality(text) if text else UNREADABLE
    await _sources(query).set_text_quality(cast("UUID", user_id), source_id, quality)
    if quality == UNREADABLE:
        raise JobFailed({"code": "UNREADABLE_SOURCE", "message": "the source has no readable text"})
    if plan is None:
        plan = await _plan_of(conn, user_id)
    draft = await parse_draft(text, permit=AiPermit(query, user_id), plan=plan, config=config)
    content, blocks = draft_to_document(draft, text)
    rows = [
        {"id": block.id, "text": block.text, "evidenceRefs": [], "claimStatus": "UNSUPPORTED"}
        for block in blocks
    ]
    await conn.execute(
        """WITH ins AS (
             INSERT INTO document_versions (
               id, user_id, document_id, application_id, number, content, blocks, change_note, quality, created_at
             ) VALUES ($1, $2, $3, NULL, 1, $4::jsonb, $5::jsonb, 'source', $6::jsonb, now())
             RETURNING id
           )
           UPDATE documents SET latest_version_id = ins.id, updated_at = now()
           FROM ins WHERE documents.id = $3 AND documents.user_id = $2""",
        uuid4(), user_id, document_id,
        content,
        rows,
        {"method": "RULE_BASED", "evidenceFidelity": 0},
    )
    return {"documentId": str(document_id)}


def make_ingest(query: Callable[[], Any], store: RagNodeStore, ingestor: Ingestor, *, parse_draft: Callable[..., Awaitable[dict[str, Any]]] | None = None, config: Config | None = None) -> Callable[[JobContext], Awaitable[dict[str, Any]]]:
    sources = _sources(query)
    parse_draft = parse_draft or parse_profile_draft_llm

    async def ingest(ctx: JobContext) -> dict[str, Any]:
        job = ctx.job
        payload = job["payload"]
        user_id = _uuid(job["user_id"])
        company_id = _uuid(job.get("company_id"))
        if payload.get("reindex"):
            return {"sources": await reindex_all(
                query, store, ingestor, ctx.heartbeat, config=config)}
        if payload.get("profileDocumentId"):
            if not payload.get("sourceId"):
                raise JobFailed({"code": "VALIDATION_ERROR", "message": "unknown ingest payload"})
            return await _fill_profile_document(
                query, user_id, UUID(payload["sourceId"]), UUID(payload["profileDocumentId"]),
                parse_draft=parse_draft, config=config)
        if payload.get("sourceId"):
            source_id = UUID(payload["sourceId"])
            source = await read_source(query(), source_id)
            if source is None or _uuid(source["user_id"]) != user_id:
                raise _missing()
            quality = source["text_quality"]
            text = source["text"]
            blocked = None
            # Before the quality is set: a client takes a set quality as "the file has been checked".
            if _must_go(source):
                await sources.drop_original(cast("UUID", user_id), source_id, text, source["kinds"])
            elif quality == UNREADABLE:
                text, blocked = await _ocr_or_consent(
                    sources, cast("UUID", user_id), source_id, config=config, plan="FREE")
                quality = assess_text_quality(text) if text else UNREADABLE
            await sources.set_text_quality(cast("UUID", user_id), source_id, quality)
            if quality == UNREADABLE:
                await ingestor.ingest_text(
                    Tenant(user_id=user_id, company_id=company_id), "source", source_id, "")
                return {"nodes": 0, "textQuality": UNREADABLE,
                        **({"reason": blocked} if blocked else {})}
            nodes = await ingestor.ingest_text(
                Tenant(user_id=user_id, company_id=company_id), "source", source_id, text)
            return {"nodes": nodes}
        if payload.get("attachmentId"):
            attachment_id = UUID(payload["attachmentId"])
            row = await query().fetchrow(
                "SELECT mime_type, object_key FROM conversation_attachments WHERE id = $1",
                attachment_id)
            if row is None:
                raise _missing()
            if row["mime_type"] != "application/pdf":
                return {"checked": True}
            try:
                content = await stored_bytes(row)
                raw = await read_pdf_raw(content)
            except Exception:
                return {"checked": False}
            masked = mask_sensitive_numbers(raw)
            unread, inside = await read_inside(content) if await pdf_holds_files(content) else (False, "")
            if masked != raw or mask_sensitive_numbers(inside) != inside or (masked.strip() and unread):
                await _attachments(query).drop_original(attachment_id, masked)
            return {"checked": True}
        if payload.get("evidenceId"):
            evidence_id = UUID(payload["evidenceId"])
            evidence = await read_evidence(query(), evidence_id)
            if evidence is None or _uuid(evidence["user_id"]) != user_id:
                raise _missing()
            return {"nodes": await ingestor.ingest_text(
                Tenant(user_id=user_id, company_id=company_id), "evidence", evidence_id, evidence["text"])}
        if payload.get("documentId"):
            document_id = UUID(payload["documentId"])
            document = await read_document(query(), document_id)
            if document is None or _uuid(document["user_id"]) != user_id:
                raise _missing()
            return {"nodes": await ingestor.ingest_text(
                Tenant(user_id=user_id, company_id=company_id), "document", document_id, document["text"],
                document_id=document_id)}
        if payload.get("jobId"):
            job_id = UUID(payload["jobId"])
            saved = await read_job(query(), job_id)
            if saved is None or _uuid(saved["user_id"]) != user_id:
                raise _missing()
            return {"nodes": await ingestor.ingest_text(
                Tenant(user_id=user_id, company_id=company_id), "job", job_id, saved["text"])}
        if payload.get("postingId"):
            posting_id = UUID(payload["postingId"])
            posting = await read_posting(query(), posting_id)
            if posting is None:
                raise _missing()
            nodes = await ingestor.ingest_text(
                Tenant(company_id=_uuid(posting["company_id"]), user_id=None if posting["company_id"] else user_id),
                "posting", posting_id, posting["text"])
            return {"nodes": nodes}
        raise JobFailed({"code": "VALIDATION_ERROR", "message": "unknown ingest payload"})

    async def saving_ingest(ctx: JobContext) -> dict[str, Any]:
        token = saving.set(True)
        try:
            return await ingest(ctx)
        finally:
            saving.reset(token)

    return saving_ingest
