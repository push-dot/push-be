from __future__ import annotations

from fastapi import APIRouter, Request

from app.api import schemas as s
from app.api.deps import bind_json, current_user, data, deps, param_id
from app.db import NotFoundError
from app.domain.errors import not_found, unreadable_source
from app.framework.profile_draft_llm import parse_profile_draft_llm
from app.ingest.text_quality import UNREADABLE, assess_text_quality

router = APIRouter()

# Career evidence CRUD, source list/get/content/delete/upload and image
# uploads moved to push-be-core. Import and the profile draft parse files,
# which core does not do, so they stay here.

MAX_SOURCE_BYTES = 20 << 20


@router.post("/career-evidence/import", status_code=202)
async def import_evidence(request: Request):
    d = deps(request)
    req = await bind_json(request, s.ImportEvidenceReq)
    op = await d.evidence.import_(current_user(request).id, req.source_id,
                                  req.text, req.source_url, req.content_hash,
                                  req.format, req.kind, req.title)
    return data(202, op)


@router.get("/sources/{id}/profile-draft")
async def get_source_profile_draft(id: str, request: Request):
    d = deps(request)
    user = current_user(request)
    sid = param_id(id, "id")
    try:
        await d.sources.get(user.id, sid)
    except NotFoundError:
        raise not_found()
    text = await d.evidence._source_text(user.id, sid)
    quality = assess_text_quality(text)
    await d.sources.set_text_quality(user.id, sid, quality)
    if quality == UNREADABLE:
        raise unreadable_source()
    draft = await parse_profile_draft_llm(
        text, plan=user.plan, config=getattr(d, "config", None))
    return data(200, draft)
