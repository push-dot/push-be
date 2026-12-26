"""The state of a turn and its inputs."""
from __future__ import annotations

import json
import logging
from datetime import datetime
from typing import TYPE_CHECKING, Any
from uuid import NAMESPACE_URL, UUID, uuid4, uuid5

from langchain_core.messages import (
    HumanMessage,
)

from app.domain import entities as ent
from app.domain.access_mode import AccessMode, resolve_access_mode
from app.harness.personal.resume.material import turn_material
from app.harness.source_text import (
    SOURCE_TEXT_PER_DOCUMENT_CAP,
    SOURCE_TEXT_TOTAL_CAP,
    SOURCE_TEXT_TRUNCATED,
    UNREAD_NOTES,
    UNREADABLE_NOTE,
    read_source_text,
)
from app.infrastructure.store_chat_jobs import assistant_message_id, user_message_id
from app.ingest.web_page import fetch_page_text

if TYPE_CHECKING:
    from app.db import DB


def _column(row: Any, key: str) -> Any:
    try:
        return row[key]
    except (KeyError, IndexError):
        return None


def _job_uuid(job_id: object) -> UUID | None:
    try:
        return UUID(str(job_id)) if job_id else None
    except ValueError:
        return None


def bot_context(row: Any) -> dict[str, Any] | None:
    """The bot a thread belongs to, as the model and the flow see it. Never read from a request."""
    kind = _column(row, "bot_kind")
    if kind is None:
        return None
    posting_id = _column(row, "bot_posting_id")
    bot_id = _column(row, "bot_id")
    return {
        "id": str(bot_id) if bot_id else None,
        "kind": str(kind),
        "name": str(_column(row, "bot_name") or ""),
        "company": str(_column(row, "bot_company") or ""),
        "postingId": str(posting_id) if posting_id else None,
        "postingTitle": _column(row, "bot_posting_title"),
    }


def _stable_ids(job_id: UUID | str | None) -> tuple[UUID, UUID, UUID]:
    if job_id:
        jid = job_id if isinstance(job_id, UUID) else UUID(str(job_id))
        base = "push:chat:" + str(jid)
        return (user_message_id(jid),
                assistant_message_id(jid),
                uuid5(NAMESPACE_URL, base + ":op"))
    return uuid4(), uuid4(), uuid4()


def _user_text(payload: dict[str, Any]) -> str:
    if payload.get("system_note"):
        return ""
    return payload.get("text") or ""


def _user_message(payload: dict[str, Any], conversation: Any, now: datetime) -> ent.Message:
    user_msg_id, _, op_id = _stable_ids(payload.get("job_id"))
    return ent.Message(
        id=user_msg_id, user_id=payload["user_id"], conversation_id=conversation.id,
        role="USER", text=_user_text(payload), attachments=[], operation_id=op_id,
        created_at=now)


def _saved_resume(raw: object) -> dict[str, Any]:
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except json.JSONDecodeError:
            return {}
    return raw if isinstance(raw, dict) else {}


def _resume_state(payload: dict[str, Any], conversation: dict[str, Any]) -> dict[str, Any]:
    saved = _saved_resume(conversation.get("resume_state"))
    mode = resolve_access_mode(payload.get("access_mode"), None)
    return {
        "status": saved.get("status") or "active",
        "phase": saved.get("phase") or "mode_select",
        "work_mode": saved.get("work_mode"),
        "scenario": saved.get("scenario"),
        "inputs": saved.get("inputs") or {},
        "analysis": saved.get("analysis") or {},
        "strategy": saved.get("strategy") or {},
        "drafts": saved.get("drafts") or {},
        "review": saved.get("review") or {},
        "template": saved.get("template"),
        "artifacts": saved.get("artifacts") or {},
        "warnings": saved.get("warnings") or [],
        "access_mode": mode.value,
        "origin": str(payload.get("origin") or "user_turn"),
        "conversation_id": str(payload.get("conversation_id") or ""),
        "user_id": str(payload.get("user_id") or ""),
        "job_id": str(payload.get("job_id") or ""),
        "profile_document_id": saved.get("profile_document_id") or "",
        "intake_asks": int(saved.get("intake_asks") or 0),
        "gate_epoch": int(saved.get("gate_epoch") or 0),
        "fit_from": saved.get("fit_from"),
        "fit_to": saved.get("fit_to"),
    }


def _user_message_id(job_id: UUID | str | None) -> str | None:
    """The persisted user message id; a retried job replaces its HumanMessage instead of adding one."""
    if not job_id:
        return None
    try:
        return str(_stable_ids(job_id)[0])
    except ValueError:
        return None


def _state(payload: dict[str, Any], conversation: dict[str, Any]) -> dict[str, Any]:
    text = payload.get("text") or ""
    mode = resolve_access_mode(payload.get("access_mode"), None)
    company_id = conversation.get("company_id")
    if company_id and mode is AccessMode.BYPASS:
        # A company's postings, offers and posts reach people outside it: one member's
        # "바로 실행" never skips their card (api-spec:821).
        mode = AccessMode.AUTO
    message_id = _user_message_id(payload.get("job_id"))
    return {
        "messages": [HumanMessage(content=text, id=message_id)] if text else [],
        "user_id": str(payload.get("user_id") or ""),
        "company_id": None if not company_id else str(company_id),
        "conversation_id": str(payload.get("conversation_id") or ""),
        "job_id": str(payload.get("job_id") or ""),
        "access_mode": mode.value,
        "origin": str(payload.get("origin") or "user_turn"),
        "tool_calls_used": 0,
        "declines": 0,
        "declined_tools": [],
        "tool_seen": {},
        "tool_cache": {},
        "force_text": False,
        "final_attempt": bool(payload.get("final_attempt", False)),
        "bot": conversation.get("bot"),
        "own_posting": conversation.get("own_posting"),
    }


_RESUME_KEYS = (
    "status", "phase", "work_mode", "scenario", "inputs", "analysis", "strategy",
    "drafts", "review", "template", "artifacts", "output_targets", "tone", "warnings",
    "approach", "bottleneck_level", "prevention_categories", "blueprints",
    "profile_document_id", "intake_asks", "gate_epoch", "fit_from", "fit_to",
)


async def _evidence_text(db: DB, user_id: UUID | str | None, ids: list[str]) -> str:
    """Attached source text for a plain chat turn, capped per document and in total."""
    parts: list[str] = []
    total = 0
    for raw in ids:
        try:
            found = await read_source_text(db, user_id, raw)
        except Exception as exc:
            logging.getLogger(__name__).warning("attached file not read: %s", type(exc).__name__)
            found = {"error": "TRY_AGAIN", "note": UNREAD_NOTES["TRY_AGAIN"]}
        if found is None:
            continue
        if found.get("error"):
            code = found["error"]
            said = UNREADABLE_NOTE if code == "UNREADABLE_SOURCE" else f"{code} {found.get('note', '')}".rstrip()
            parts.append(f"{raw}: {said}")
            continue
        text = str(found.get("text") or "")
        if len(text) > SOURCE_TEXT_PER_DOCUMENT_CAP:
            text = text[:SOURCE_TEXT_PER_DOCUMENT_CAP] + SOURCE_TEXT_TRUNCATED
        remaining = SOURCE_TEXT_TOTAL_CAP - total
        if remaining <= 0:
            break
        if len(text) > remaining:
            text = text[:remaining] + SOURCE_TEXT_TRUNCATED
        parts.append(f"### {found.get('title') or raw} (document_id: {raw})\n{text}")
        total += len(text)
    return "\n\n".join(parts)


async def _turn_inputs(payload: dict[str, Any], db: DB | None = None, posting_id: object = None) -> dict[str, Any]:
    return await turn_material(db, payload, posting_id, fetch=fetch_page_text)
