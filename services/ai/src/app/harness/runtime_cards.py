"""Open cards: what answers them, what closes them and what already ran."""
from __future__ import annotations

import json
from types import SimpleNamespace
from typing import TYPE_CHECKING, Any
from uuid import UUID

from langchain_core.messages import (
    AIMessage,
    RemoveMessage,
    ToolMessage,
)

from app.framework.untrusted import as_data
from app.harness.personal.code_session import (
    OPEN_CODE_GATE,
)
from app.harness.personal.resume.turn_intent import (
    _ANSWER_WORDS,
)
from app.harness.policy import Tier
from app.harness.runtime_state import (
    _user_message_id,
)
from app.harness.tool_events import _open_calls

if TYPE_CHECKING:
    from app.db import DB
    from app.harness.tools import HarnessSpec


def _evidence_added_note(args: dict[str, Any]) -> str:
    summary = str(args.get("summary") or "").strip()[:1500]
    return (
        "[시스템] 사용자가 방금 Code에서 만든 프로젝트를 경력에 넣었어요. "
        f"evidenceId={args.get('evidenceId', '')}. 내용: {summary}\n"
        "이 대화에서 준비하던 공고가 있으면, 그 공고에 맞춘 이력서에 이 프로젝트를 넣는 수정을 "
        "edit_document로 제안해요(공고 id를 넣어 공고용 사본을 고쳐요). "
        "이력서가 없거나 공고가 없으면 한두 문장으로 경력에 저장됐다고만 알려요. "
        "이 안내문은 사용자에게 보이지 않아요. 인용하지 마요."
    )


LOOP_RETRY_NOTE = (
    "같은 도구를 같은 값으로 여러 번 불러서 멈췄어요. "
    "이번에는 다른 도구나 다른 값으로 방법을 바꿔서 다시 해 주세요."
)


RESULT_UNKNOWN = {
    "error": "RESULT_UNKNOWN",
    "note": "이 작업이 끝났는지 알 수 없어요. 다시 실행하지 말고, 확인이 필요하다고 사용자에게 말해요.",
}


OFFER_YES_NOTE = (
    "사용자가 확인 카드에서 \"네\"를 눌렀어요. 아래 내용을 지금 확인하고 결과를 알려 줘요. "
    "확인 카드를 다시 띄우지 않아요."
)


def _offer_yes_note(title: str, question: str) -> str:
    """The card's words are the model's own, maybe written after an outside page: data, not orders."""
    words = "\n".join(part for part in (title, question) if part)
    return f"{OFFER_YES_NOTE}\n{as_data(words, 'offer_card')}" if words else OFFER_YES_NOTE


_CLOSED = {"status": "cancelled"}


def _open_card_note(title: str, labels: list[str]) -> str:
    """For a turn where the small check could not say whether the message was meant for the open card."""
    card = as_data("\n".join([title, *(f"- {label}" for label in labels)]), "open_card")
    return (
        "이 메시지를 받기 전에 서류 작업 카드가 열려 있었고, 이제 닫혔어요. 메시지가 카드에 대한 답인지는 확인하지 못했어요.\n"
        f"{card}\n"
        "사용자의 메시지에 답해요. 다른 요청이면 그 요청만 처리하고 카드 질문은 다시 하지 않아요. "
        "카드에 대한 답이 분명할 때만 start_document로 서류 작성을 다시 열어요.")


def _answers_gate(text: str) -> bool:
    return text.strip().startswith(_ANSWER_WORDS)


def _without_flow(snapshot: Any) -> SimpleNamespace:
    """The snapshot as the new request sees it: the flow the closed card belonged to is over."""
    values = {**(getattr(snapshot, "values", None) or {}), "resume": dict(_CLOSED)}
    return SimpleNamespace(values=values, tasks=(), next=())


def _gate_answer(resume: dict[str, Any]) -> dict[str, Any]:
    answer = {"option_id": resume.get("optionId")}
    # A vault card's answer carries the id of the secret it saved, never a value.
    if isinstance(resume.get("secretRef"), str):
        answer["secret_ref"] = resume["secretRef"]
    ids = resume.get("optionIds")
    if isinstance(ids, list) and ids:
        answer["option_ids"] = [str(item) for item in ids]
    return answer


def _pending(snapshot: Any) -> dict[str, Any] | None:
    for task in getattr(snapshot, "tasks", ()) or ():
        for item in getattr(task, "interrupts", ()) or ():
            if isinstance(item.value, dict):
                return item.value
    return None


def _option_labels(raw: object) -> list[str]:
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except json.JSONDecodeError:
            return []
    if not isinstance(raw, list):
        return []
    labels = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        label = str(item.get("label") or "").strip()
        if label:
            labels.append(label)
    return labels


def _already_ran(snapshot: Any, job_id: UUID | str | None) -> bool:
    """This job's own message is in the thread: a retry of a turn that already ran (a worker
    restart). Its text is the question that opened the waiting gate, never an answer to it."""
    mine = _user_message_id(job_id)
    messages = (getattr(snapshot, "values", None) or {}).get("messages") or []
    return mine is not None and any(getattr(m, "id", None) == mine for m in messages)


def _stale_answers(snapshot: Any, job_id: UUID | str | None) -> list[Any]:
    """Removals for the text answers of this job's earlier run: a model that sees its own answer
    comments on it instead of answering again."""
    messages = (getattr(snapshot, "values", None) or {}).get("messages") or []
    mine = _user_message_id(job_id)
    start = next((i for i, m in enumerate(messages) if getattr(m, "id", None) == mine), None)
    if mine is None or start is None:
        return []
    return [RemoveMessage(id=m.id) for m in messages[start + 1:]
            if isinstance(m, AIMessage) and not m.tool_calls and m.id]


def _rejections(values: dict[str, Any], result: dict[str, Any] | None = None, *,
                tiers: dict[str, Tier] | None = None,
                write_result: dict[str, Any] | None = None) -> list[Any]:
    content = json.dumps(result or {"rejected": True})
    messages = []
    for call in _open_calls(values):
        answer = content
        if write_result is not None and tiers is not None \
                and tiers.get(call["name"]) in (Tier.SAFE_WRITE, Tier.RISKY_WRITE):
            answer = json.dumps(write_result)
        messages.append(ToolMessage(content=answer, tool_call_id=call["id"]))
    return messages


async def _is_pending(db: DB, approval_id: str) -> bool:
    row = await db.q().fetchrow(
        "SELECT status FROM approvals WHERE id = $1", UUID(approval_id))
    return row is not None and str(row["status"]) == "PENDING"


async def _stored_gate(db: DB, approval_id: UUID | str | None) -> str:
    if not approval_id:
        return ""
    # A failed read is raised: the job is tried again, never run as if the card were another one.
    row = await db.q().fetchrow(
        "SELECT tool_args FROM approvals WHERE id = $1", UUID(str(approval_id)))
    if not row:
        return ""
    try:
        raw = row["tool_args"]
    except (KeyError, TypeError):
        return ""
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except json.JSONDecodeError:
            return ""
    if isinstance(raw, dict):
        return str(raw.get("gate") or "")
    return ""


async def _stored_card(db: DB, approval_id: UUID | str | None) -> tuple[str, dict[str, Any]]:
    if not approval_id:
        return "", {}
    # A failed read is raised: the job is tried again, never run as if the card were another one.
    row = await db.q().fetchrow(
        "SELECT kind, tool_args FROM approvals WHERE id = $1", UUID(str(approval_id)))
    if not row:
        return "", {}
    try:
        kind = row["kind"]
        raw = row["tool_args"]
    except (KeyError, TypeError):
        return "", {}
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except json.JSONDecodeError:
            return "", {}
    if raw is None:
        return str(kind or ""), {}
    if not isinstance(raw, dict):
        return "", {}
    return str(kind or ""), raw


async def _approval_card(db: DB, approval_id: Any) -> tuple[str, list[str]]:
    if not approval_id:
        return "", []
    try:
        row = await db.q().fetchrow(
            "SELECT title, options FROM approvals WHERE id = $1", UUID(str(approval_id)))
    except Exception:
        return "", []
    if not row:
        return "", []
    try:
        title = row["title"]
    except (KeyError, IndexError, TypeError):
        title = None
    try:
        options = row["options"]
    except (KeyError, IndexError, TypeError):
        options = None
    return str(title or "").strip(), _option_labels(options)


async def _card_prompt(db: DB, waiting: dict[str, Any] | None) -> tuple[str, list[str]]:
    """The open card's question and option labels, for deciding whether text belongs to it."""
    if waiting is None:
        return "이력서 작업", []
    title = str(waiting.get("title") or "").strip()
    labels = _option_labels(waiting.get("options"))
    if not title or not labels:
        stored_title, stored_labels = await _approval_card(db, waiting.get("approval_id"))
        title = title or stored_title
        labels = labels or stored_labels
    return title or "이력서 작업", labels


async def _close_code_cards(db: DB, conversation_id: UUID | str) -> None:
    """A new message closes a Code-or-close card nobody tapped; the plan above it stays."""
    await db.q().execute(
        "UPDATE approvals SET status = 'SUPERSEDED', updated_at = now(), "
        "revision = revision + 1 WHERE conversation_id = $1 AND status = 'PENDING' "
        "AND tool_args->>'gate' = $2",
        UUID(str(conversation_id)),
        OPEN_CODE_GATE,
    )


async def _close_card(db: DB, approval_id: UUID | str | None, conversation_id: UUID | str | None) -> None:
    """The card the user left unanswered, and the flow it belonged to, end here."""
    if approval_id:
        await db.q().execute(
            "UPDATE approvals SET status = CASE WHEN kind IN ('RESUME_GATE', 'EMPLOYER_GATE') "
            "THEN 'SUPERSEDED' ELSE 'REJECTED' END, "
            "updated_at = now(), revision = revision + 1 "
            "WHERE id = $1 AND status = 'PENDING'",
            UUID(str(approval_id)),
        )
    await db.q().execute(
        "UPDATE conversations SET resume_state = $2::jsonb WHERE id = $1",
        conversation_id,
        json.dumps(_CLOSED, ensure_ascii=False),
    )


async def _supersede_choices(db: DB, conversation_id: Any) -> None:
    """O-60: a new message passes by open choice cards. They are not refusals."""
    await db.q().execute(
        "UPDATE approvals SET status = 'SUPERSEDED', updated_at = now(), "
        "revision = revision + 1 WHERE conversation_id = $1 AND status = 'PENDING' "
        "AND kind IN ('RESUME_GATE', 'EMPLOYER_GATE')",
        conversation_id,
    )


async def _reject_waiting(db: DB, conversation_id: UUID | str) -> None:
    await db.q().execute(
        "UPDATE approvals SET status = 'REJECTED', updated_at = now(), revision = revision + 1 "
        "WHERE conversation_id = $1 AND status = 'PENDING' AND kind NOT IN ('RESUME_GATE', 'EMPLOYER_GATE') "
        "AND (kind = 'TOOL_ACTION' OR job_id IS NOT NULL)",
        conversation_id,
    )


async def _answer_gate(db: DB, approval_id: UUID | str | None) -> None:
    if not approval_id:
        return
    await db.q().execute(
        "UPDATE approvals SET status = 'APPROVED', decided_at = now(), updated_at = now(), "
        "revision = revision + 1 WHERE id = $1 AND status = 'PENDING'",
        UUID(str(approval_id)),
    )


async def _card_tap(
    db: DB, spec: HarnessSpec, payload: dict[str, Any], waiting: Any, resume: dict[str, Any]
) -> tuple[dict[str, Any], dict[str, Any], str, str | None] | None:
    """(payload, resume, text, code tap) after a tap on a stored card; None when the tap ends here."""
    text = payload.get("text") or ""
    code_tap = None
    kind, card_args = await _stored_card(db, resume.get("approvalId"))
    if kind == "EVIDENCE_DRAFT":
        if spec.id != "personal" or resume.get("optionId") != "add":
            return None
        text = _evidence_added_note(card_args)
        payload = {**payload, "text": text, "resume": {}, "system_note": True}
        resume = {}
    if kind == "LOOP_GUARD":
        if resume.get("optionId") != "retry_other":
            return None
        text = LOOP_RETRY_NOTE
        payload = {**payload, "text": text, "resume": {}, "system_note": True}
        resume = {}
    if kind == "CHECK_OFFER":
        if resume.get("optionId") != "yes":
            return None
        title = str(card_args.get("title") or "")
        if not title:
            title, _ = await _approval_card(db, resume.get("approvalId"))
        text = _offer_yes_note(title, str(card_args.get("question") or ""))
        # The intent core carries over from the last message would start a flow instead.
        payload = {**payload, "text": text, "resume": {}, "system_note": True, "intent": None}
        resume = {}
    if await _stored_gate(db, resume.get("approvalId")) == "start_document":
        if resume.get("optionId") != "cancel":
            return None
        if waiting is None:
            await db.q().execute(
                "UPDATE conversations SET resume_state = $2::jsonb WHERE id = $1",
                payload["conversation_id"],
                json.dumps({"status": "cancelled"}, ensure_ascii=False),
            )
            return None
        resume["optionId"] = "cancel"
    if await _stored_gate(db, resume.get("approvalId")) == OPEN_CODE_GATE:
        # The card answer is enough: no user message is made for the tap. "닫기" keeps the plan
        # and ends here; "Code로 만들기" opens the session from the plan on the card.
        if resume.get("optionId") != "code":
            return None
        code_tap = str(resume["approvalId"])
        text = ""
        payload = {**payload, "text": "", "resume": {}}
        resume = {}
    return payload, resume, text, code_tap
