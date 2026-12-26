"""What a confirm card shows."""
from __future__ import annotations

from typing import TYPE_CHECKING, Any
from uuid import UUID

from app.harness.approval import approval_conversation_id
from app.harness.personal.tool_core import _cell

if TYPE_CHECKING:
    from app.db import DB

_STAGE_KO = {
    "DISCOVERED": "관심",
    "PREPARING": "준비 중",
    "READY": "지원 준비 완료",
    "APPLIED": "지원함",
    "SCREENING": "서류 심사",
    "INTERVIEW": "면접",
    "OFFER": "합격 제안",
    "ACCEPTED": "입사 확정",
    "REJECTED": "불합격",
    "WITHDRAWN": "지원 취소",
}
_PROFILE_NOW = (
    "SELECT u.display_name, p.headline FROM conversations c JOIN users u ON u.id = c.user_id "
    "LEFT JOIN profiles p ON p.user_id = u.id WHERE c.id = $1"
)
_PROFILE_FIELDS = (("display_name", "이름"), ("headline", "헤드라인"))


async def _profile_rows(args: Any, db: DB | None) -> list[dict[str, Any]]:
    """What a profile edit card shows: each changed field, now and after."""
    conversation_id = approval_conversation_id.get()
    if not conversation_id or db is None:
        return []
    patch = args if isinstance(args, dict) else args.model_dump()
    now = await db.q().fetchrow(_PROFILE_NOW, UUID(str(conversation_id)))
    return [
        {"name": label, "from": str(_cell(now, key) or "") or "비어 있음", "to": str(patch[key])}
        for key, label in _PROFILE_FIELDS if patch.get(key) is not None
    ]


_APPLY_OWNER = "SELECT user_id FROM conversations WHERE id = $1"
_APPLY_DOCUMENTS = (
    "SELECT id, title FROM documents "
    "WHERE id = ANY($1) AND user_id = $2 AND status <> 'ARCHIVED'"
)
_APPLY_SOURCES = "SELECT id, file_name FROM sources WHERE id = ANY($1) AND user_id = $2"


async def _apply_rows(args: Any, db: DB | None) -> list[dict[str, Any]]:
    """The documents and files this apply attaches, by name; unknown or foreign ids are left out."""
    raw = args if isinstance(args, dict) else args.model_dump()
    document_ids = list(dict.fromkeys(raw.get("document_ids") or raw.get("documentIds") or []))
    source_ids = list(dict.fromkeys(raw.get("source_ids") or raw.get("sourceIds") or []))
    if not document_ids and not source_ids:
        return [{"label": "첨부", "value": "첨부 없이 지원해요"}]
    conversation_id = approval_conversation_id.get()
    if db is None or not conversation_id:
        return []
    owner = await db.q().fetchrow(_APPLY_OWNER, UUID(str(conversation_id)))
    if owner is None:
        return []
    user_id = _cell(owner, "user_id")
    rows: list[dict[str, Any]] = []
    if document_ids:
        found = await db.q().fetch(_APPLY_DOCUMENTS, document_ids, user_id)
        titles = {_cell(row, "id"): _cell(row, "title") for row in found}
        rows.extend(
            {"label": "첨부 서류", "value": str(titles[document_id]), "verbatim": True}
            for document_id in document_ids if document_id in titles
        )
    if source_ids:
        found = await db.q().fetch(_APPLY_SOURCES, source_ids, user_id)
        names = {_cell(row, "id"): _cell(row, "file_name") for row in found}
        rows.extend(
            {"label": "첨부 파일", "value": str(names[source_id]), "verbatim": True}
            for source_id in source_ids if source_id in names
        )
    return rows


_STAGE_APPLICATION = (
    "SELECT a.stage, coalesce(j.title, p.title, '') AS title, p.id AS posting_id "
    "FROM applications a "
    "JOIN jobs j ON j.id = a.job_id "
    "LEFT JOIN job_postings p ON p.id = j.source_posting_id "
    "WHERE a.id = $1 AND a.user_id = $2"
)


async def _stage_rows(args: Any, db: DB | None) -> list[dict[str, Any]]:
    """The application and its old -> new stage for the approval card."""
    raw = args if isinstance(args, dict) else args.model_dump()
    application_id = raw.get("application_id") or raw.get("applicationId")
    stage = raw.get("stage")
    note = raw.get("note")
    conversation_id = approval_conversation_id.get()
    if db is None or not conversation_id or application_id is None or stage is None:
        return []
    try:
        application_id = UUID(str(application_id))
    except ValueError:
        return []
    owner = await db.q().fetchrow(_APPLY_OWNER, UUID(str(conversation_id)))
    if owner is None:
        return []
    row = await db.q().fetchrow(_STAGE_APPLICATION, application_id, _cell(owner, "user_id"))
    if row is None:
        return []
    old = str(_cell(row, "stage") or "")
    rows: list[dict[str, Any]] = [
        {"label": "지원", "value": str(_cell(row, "title") or ""), "verbatim": True},
        {"label": "단계", "value": f"{_STAGE_KO.get(old, old)} → {_STAGE_KO.get(stage, stage)}"},
    ]
    # Core answers 409 APPLICATION_WITHDRAWN from then on; only a Push posting takes applications.
    if stage == "WITHDRAWN" and _cell(row, "posting_id"):
        rows.append({"label": "바뀌는 것", "value": "이 공고에는 다시 지원할 수 없어요"})
    if note:
        rows.append({"label": "메모", "value": str(note), "verbatim": True})
    return rows
