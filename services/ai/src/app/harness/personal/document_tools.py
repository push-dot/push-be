"""The library, and reading and editing documents."""
from __future__ import annotations

from typing import Any, cast
from uuid import NAMESPACE_URL, UUID, uuid5

from langgraph.types import interrupt

from app.domain.access_mode import AccessMode
from app.domain.errors import NOT_FOUND, DomainError, unreadable_source
from app.domain.pagination import PageRequest
from app.framework.untrusted import page_text
from app.harness.approvals import insert_chat_approval
from app.harness.document_edits import apply_edit
from app.harness.evidence_loop.verify import unsupported_numbers
from app.harness.personal.tool_args import DocumentId, EditDocumentArgs, EmptyArgs
from app.harness.personal.tool_core import CARD_LABEL, _cell, _svc
from app.harness.policy import Decision, Origin, Tier, decide
from app.harness.source_text import read_source_text
from app.harness.status import waiting
from app.harness.tools import ToolContext, emit
from app.harness.turn_notes import UPLOAD_READ_ONLY
from app.jsonutil import to_jsonable

_LIBRARY_SQL = (
    "SELECT id, file_name, mime_type, size, page_count, origin, created_at "
    "FROM sources WHERE user_id = $1 AND origin IN ('UPLOAD', 'AI') "
    "ORDER BY created_at DESC, id DESC LIMIT 50"
)


def _library_item(row: Any) -> dict[str, Any]:
    return {
        "id": str(_cell(row, "id")),
        "fileName": _cell(row, "file_name") or "",
        "mimeType": _cell(row, "mime_type") or "",
        "size": int(_cell(row, "size") or 0),
        "pageCount": _cell(row, "page_count"),
        "createdAt": _cell(row, "created_at"),
        "origin": str(_cell(row, "origin") or "UPLOAD"),
    }


def _markdown_library_item(item: object) -> bool:
    if not isinstance(item, dict):
        return False
    name: Any = item.get("fileName") if isinstance(item.get("fileName"), str) else item.get("title")
    mime: Any = item.get("mimeType") if isinstance(item.get("mimeType"), str) else ""
    if not isinstance(name, str):
        name = ""
    return name.lower().endswith(".md") or mime.lower() == "text/markdown"


async def _library_sources(ctx: ToolContext) -> list[Any]:
    if ctx.db is None:
        return []
    try:
        user_id = UUID(ctx.user_id)
    except (TypeError, ValueError):
        return []
    rows = await ctx.db.q().fetch(_LIBRARY_SQL, user_id)
    return [to_jsonable(_library_item(row)) for row in rows or []]


async def _list_documents(ctx: ToolContext, _args: EmptyArgs) -> dict[str, Any]:
    items = []
    svc = _svc()
    document_svc = getattr(svc, "document_svc", None) if svc else None
    if document_svc is not None:
        page = await document_svc.list(UUID(ctx.user_id), None, None, PageRequest())
        items.extend(to_jsonable(page.items))
    items.extend(await _library_sources(ctx))
    return {"items": [item for item in items if not _markdown_library_item(item)]}


def _paged_document(
    result: dict[str, Any], offset: int, limit: int
) -> dict[str, Any]:
    """B-30: a long document pages on paragraph/sentence boundaries with next_offset."""
    text = result.get("text")
    if not isinstance(text, str) or (offset == 0 and len(text) <= limit):
        return result
    page = page_text(text, offset, limit)
    return {
        **result,
        "text": page["text"],
        "offset": page["offset"],
        "next_offset": page["next_offset"],
        "total": page["total"],
    }


async def _get_document(ctx: ToolContext, args: DocumentId) -> dict[str, Any]:
    svc = _svc()
    document_svc = getattr(svc, "document_svc", None) if svc else None
    failure = None
    if document_svc is not None:
        try:
            found = to_jsonable(
                await document_svc.get(UUID(ctx.user_id), args.document_id)
            )
            if isinstance(found, dict):
                return _paged_document(found, args.offset, args.limit)
            return cast(dict[str, Any], found)
        except DomainError as err:
            failure = err
    found = await read_source_text(ctx.db, ctx.user_id, args.document_id)
    if found is None:
        if failure is not None:
            raise failure
        return {}
    if found.get("error") == "UNREADABLE_SOURCE":
        raise unreadable_source()
    if found.get("error"):
        return found
    return _paged_document(
        {
            "id": str(args.document_id),
            "title": found.get("title") or "",
            "text": found.get("text") or "",
        },
        args.offset,
        args.limit,
    )


def _diff(args: EditDocumentArgs) -> dict[str, Any]:
    hunks = []
    if args.before:
        hunks.append({"line": None, "sign": "-", "text": args.before})
    if args.after:
        hunks.append({"line": None, "sign": "+", "text": args.after})
    return {
        "type": "diff",
        "documentId": str(args.document_id),
        "revisionId": str(args.version_id or ""),
        "hunks": hunks,
    }


def _changed_lines(hunks: list[Any]) -> int:
    count = {"-": 0, "+": 0}
    for h in hunks:
        if h.get("sign") in count:
            count[h["sign"]] += len(str(h.get("text") or "").splitlines())
    return max(count.values())


def _common(a: list[Any], b: list[Any]) -> int:
    return next((i for i, (x, y) in enumerate(zip(a, b, strict=False)) if x != y), min(len(a), len(b)))


async def _document_lines(ctx: ToolContext, document_id: UUID, version_id: UUID | None = None) -> list[str] | None:
    """The document's lines, latest version unless one is named; None when it cannot be read."""
    svc = _svc()
    document_svc = getattr(svc, "document_svc", None) if svc else None
    if document_svc is None:
        return None
    user_id = UUID(ctx.user_id)
    try:
        version_id = version_id or (await document_svc.get(user_id, document_id)).latest_version_id
        version = await document_svc.get_version(user_id, document_id, version_id)
    except DomainError:
        return None
    return [line for block in version.blocks for line in block.text.splitlines()]


async def _page_hunks(ctx: ToolContext, args: EditDocumentArgs, hunks: list[Any]) -> list[Any]:
    """Every line of the document with the edited ones marked.

    The changed block alone when the document cannot be read or `before` is not in it.
    """
    lines = await _document_lines(ctx, args.document_id, args.version_id) if args.before else None
    if lines is None:
        return hunks
    text = "\n".join(lines)
    if args.before not in text:
        return hunks
    new = text.replace(args.before, args.after, 1).splitlines()
    head = _common(lines, new)
    tail = _common(lines[head:][::-1], new[head:][::-1])
    return [
        *({"line": None, "sign": "", "text": line} for line in lines[:head]),
        *({"line": None, "sign": "-", "text": line} for line in lines[head:len(lines) - tail]),
        *({"line": None, "sign": "+", "text": line} for line in new[head:len(new) - tail]),
        *({"line": None, "sign": "", "text": line} for line in lines[len(lines) - tail:]),
    ]


def _document_event(job_id: str, tool_call_id: str, document_id: str, hunks: list[Any]) -> dict[str, Any]:
    # tool_call_id keeps a second edit in the same job from reusing a resolved approval.
    approval_id = str(uuid5(NAMESPACE_URL, f"push:chat-approval:{job_id}:{tool_call_id}"))
    return {
        "type": "approval",
        "id": approval_id,
        "kind": "DOCUMENT_EDIT",
        "title": "수정 적용",
        "summary": f"{_changed_lines(hunks)}줄을 고쳤어요. 적용하면 문서에 바로 바뀌어요.",
        "documentId": document_id,
        "options": [
            {"id": "apply", "label": "적용"},
            {"id": "skip", "label": "그대로 두기"},
        ],
        "hunks": hunks,
    }


_UPLOAD_NOTE = (
    "업로드한 파일은 고칠 수 없어요. 이 파일로 edit_document를 다시 부르지 않아요. "
    "파일은 그대로 둔다고 한 문장으로 말하고, 이 내용으로 새 서류를 만들지 물어봐요."
    " 이번 답에서는 start_document도 부르지 않아요."
    " 사용자가 다음 메시지에서 그러자고 하면 이 파일의 id를 source_ids에 넣어 start_document를 불러요."
)


async def _not_a_document(ctx: ToolContext, document_id: UUID) -> dict[str, Any] | None:
    """Why this id cannot be edited, or None. Files and documents share one list, so a file's id comes here too."""
    svc = _svc()
    document_svc = getattr(svc, "document_svc", None) if svc else None
    if document_svc is None:
        return None
    user_id = UUID(ctx.user_id)
    try:
        await document_svc.get(user_id, document_id)
    except DomainError as err:
        if err.code == NOT_FOUND and ctx.db is not None and await ctx.db.q().fetchrow(
                "SELECT 1 FROM sources WHERE id = $1 AND user_id = $2", document_id, user_id):
            return {"error": UPLOAD_READ_ONLY, "sourceId": str(document_id), "note": _UPLOAD_NOTE}
        return {"error": err.code}
    return None


async def _edit_document(ctx: ToolContext, args: EditDocumentArgs) -> dict[str, Any]:
    if args.posting_id and args.job_id:
        return {"error": "ONE_POSTING_ONLY"}
    if args.before == args.after:
        return {"error": "NOTHING_TO_CHANGE"}
    refused = await _not_a_document(ctx, args.document_id)
    if refused:
        return refused
    # A number in the new text must come from the old text, the document or what the user said.
    invented = unsupported_numbers(args.after, args.before, ctx.user_text)
    if invented:
        lines = await _document_lines(ctx, args.document_id, args.version_id) or []
        invented = unsupported_numbers(args.after, args.before, ctx.user_text, "\n".join(lines))
    if invented:
        return {"error": "UNSUPPORTED_NUMBER", "detail": invented}
    if decide(AccessMode(ctx.access_mode), Tier.SAFE_WRITE, "edit_document",
              exposure=ctx.exposure, origin=Origin(ctx.origin)) is Decision.ASK:
        event = _document_event(
            ctx.job_id, ctx.tool_call_id, str(args.document_id),
            await _page_hunks(ctx, args, _diff(args)["hunks"]))
        approval_id = UUID(str(event["id"]))
        row = await ctx.db.q().fetchrow(
            "SELECT id FROM approvals WHERE id = $1", approval_id)
        if row is None:
            await insert_chat_approval(
                ctx.db, ctx.user_id, ctx.conversation_id, event, str(args.document_id))
            await ctx.db.q().execute(
                "UPDATE approvals SET job_id = $2 WHERE id = $1", approval_id, ctx.job_id)
            waiting(event["id"], "confirm", CARD_LABEL["edit_document"])
            emit(event)
        answer = interrupt({
            "approval_id": event["id"],
            "awaiting": "approval",
            "kind": "DOCUMENT_EDIT",
        }) or {}
        if answer.get("option_id") != "apply":
            return {"skipped": True}
        ctx.approved = True
    diff = _diff(args)
    target = (
        {"postingId": str(args.posting_id)} if args.posting_id
        else {"jobId": str(args.job_id)} if args.job_id
        else None
    )
    try:
        applied = await apply_edit(ctx.core, ctx.user_id, diff, target=target)
    except DomainError as err:
        return {"error": err.code}
    emit(diff)
    document_id = str((applied.get("document") or {}).get("id") or args.document_id)
    result = {
        "diff": diff,
        "versionId": str((applied.get("version") or {}).get("id") or ""),
        "documentId": document_id,
    }
    if document_id != str(args.document_id):
        result["note"] = (
            "공고용 사본을 고쳤어요. 원본은 그대로예요. "
            "다음 수정과 지원에는 이 documentId를 써요."
        )
    return result
