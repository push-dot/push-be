from __future__ import annotations

import logging

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from app.api import schemas as s
from app.api.deps import bind_json, current_user, data, deps, param_id
from app.db import NotFoundError
from app.domain.errors import DomainError, not_found, unreadable_source
from app.framework.permit import AiPermit
from app.framework.profile_draft_llm import parse_profile_draft_llm
from app.harness.consent import TRANSFER_CODES
from app.ingest.text_quality import UNREADABLE, assess_text_quality
from app.ingest.vision_text import ensure_ocr_text

router = APIRouter()
logger = logging.getLogger(__name__)

# Career evidence CRUD, source list/get/content/delete/upload and image
# uploads moved to push-be-core. Import and the profile draft parse files,
# which core does not do, so they stay here.

MAX_SOURCE_BYTES = 20 << 20


@router.post("/career-evidence/import", status_code=202)
async def import_evidence(request: Request) -> JSONResponse:
    d = deps(request)
    req = await bind_json(request, s.ImportEvidenceReq)
    op = await d.evidence.import_(current_user(request).id, req.source_id,
                                  req.text, req.source_url, req.content_hash,
                                  req.format, req.kind, req.title)
    return data(202, op)


@router.get("/sources/{id}/profile-draft")
async def get_source_profile_draft(id: str, request: Request) -> JSONResponse:
    d = deps(request)
    user = current_user(request)
    sid = param_id(id, "id")
    try:
        await d.sources.get(user.id, sid)
    except NotFoundError:
        raise not_found() from None
    text = await d.evidence._source_text(user.id, sid)
    quality = assess_text_quality(text)
    if quality == UNREADABLE:
        try:
            recovered = await ensure_ocr_text(
                d.sources, user.id, sid, config=getattr(d, "config", None), plan=user.plan)
        except DomainError as err:
            if err.code in TRANSFER_CODES:
                raise
            raise unreadable_source() from None
        except Exception:
            logger.warning("vision OCR failed for source %s", sid, exc_info=True)
            raise unreadable_source() from None
        if recovered:
            text = recovered
            quality = assess_text_quality(text)
    await d.sources.set_text_quality(user.id, sid, quality)
    if quality == UNREADABLE:
        raise unreadable_source()
    draft = await parse_profile_draft_llm(
        text, permit=AiPermit(d.sources.q, user.id), plan=user.plan, config=getattr(d, "config", None))
    return data(200, draft)
