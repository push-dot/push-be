"""The offer to start a document."""
from __future__ import annotations

import json
import logging
import re
from typing import Any
from uuid import NAMESPACE_URL, UUID, uuid5

from langgraph.types import Command

from app.harness.approvals import insert_chat_approval
from app.harness.personal.tool_args import _DOCUMENT_TARGETS, StartDocumentArgs
from app.harness.status import waiting
from app.harness.tools import ToolContext, emit
from app.harness.turn import drop_flow_notes, enter_flow


async def _resume_row(ctx: ToolContext) -> Any:
    # A failed read must not look like "no resume flow" and overwrite an active one.
    return await ctx.db.q().fetchrow(
        "SELECT resume_state FROM conversations WHERE id = $1",
        ctx.conversation_id,
    )


def start_document_choice_id(conversation_id: str, job_id: str) -> str:
    return str(uuid5(NAMESPACE_URL, "push:start-document:" + conversation_id + ":" + job_id))


def _resume_saved(row: Any) -> dict[str, Any]:
    if not row:
        return {}
    try:
        raw = row["resume_state"]  # dict from pgproto, Record from asyncpg
    except (KeyError, TypeError):
        return {}
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except json.JSONDecodeError:
            return {}
    return raw if isinstance(raw, dict) else {}


def _draft_offer(saved: dict[str, Any]) -> list[str]:
    """The link opens the draft's document, saved when craft ran."""
    from app.harness.personal.resume.drafts import draft_text
    from app.harness.personal.resume.progress_closing import draft_link, paper_event

    text = draft_text(saved.get("drafts"))
    doc_id = str(saved.get("profile_document_id") or "")
    if not text:
        return []
    version = int(saved.get("draft_version") or 1)
    said = [f"작성 중인 이력서 초안(v{version})이 있어요."]
    paper = paper_event("resume", version, text)
    if paper and (paper["heading"] or paper["lines"]):
        head = [f"# {paper['heading']}"] if paper["heading"] else []
        link = [f"> {draft_link(doc_id, '초안 전체 보기')} ›"] if doc_id else []
        said.append("\n" + "\n".join([*head, *paper["lines"], *link]))
    return said


# What the flow reads without being told: the resume pinned on the profile and the profile's GitHub links.
_HAS_MATERIAL = """SELECT
  EXISTS (SELECT 1 FROM profiles p JOIN sources s ON s.id = p.resume_source_id AND s.user_id = p.user_id
          WHERE p.user_id = $1)
  OR EXISTS (SELECT 1 FROM user_links WHERE user_id = $1 AND kind = 'github' AND ai_read
             AND deleted_at IS NULL) AS found"""
_TURN_MATERIAL = (
    "posting", "postingId", "requirements", "pages", "links", "attachments", "documentId",
    "document", "markdown", "text", "github",
)
_NOTHING_NOTE = (
    "[시스템] 아직 서류를 쓸 자료가 없어요. 카드는 나가지 않았어요. "
    "한 번의 짧은 답으로, 서류를 쓰려면 이력서 파일을 올리거나 "
    "경력과 경험을 메시지에 적어 달라고 말해요. "
    "공고 링크가 있으면 같이 보내 달라고 덧붙여요. 만들었다거나 시작했다고 말하지 않아요."
)
_CHOOSE_NOTE = (
    "[시스템] 어떤 자료로 쓸지 아직 몰라요. 카드는 나가지 않았어요. "
    "files의 이름을 보여 주고 어떤 파일로 쓸지 한 번의 짧은 답으로 물어봐요. "
    "사용자가 고르면 그 파일의 id를 source_ids에 넣어 start_document를 다시 불러요. "
    "사용자 대신 고르지 않아요. 만들었다거나 시작했다고 말하지 않아요."
)
_FILES_SHOWN = 10


async def _nothing_to_start_from(ctx: ToolContext) -> bool:
    """True only when it is certain; any doubt or failed read starts the flow."""
    if ctx.db is None or any(ctx.inputs.get(key) for key in _TURN_MATERIAL):
        return False
    if re.search(r"https?://", ctx.user_text or "", re.IGNORECASE):
        return False
    try:
        row = await ctx.db.q().fetchrow(_HAS_MATERIAL, UUID(str(ctx.user_id)))
        return row is not None and row["found"] is False
    except Exception:
        logging.getLogger(__name__).warning("materials not read", exc_info=True)
        return False


async def _turn_start(
    ctx: ToolContext, args: StartDocumentArgs, files: list[tuple[str, str]], experience: bool,
) -> dict[str, Any]:
    """The material of this turn, as the quick start takes it. A library file the person named, or the
    agent was told to use, counts as attached. With none of them and no experience typed, the person's
    one uploaded résumé is taken."""
    from app.harness.personal.resume.material import named_files, turn_material, uploaded_resume
    from app.harness.personal.resume.profile_document import resolve_uploaded_source

    turn = ctx.turn
    material = await turn_material(
        ctx.db,
        {"text": turn.get("text") or "", "context": turn.get("context"), "user_id": ctx.user_id},
        turn.get("posting_id"),
        turn.get("read"),
    )
    known = {file_id for file_id, _name in files}
    chosen = [str(item) for item in args.source_ids if str(item) in known]
    chosen += named_files(str(turn.get("text") or ""), files)
    material["attachments"] = list(dict.fromkeys([*material["attachments"], *chosen]))
    if not (material["attachments"] or material.get("documentId") or experience):
        material["attachments"] = await uploaded_resume(ctx.db, ctx.user_id)
    stamped = await resolve_uploaded_source(ctx.db, {"user_id": ctx.user_id, "inputs": material})
    return stamped.get("inputs") or material


async def _start_document(ctx: ToolContext, args: StartDocumentArgs) -> dict[str, Any] | Command[Any]:
    saved = _resume_saved(await _resume_row(ctx))
    # The agent speaks once after a flow ends; the turn's old request must not restart it
    # and wipe the result.
    finished = saved.get("job_id")
    if saved.get("status") == "done" and finished and finished == ctx.usage_job_id:
        return {
            "done": True,
            "note": "이 턴에 서류 작성을 끝냈어요. 사용자가 새 서류를 요청할 때만 다시 시작해요.",
        }
    if saved.get("status") == "active":
        choice: dict[str, Any] = {
            "type": "choice",
            "id": start_document_choice_id(ctx.conversation_id, ctx.job_id),
            "kind": "RESUME_GATE",
            "gate": "start_document",
            "title": "이어서 작성할까요?",
            "options": [
                {"id": "continue", "label": "이어서 작성하기"},
                {"id": "cancel", "label": "새로 시작하기"},
            ],
        }
        for line in _draft_offer(saved):
            emit({"token": line})
        await insert_chat_approval(ctx.db, ctx.user_id, ctx.conversation_id, choice, None)
        await ctx.db.q().execute(
            "UPDATE approvals SET tool_args = $2::jsonb WHERE id = $1",
            UUID(choice["id"]),
            {"gate": choice["gate"]},
        )
        waiting(choice["id"], "answer")
        emit(choice)
        return {"choice": choice}
    from app.harness.personal.resume.material import library_files

    files = await library_files(ctx.db, ctx.user_id)
    said = str(ctx.turn.get("text") or "")
    quotes = [
        quote.strip() for quote in args.experience_quotes
        if quote.strip() and quote.strip() in ctx.user_text
    ]
    experience = args.experience_in_message or bool(quotes)
    material = await _turn_start(ctx, args, files or [], experience)
    if (not experience and not any(material.get(key) for key in _TURN_MATERIAL)
            and files is not None and await _nothing_to_start_from(ctx)):
        if files:
            shown = [{"id": file_id, "fileName": name} for file_id, name in files[:_FILES_SHOWN]]
            return {"error": "CHOOSE_FILE", "files": shown, "note": _CHOOSE_NOTE}
        return {"error": "NOTHING_TO_START_FROM", "note": _NOTHING_NOTE}
    state: dict[str, Any] = {"status": "active", "phase": "mode_select"}
    if any(material.get(key) for key in (*_TURN_MATERIAL, "document_language")):
        state["inputs"] = material
    if args.targets:
        state["output_targets"] = [item for item in _DOCUMENT_TARGETS if item in args.targets]
    typed = "\n".join([*quotes, *([said] if args.experience_in_message else [])])
    if typed.strip():
        from app.harness.personal.resume.posting_input import merge_inputs

        state["inputs"] = merge_inputs(state.get("inputs") or {}, {"text": typed})
    await drop_flow_notes(ctx.db, ctx.conversation_id)
    await ctx.db.q().execute(
        "UPDATE conversations SET resume_state = $2::jsonb WHERE id = $1",
        ctx.conversation_id,
        json.dumps(state, ensure_ascii=False),
    )
    return enter_flow("resume_flow", resume=state)
