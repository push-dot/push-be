from __future__ import annotations

import asyncio
import json
import logging
import time
from types import SimpleNamespace
from typing import Any
from datetime import UTC, datetime, timezone
from uuid import NAMESPACE_URL, UUID, uuid4, uuid5

from langchain_core.messages import AIMessage, HumanMessage, RemoveMessage, SystemMessage, ToolMessage
from langgraph.errors import GraphRecursionError
from langgraph.types import Command

from app.domain import entities as ent
from app.domain.a2ui import CARD_KINDS
from app.domain.quick_starts import quick_start_seed
from app.domain.access_mode import AccessMode, resolve_access_mode
from app.domain.errors import EMPTY_REPLY, FAILED_REPLY, INTERNAL, PROVIDER_ERROR, DomainError
from app.domain.ui_text import english, english_text
from app.framework.log_event import TURN_DONE, log_event
from app.framework.models import _content
from app.framework.tasks import MEMORY_SAVE, side_by_side, spawn
from app.framework.turn_times import mark, note
from app.framework.untrusted import as_data, strip_exfil
from app.harness.document_edits import env_core
from app.harness.consent import require_consent
from app.harness.graph import (
    RECURSION_LIMIT, _open_calls, _seen_text, build_harness_graph, quick_start_resume,
)
from app.harness.evidence_loop import stats
from app.harness.model import GateModel, StubModel, settle_turn
from app.harness.binding import bound_core, bound_services
from app.harness.personal.prompt import made_for_note
from app.harness.personal.code_session import (
    OPEN_CODE_GATE, code_build_card_request, code_session_request)
from app.harness.personal.resume.graph import (
    DECISION_GATES,
    _pasted_material,
    _remember_pasted_posting,
    merge_inputs,
)
from app.harness.personal.resume.profile_document import resolve_uploaded_source
from app.harness.personal.resume.turn_intent import (
    _ANSWER_WORDS, about_flow, obvious_flow_reply,
)
from app.harness.personal.resume.subject import (
    own_material, resume_request, saved_for_turn, turn_links, turn_posting,
)
from app.harness.personal.connections import unconnected
from app.harness.personal.terms import terms_apply
from app.harness.personal.memory_consent import switch_state
from app.harness.personal.upcoming import upcoming_context
from app.harness.policy import Tier
from app.harness.reply_lang import app_lang, lang_of_turn, named_document_language, turn_lang
from app.harness.router import select_harness
from app.harness.source_text import (
    SOURCE_TEXT_PER_DOCUMENT_CAP,
    SOURCE_TEXT_TOTAL_CAP,
    SOURCE_TEXT_TRUNCATED,
    UNREAD_NOTES,
    UNREADABLE_NOTE,
    read_source_text,
)
from app.harness.sources import TurnSources, current_sources, listed
from app.harness.status import THINKING, Run, current_run, waiting_event, wire_time
from app.harness.turn import drop_flow_notes, turn_model
from app.infrastructure.store_chat_jobs import assistant_message_id, user_message_id
from app.ingest.web_page import fetch_page_text
from app.jsonutil import to_jsonable


_PLACEHOLDER_TITLES = {"새 채팅", "New chat", ""}
_TEXT_GATES = ("RESUME_GATE", "EMPLOYER_GATE")
_POSTING_TEXT_CAP = 6000
_PAGES_PER_TURN = 2
# The save runs after the answer, so this holds no one up; after this long it is given up.
_INPUT_KEYS = ("pages", "attachments", "documentId", "postingId", "github", "links")


def _column(row: Any, key: str) -> Any:
    try:
        return row[key]
    except (KeyError, IndexError):
        return None


async def _shield_settle_turn(coro) -> None:
    """Finish usage settle/release when the stream generator is torn down on shutdown."""
    task = spawn(coro, name="runtime.settle_turn")
    try:
        await asyncio.shield(task)
    except asyncio.CancelledError:
        await task
        raise


def _job_uuid(job_id: object) -> UUID | None:
    try:
        return UUID(str(job_id)) if job_id else None
    except ValueError:
        return None


def _json_list(raw: object) -> list[Any]:
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except json.JSONDecodeError:
            return []
    return raw if isinstance(raw, list) else []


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


def _stable_ids(job_id) -> tuple:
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


def _evidence_added_note(args: dict) -> str:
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


def _saved_resume(raw) -> dict:
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except json.JSONDecodeError:
            return {}
    return raw if isinstance(raw, dict) else {}


def _resume_state(payload: dict, conversation: dict) -> dict:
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


def _user_message_id(job_id) -> str | None:
    """The persisted user message id; a retried job replaces its HumanMessage instead of adding one."""
    if not job_id:
        return None
    try:
        return str(_stable_ids(job_id)[0])
    except ValueError:
        return None


def _state(payload: dict, conversation: dict) -> dict:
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


def _without_flow(snapshot):
    """The snapshot as the new request sees it: the flow the closed card belonged to is over."""
    values = {**(getattr(snapshot, "values", None) or {}), "resume": dict(_CLOSED)}
    return SimpleNamespace(values=values, tasks=(), next=())


def _gate_answer(resume: dict) -> dict:
    answer = {"option_id": resume.get("optionId")}
    # A vault card's answer carries the id of the secret it saved, never a value.
    if isinstance(resume.get("secretRef"), str):
        answer["secret_ref"] = resume["secretRef"]
    ids = resume.get("optionIds")
    if isinstance(ids, list) and ids:
        answer["option_ids"] = [str(item) for item in ids]
    return answer


async def _evidence_text(db, user_id, ids: list[str]) -> str:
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


async def _turn_inputs(payload: dict) -> dict:
    context = payload.get("context") if isinstance(payload.get("context"), dict) else {}
    links = turn_links(payload)
    # GitHub links go to the GitHub step, so they never take one of the turn's page reads.
    github = [url for url in links if own_material(url)]
    others = [url for url in links if not own_material(url)]
    urls = others[:_PAGES_PER_TURN]
    bodies = await asyncio.gather(*(fetch_page_text(url) for url in urls), return_exceptions=True)
    pages = {}
    for url, body in zip(urls, bodies):
        if isinstance(body, BaseException):
            logging.getLogger(__name__).warning("page prefetch failed", exc_info=body)
            # Keep the link so the resume flow knows a posting was given but could not be read.
            pages[url] = ""
        else:
            pages[url] = body
    incoming = {"pages": pages, "attachments": [str(item) for item in context.get("evidenceIds") or []]}
    document_id = context.get("documentId")
    if document_id:
        incoming["documentId"] = str(document_id)
    if github:
        incoming["github"] = github
    # Links past the prefetched ones stay openable: the flow's open_page reads them on demand.
    if others[_PAGES_PER_TURN:]:
        incoming["links"] = others[_PAGES_PER_TURN:]
    return incoming


def _pending(snapshot) -> dict | None:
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


def _already_ran(snapshot, job_id) -> bool:
    """This job's own message is in the thread: a retry of a turn that already ran (a worker
    restart). Its text is the question that opened the waiting gate, never an answer to it."""
    mine = _user_message_id(job_id)
    messages = (getattr(snapshot, "values", None) or {}).get("messages") or []
    return mine is not None and any(getattr(m, "id", None) == mine for m in messages)


def _stale_answers(snapshot, job_id) -> list:
    """Removals for the text answers of this job's earlier run: a model that sees its own answer
    comments on it instead of answering again."""
    messages = (getattr(snapshot, "values", None) or {}).get("messages") or []
    mine = _user_message_id(job_id)
    start = next((i for i, m in enumerate(messages) if getattr(m, "id", None) == mine), None)
    if mine is None or start is None:
        return []
    return [RemoveMessage(id=m.id) for m in messages[start + 1:]
            if isinstance(m, AIMessage) and not m.tool_calls and m.id]


def _rejections(values: dict, result: dict | None = None, *,
                tiers: dict[str, Tier] | None = None,
                write_result: dict | None = None) -> list:
    content = json.dumps(result or {"rejected": True})
    messages = []
    for call in _open_calls(values):
        answer = content
        if write_result is not None and tiers is not None \
                and tiers.get(call["name"]) in (Tier.SAFE_WRITE, Tier.RISKY_WRITE):
            answer = json.dumps(write_result)
        messages.append(ToolMessage(content=answer, tool_call_id=call["id"]))
    return messages


def _final_text(values: dict) -> str:
    for message in reversed(values.get("messages") or []):
        if isinstance(message, AIMessage):
            return _content(message)
    return ""


def _flow_reply(snapshot) -> tuple[str, str]:
    for task in getattr(snapshot, "tasks", ()) or ():
        values = getattr(getattr(task, "state", None), "values", None) or {}
        if not values.get("reply") and isinstance(values.get("flow"), dict):
            values = values["flow"]  # an employer flow keeps its reply in the flow dict
        reply = values.get("reply") or ""
        if isinstance(reply, str) and reply:
            return reply, str(values.get("reply_job") or "")
    return "", ""


# The app's own lines. What they say when live is also what is stored and read again.
_APP_LINES = frozenset({"status", "tool"})


def _localized(mode: str, chunk: Any, lang: str) -> Any:
    """What leaves for the user. The app's own lines are in the app's language (app_lang); the
    rest is in the turn's (`lang`). A card keeps its stored Korean and says its language, so
    a2ui.py draws the same surface live and on replay."""
    if mode != "custom" or not isinstance(chunk, dict):
        return chunk
    if chunk.get("type") in _APP_LINES:
        return english(chunk) if app_lang.get() == "en" else chunk
    if lang != "en":
        return chunk
    if "token" in chunk:
        return {**chunk, "token": english_text(str(chunk["token"]))}
    if chunk.get("type") in CARD_KINDS:
        return {**chunk, "lang": "en"}
    return english(chunk)


class HarnessRuntime:
    def __init__(self, svc, model_cls=None, http_async_client=None):
        self.svc = svc
        self._core = env_core()
        self._compiled: dict = {}
        self._model_cls = model_cls
        self._http_async_client = http_async_client

    def _graph(self, spec):
        cached = self._compiled.get(spec.id)
        if cached is not None and cached[0] is spec:
            return cached[1]
        graph = build_harness_graph(
            spec,
            self.svc._checkpointer,
            model=None,
            db=self.svc.db,
            core=self._core,
        )
        self._compiled[spec.id] = (spec, graph)
        return graph

    def get_graph(self):
        from app.harness.registry import REGISTRY
        return self._graph(REGISTRY["personal"]).get_graph()

    async def _conversation(self, payload: dict) -> dict:
        context = payload.get("context") if isinstance(payload.get("context"), dict) else {}
        # company_id comes only from the conversation row: a payload or context value would let
        # whoever writes the job pick the company. A failed read runs no company harness.
        found = {"company_id": None, "resume_state": context.get("resume_state")}
        try:
            row = await self.svc.db.q().fetchrow(
                "SELECT c.company_id, c.resume_state, c.posting_id, c.application_id, c.bot_id, "
                "b.kind AS bot_kind, b.display_name AS bot_name, b.company_name AS bot_company, "
                "b.posting_id AS bot_posting_id, p.title AS bot_posting_title, "
                "op.title AS own_posting_title, "
                "(SELECT j.created_at FROM ai_jobs j WHERE j.id = $2) AS job_created_at "
                "FROM conversations c "
                "LEFT JOIN bots b ON b.id = c.bot_id AND b.deleted_at IS NULL "
                "LEFT JOIN job_postings p ON p.id = b.posting_id "
                # Another company's posting (a reference to write from) never joins.
                "LEFT JOIN job_postings op ON op.id = c.posting_id "
                "AND c.company_id IS NOT NULL AND op.company_id = c.company_id "
                "WHERE c.id = $1",
                payload.get("conversation_id"),
                _job_uuid(payload.get("job_id")),
            )
        except Exception:
            logging.getLogger(__name__).warning("conversation read failed", exc_info=True)
            row = None
        if not row:
            return found
        if row["company_id"] is not None:
            found["company_id"] = row["company_id"]
        if row["resume_state"] is not None:
            found["resume_state"] = row["resume_state"]
        for key in ("posting_id", "application_id"):
            try:
                if row[key] is not None:
                    found[key] = str(row[key])
            except (KeyError, IndexError):
                continue
        found["bot"] = bot_context(row)
        own_title = _column(row, "own_posting_title")
        if own_title is not None and found.get("posting_id") and found["company_id"] is not None:
            found["own_posting"] = {"id": found["posting_id"], "title": str(own_title)}
        if _column(row, "job_created_at") is not None:
            found["job_created_at"] = row["job_created_at"]
        return found

    async def _posting_input(self, posting_id: object) -> dict[str, Any]:
        """The posting a turn works on, read by id: the flow has its text before any tool call."""
        try:
            row = await self.svc.db.q().fetchrow(
                "SELECT id, company, title, description, requirements, preferred, source_url "
                "FROM job_postings WHERE id = $1",
                UUID(str(posting_id)),
            )
        except Exception:
            logging.getLogger(__name__).warning("posting read failed", exc_info=True)
            row = None
        if not row:
            return {"postingId": str(posting_id)}
        posting = {
            "id": str(row["id"]),
            "company": row["company"],
            "title": row["title"],
            "description": (row["description"] or "")[:_POSTING_TEXT_CAP],
            "requirements": _json_list(row["requirements"]),
            "preferred": _json_list(row["preferred"]),
        }
        if row["source_url"]:
            posting["url"] = row["source_url"]
        return {"postingId": posting["id"], "posting": posting}

    async def _inputs(self, payload: dict[str, Any], posting_id: object = None) -> dict[str, Any]:
        raw = payload.get("context")
        context = raw if isinstance(raw, dict) else {}
        incoming = await _turn_inputs(payload)
        posting_id = posting_id or context.get("postingId")
        if posting_id:
            incoming.update(await self._posting_input(posting_id))
        named = named_document_language(str(payload.get("text") or ""))
        if named:
            incoming["document_language"] = named
        return incoming

    async def _open(self, payload):
        conversation = await self._conversation(payload)
        spec = select_harness(conversation)
        plan = None
        if spec.id == "employer":
            plan = await self._company_plan(conversation)
        return conversation, spec, self._graph(spec), plan

    async def _company_plan(self, conversation: dict):
        company_id = conversation.get("company_id")
        if company_id is None:
            return None
        try:
            return await self.svc.conversations.company_plan(company_id)
        except Exception:
            return None

    def _ai(self, payload: dict, spec, plan) -> ent.AiOptions | None:
        raw = payload.get("ai")
        if spec.id != "employer":
            from app.domain.managed_ai import with_managed_default
            raw = with_managed_default(raw)
            return ent.AiOptions(**raw) if raw else None
        from app.config import load_config
        from app.domain.employer_chat import apply_employer_turn
        gate = getattr(self.svc, "ai", None)
        cfg = gate._levers_config() if gate is not None and hasattr(gate, "_levers_config") else load_config()
        base = ent.AiOptions(**raw) if raw else ent.AiOptions(
            provider="OPENAI", model="managed", effort="LOW")
        return apply_employer_turn(base, plan, payload.get("intent"), cfg)

    def _model(self, payload: dict, ai, turn: dict):
        gate = getattr(self.svc, "ai", None)
        if ai is None or gate is None:
            return StubModel(payload.get("text") or "")
        return GateModel(gate, payload.get("user_id"), ai, payload.get("job_id"), turn,
                         cls=self._model_cls, http_async_client=self._http_async_client)

    async def astream(self, payload, config=None, stream_mode=None, **kwargs):
        conversation, spec, graph, plan = await self._open(payload)
        mark("opened")
        bot = conversation.get("bot")
        note(bot=str(bot.get("kind") or "") if isinstance(bot, dict) else spec.id)
        if spec.id == "personal":
            await require_consent(self.svc.db, payload.get("user_id"))
        from app.domain.employer_chat import bind_employer_plan, reset_employer_plan
        ai = self._ai(payload, spec, plan)
        turn: dict = {}
        started = conversation.get("job_created_at") or datetime.now(UTC)
        run = Run(str(payload.get("job_id") or ""), wire_time(started),
                  announce=conversation.get("bot") is not None,
                  user_id=str(payload.get("user_id") or ""))
        lang = await lang_of_turn(self.svc.db, payload) if spec.id == "personal" else "ko"
        mark("consent_lang")
        tokens = [
            (bound_services, bound_services.set(self.svc)),
            (turn_model, turn_model.set(self._model(payload, ai, turn))),
            (bound_core, bound_core.set(self._core)),
            (current_run, current_run.set(run)),
            (current_sources, current_sources.set(TurnSources())),
            (stats.current, stats.current.set(turn)),
            (turn_lang, turn_lang.set(lang)),
            (app_lang, app_lang.set("en" if payload.get("lang") == "en" else "ko")),
        ]
        plan_token = bind_employer_plan(plan or "") if spec.id == "employer" else None
        ok = False
        began = time.perf_counter()
        try:
            first = run.status("thinking", THINKING)
            if first is not None:
                yield "custom", _localized("custom", first, lang)
            async for item in self._chat_turn(
                    graph, payload, conversation, config, stream_mode, ai, turn, spec):
                yield item[0], _localized(item[0], item[1], lang)
            ok = True
        except DomainError as err:
            # What this turn has paid for decides what the failure text may say (harness/jobs.py).
            err.charged = any(turn.get(key) for key in ("spent", "input_tokens", "output_tokens", "unreported"))
            raise
        finally:
            logging.getLogger(__name__).info("turn stats %s", json.dumps(stats.summary(turn), ensure_ascii=False))
            bot = conversation.get("bot")
            log_event(
                TURN_DONE,
                job_id=str(payload.get("job_id") or ""),
                user_id=str(payload.get("user_id") or ""),
                conversation_id=str(payload.get("conversation_id") or ""),
                bot=str(bot.get("kind") or "") if isinstance(bot, dict) else "",
                ms=int((time.perf_counter() - began) * 1000),
                model_calls=sum(
                    int(row.get("calls") or 0)
                    for row in (turn.get("tiers") or {}).values()),
                stages=len(turn.get("stages") or []),
                ok=ok,
            )
            gate = getattr(self.svc, "ai", None)
            if gate is not None:
                await _shield_settle_turn(settle_turn(gate, turn, ok))
            if plan_token is not None:
                reset_employer_plan(plan_token)
            for var, token in reversed(tokens):
                var.reset(token)

    async def _chat_turn(self, graph, payload, conversation, config, stream_mode, ai, turn, spec):
        snapshot = await graph.aget_state(config)
        mark("state_read")
        waiting = _pending(snapshot)
        resume = dict(payload.get("resume") or {})
        # A card tap copies the origin of the run that showed the card, but the user is waiting for it.
        unasked = str(payload.get("origin") or "user_turn") != "user_turn" and not resume
        text = payload.get("text") or ""
        code_tap = None
        kind, card_args = await self._stored_card(resume.get("approvalId"))
        if kind == "EVIDENCE_DRAFT":
            if spec.id != "personal" or resume.get("optionId") != "add":
                return
            text = _evidence_added_note(card_args)
            payload = {**payload, "text": text, "resume": {}, "system_note": True}
            resume = {}
        if kind == "LOOP_GUARD":
            if resume.get("optionId") != "retry_other":
                return
            text = LOOP_RETRY_NOTE
            payload = {**payload, "text": text, "resume": {}, "system_note": True}
            resume = {}
        if kind == "CHECK_OFFER":
            if resume.get("optionId") != "yes":
                return
            title = str(card_args.get("title") or "")
            if not title:
                title, _ = await self._approval_card(resume.get("approvalId"))
            text = _offer_yes_note(title, str(card_args.get("question") or ""))
            # The intent core carries over from the last message would start a flow instead.
            payload = {**payload, "text": text, "resume": {}, "system_note": True, "intent": None}
            resume = {}
        if await self._stored_gate(resume.get("approvalId")) == "start_document":
            if resume.get("optionId") != "cancel":
                return
            if waiting is None:
                await self.svc.db.q().execute(
                    "UPDATE conversations SET resume_state = $2::jsonb WHERE id = $1",
                    payload["conversation_id"],
                    json.dumps({"status": "cancelled"}, ensure_ascii=False),
                )
                return
            resume["optionId"] = "cancel"
        if await self._stored_gate(resume.get("approvalId")) == OPEN_CODE_GATE:
            # The card answer is enough: no user message is made for the tap. "닫기" keeps the plan
            # and ends here; "Code로 만들기" opens the session from the plan on the card.
            if resume.get("optionId") != "code":
                return
            code_tap = str(resume["approvalId"])
            text = ""
            payload = {**payload, "text": "", "resume": {}}
            resume = {}
        code_request = (spec.id == "personal" and bool(text.strip()) and not payload.get("system_note")
                        and code_session_request(text))
        # read_failed waits for text with no card (no approval_id): its text is the posting.
        resume_card = (
            waiting is not None and waiting.get("kind") == "RESUME_GATE"
            and bool(waiting.get("approval_id"))
        )
        flowing_now = _saved_resume((snapshot.values or {}).get("resume")).get("status") == "active"
        other = False
        open_card = ""
        if (spec.id == "personal" and text.strip() and not code_request
                and not _already_ran(snapshot, payload.get("job_id"))
                and (resume_card or (waiting is None and flowing_now))):
            title, labels = await self._card_prompt(waiting)
            if not obvious_flow_reply(text, [*labels, *map(english_text, labels)]):
                about = await about_flow(turn_model.get(), title, labels, text)
                other = about is not True
                if about is None:
                    open_card = _open_card_note(title, labels)
        # A new message while a decision card waits closes the card; it is not an answer to it.
        # A message about something else closes a resume card the same way.
        closing = other or (
            waiting is not None and waiting.get("gate") in DECISION_GATES and bool(text.strip())
            and not resume.get("approvalId") and not _answers_gate(text)
            and not _already_ran(snapshot, payload.get("job_id"))
        )
        if resume.get("approvalId"):
            if waiting is None:
                if not snapshot.next:
                    return
                state = None
            else:
                state = Command(resume=_gate_answer(resume))
        elif (not closing and waiting is not None and waiting.get("kind") in _TEXT_GATES
              and _already_ran(snapshot, payload.get("job_id"))):
            return
        elif not closing and waiting is not None and waiting.get("kind") in _TEXT_GATES and text:
            await self._answer_gate(waiting.get("approval_id"))
            state = Command(resume={"text": text, **await self._inputs(payload)})
        elif not closing and waiting is not None and waiting.get("kind") in _TEXT_GATES:
            return
        else:
            state = _state(payload, conversation)
            if spec.id == "personal":
                asked = (state["messages"]
                         and str(state.get("origin") or "user_turn") == "user_turn")
                (state["unconnected"], state["memory_on"], state["terms_new"],
                 upcoming) = await side_by_side(
                    unconnected(self.svc.db, payload.get("user_id")),
                    switch_state(self.svc.db, payload.get("user_id")),
                    terms_apply(self.svc.db, payload.get("user_id")),
                    upcoming_context(
                        self.svc.db,
                        payload.get("user_id"),
                        payload.get("conversation_id"),
                        conversation,
                    ) if asked else asyncio.sleep(0),
                )
                mark("account_reads")
                if (run := current_run.get()) is not None:
                    run.memory_on = state["memory_on"]
                if upcoming:
                    state["messages"] = [
                        state["messages"][0],
                        SystemMessage(content=upcoming),
                        *state["messages"][1:],
                    ]
            if waiting is not None:
                await self._supersede_choices(payload["conversation_id"])
                await self._reject_waiting(payload["conversation_id"])
            if closing:
                await self._close_card(
                    waiting.get("approval_id") if waiting is not None else None,
                    payload["conversation_id"])
                # The closed flow takes its posting with it; "바로 지원해 줘" may be what closed it.
                flow = _saved_resume((snapshot.values or {}).get("resume"))
                if spec.id == "personal" and (made_for := made_for_note(flow)):
                    state["messages"] = [*state["messages"], SystemMessage(content=made_for)]
                conversation = {**conversation, "resume_state": _CLOSED}
                snapshot = _without_flow(snapshot)
                state["resume"] = dict(_CLOSED)
            if open_card:
                state["messages"] = [*state["messages"], SystemMessage(content=open_card)]
            # Heal calls a crashed turn left open too, or the provider rejects every later turn.
            crashed = None if waiting is not None else {"error": "TOOL_FAILED"}
            rerun = _already_ran(snapshot, payload.get("job_id"))
            state["messages"] = [*_rejections(
                snapshot.values, crashed,
                tiers={tool.name: tool.tier for tool in spec.tools},
                write_result=RESULT_UNKNOWN if rerun and crashed is not None else None,
            ), *(_stale_answers(snapshot, payload.get("job_id")) if rerun else []),
                *state["messages"]]
            if spec.start_flow is not None:
                start = spec.start_flow(payload, conversation)
                if start is not None:
                    state["start_flow"] = start
            flowing = _saved_resume((snapshot.values or {}).get("resume")).get("status") == "active"
            # Per-turn flag: set it false too, so a Code turn does not capture the next turn.
            state["code_request"] = code_request
            state["plan_ask"] = code_request and code_build_card_request(text)
            state["plan_write"] = False
            # A card tap is decided here, not by the model: the route opens Code from the plan.
            state["code_tap"] = code_tap
            if text.strip():
                await self._close_code_cards(payload["conversation_id"])
            if (spec.id == "personal" and flowing and waiting is None and text.strip()
                    and not code_request and not other):
                # A message mid-flow with no gate open steers the flow instead of going unread.
                state["steer"] = text
                if _pasted_material("analyze", text):
                    await _remember_pasted_posting(
                        self.svc.db, str(payload.get("user_id") or ""),
                        (snapshot.values or {}).get("resume"), text,
                    )
            if spec.id == "personal" and not flowing:
                saved = _saved_resume(conversation.get("resume_state"))
                context = payload.get("context") if isinstance(payload.get("context"), dict) else {}
                evidence_ids = [str(item) for item in context.get("evidenceIds") or []]
                if evidence_ids:
                    state["context"] = {
                        **context,
                        "evidenceText": await _evidence_text(
                            self.svc.db, payload.get("user_id"), evidence_ids
                        ),
                    }
                else:
                    state["context"] = context
                state["quick_start"] = None
                state["quick_start_done"] = False
                # Per-turn: the checkpoint keeps the last intent, which would restart an old
                # quick start.
                state["intent"] = None
                asked = not payload.get("intent") and resume_request(text, context)
                # A plain "이력서 만들어줘" with material is the posting quick start.
                intent = "match_posting" if asked else payload.get("intent")
                if saved.get("status") == "active":
                    seeded = _resume_state(payload, conversation)
                    incoming = await self._inputs(payload)
                    seeded["inputs"] = merge_inputs(seeded.get("inputs") or {}, incoming)
                    state["resume"] = seeded
                elif quick_start_resume(intent, saved) is not None:
                    state["intent"] = intent
                    posting = turn_posting(payload, conversation.get("bot"))
                    incoming = await self._inputs(payload, posting)
                    kept = saved_for_turn(saved, posting, turn_links(payload))
                    dropped = kept is not saved and bool(saved.get("inputs"))
                    if dropped:
                        await drop_flow_notes(self.svc.db, payload["conversation_id"])
                    base = dict(kept)
                    if (isinstance(base.get("inputs"), dict)
                            and "document_language" in base["inputs"]):
                        base["inputs"] = {key: value for key, value in base["inputs"].items()
                                          if key != "document_language"}
                    if (any(incoming.get(key) for key in _INPUT_KEYS)
                            or incoming.get("document_language")):
                        base["inputs"] = merge_inputs(base.get("inputs") or {}, incoming)
                    if asked:
                        # Naming an uploaded resume, as the agent's attachment route does,
                        # which a set intent skips.
                        stamped = await resolve_uploaded_source(
                            self.svc.db,
                            {"user_id": payload.get("user_id"), "inputs": base.get("inputs") or {}},
                        )
                        if stamped:
                            base["inputs"] = stamped["inputs"]
                    if base or dropped:
                        # Empty too when dropped: the checkpoint's old flow must not carry over.
                        state["resume"] = base
                elif quick_start_seed(payload.get("intent"), text, context) is not None:
                    state["intent"] = payload.get("intent")
        config = {**(config or {}), "recursion_limit": RECURSION_LIMIT}
        mark("turn_ready")
        interrupted = False
        done = None
        card_sent = False
        token_sent = False
        try:
            async for item in self._stream_graph(graph, state, config, stream_mode):
                if item[0] == "custom" and isinstance(item[1], dict):
                    if "token" in item[1]:
                        token_sent = True
                    if item[1].get("type") in CARD_KINDS:
                        card_sent = True
                    if item[1].get("type") == "done":
                        done = item[1]
                        interrupted = True
                        continue
                yield item
        except GraphRecursionError:
            raise DomainError(500, INTERNAL, "tool loop hit its step limit") from None
        after = await graph.aget_state(config, subgraphs=True)
        stored = _saved_resume((after.values or {}).get("resume"))
        if spec.id == "personal" and stored.get("status"):
            await self._save_resume_state(payload["conversation_id"], stored)
        operation = None
        seen = _seen_text(after.values or {})
        fallback = english_text(FAILED_REPLY) if turn_lang.get() == "en" else FAILED_REPLY
        failed_said = None
        if interrupted:
            reply, reply_job = _flow_reply(after)
            if turn_lang.get() == "en":
                reply = english_text(reply)
            # Stopping at a card is a complete turn; only a silent, card-less stop is a failure.
            if (not strip_exfil(reply, seen).strip()
                    and not (done or {}).get("awaiting") and not card_sent):
                failed_said = fallback
            elif reply and reply_job == str(payload.get("job_id") or ""):
                operation = await self._persist(payload, strip_exfil(reply, seen), ai, turn)
        else:
            reply = _final_text(after.values)
            if turn_lang.get() == "en":
                reply = english_text(reply)
            if not strip_exfil(reply, seen).strip() and not card_sent:
                failed_said = fallback
            else:
                operation = await self._persist(payload, strip_exfil(reply, seen), ai, turn)
        if failed_said is not None and unasked:
            # Nobody asked, so nobody is told: no text, no error, no push. The cause waives it.
            yield "custom", {"type": "done", "cause": EMPTY_REPLY}
            return
        if failed_said is not None:
            # Streamed before it is stored: the reader ends the turn here when the user stopped it.
            gap = "\n\n" if token_sent else ""
            yield "custom", {"token": gap + failed_said, "fallback": True}
            await self._persist(
                payload, failed_said, ai, turn,
                error=ent.OperationError(
                    code=PROVIDER_ERROR, message=failed_said, retryable=True))
            raise DomainError(
                502, PROVIDER_ERROR, failed_said,
                {"cause": EMPTY_REPLY, "retryable": True})
        if text.strip() and operation is None:
            # The turn ended at a card or in a flow with no reply: keep the typed text anyway.
            await self._persist_user_text(payload)
        if spec.id == "personal" and operation is not None:
            # Not awaited: the answer's end does not wait for the embedding server.
            spawn(self._remember_turn(payload, strip_exfil(reply, seen)), name=MEMORY_SAVE)
        run = current_run.get()
        if run is not None and run.offer and not (done or {}).get("awaiting"):
            # The app takes a tap only on the card the last waiting status names.
            if await self._is_pending(run.offer):
                status = waiting_event(run.offer, "answer")
                if status is not None:
                    yield "custom", status
        found = listed()
        if done is not None:
            extra = {"operation": to_jsonable(operation)} if operation is not None else {}
            if found:
                extra["sources"] = found
            yield "custom", {**done, **extra}
        elif operation is not None:
            chunk = {"operation": operation}
            if found:
                chunk["sources"] = found
            yield "values", chunk

    async def _is_pending(self, approval_id: str) -> bool:
        row = await self.svc.db.q().fetchrow(
            "SELECT status FROM approvals WHERE id = $1", UUID(approval_id))
        return row is not None and str(row["status"]) == "PENDING"

    async def _stored_gate(self, approval_id) -> str:
        if not approval_id:
            return ""
        try:
            row = await self.svc.db.q().fetchrow(
                "SELECT tool_args FROM approvals WHERE id = $1", UUID(str(approval_id)))
        except Exception:
            return ""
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

    async def _stored_card(self, approval_id) -> tuple[str, dict]:
        if not approval_id:
            return "", {}
        try:
            row = await self.svc.db.q().fetchrow(
                "SELECT kind, tool_args FROM approvals WHERE id = $1", UUID(str(approval_id)))
        except Exception:
            return "", {}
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

    async def _approval_card(self, approval_id: Any) -> tuple[str, list[str]]:
        if not approval_id:
            return "", []
        try:
            row = await self.svc.db.q().fetchrow(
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

    async def _card_prompt(self, waiting: dict[str, Any] | None) -> tuple[str, list[str]]:
        """The open card's question and option labels, for deciding whether text belongs to it."""
        if waiting is None:
            return "이력서 작업", []
        title = str(waiting.get("title") or "").strip()
        labels = _option_labels(waiting.get("options"))
        if not title or not labels:
            stored_title, stored_labels = await self._approval_card(waiting.get("approval_id"))
            title = title or stored_title
            labels = labels or stored_labels
        return title or "이력서 작업", labels

    async def _close_code_cards(self, conversation_id) -> None:
        """A new message closes a Code-or-close card nobody tapped; the plan above it stays."""
        await self.svc.db.q().execute(
            "UPDATE approvals SET status = 'SUPERSEDED', updated_at = now(), "
            "revision = revision + 1 WHERE conversation_id = $1 AND status = 'PENDING' "
            "AND tool_args->>'gate' = $2",
            UUID(str(conversation_id)),
            OPEN_CODE_GATE,
        )

    async def _close_card(self, approval_id, conversation_id) -> None:
        """The card the user left unanswered, and the flow it belonged to, end here."""
        if approval_id:
            await self.svc.db.q().execute(
                "UPDATE approvals SET status = CASE WHEN kind IN ('RESUME_GATE', 'EMPLOYER_GATE') "
                "THEN 'SUPERSEDED' ELSE 'REJECTED' END, "
                "updated_at = now(), revision = revision + 1 "
                "WHERE id = $1 AND status = 'PENDING'",
                UUID(str(approval_id)),
            )
        await self.svc.db.q().execute(
            "UPDATE conversations SET resume_state = $2::jsonb WHERE id = $1",
            conversation_id,
            json.dumps(_CLOSED, ensure_ascii=False),
        )

    async def _supersede_choices(self, conversation_id: Any) -> None:
        """O-60: a new message passes by open choice cards. They are not refusals."""
        await self.svc.db.q().execute(
            "UPDATE approvals SET status = 'SUPERSEDED', updated_at = now(), "
            "revision = revision + 1 WHERE conversation_id = $1 AND status = 'PENDING' "
            "AND kind IN ('RESUME_GATE', 'EMPLOYER_GATE')",
            conversation_id,
        )

    async def _reject_waiting(self, conversation_id) -> None:
        await self.svc.db.q().execute(
            "UPDATE approvals SET status = 'REJECTED', updated_at = now(), revision = revision + 1 "
            "WHERE conversation_id = $1 AND status = 'PENDING' AND kind NOT IN ('RESUME_GATE', 'EMPLOYER_GATE') "
            "AND (kind = 'TOOL_ACTION' OR job_id IS NOT NULL)",
            conversation_id,
        )

    async def _answer_gate(self, approval_id) -> None:
        if not approval_id:
            return
        await self.svc.db.q().execute(
            "UPDATE approvals SET status = 'APPROVED', decided_at = now(), updated_at = now(), "
            "revision = revision + 1 WHERE id = $1 AND status = 'PENDING'",
            UUID(str(approval_id)),
        )

    async def _save_resume_state(self, conversation_id, values: dict) -> None:
        saved = {key: values.get(key) for key in _RESUME_KEYS if key in values}
        await self.svc.db.q().execute(
            "UPDATE conversations SET resume_state = $2::jsonb WHERE id = $1",
            conversation_id,
            json.dumps(to_jsonable(saved), ensure_ascii=False),
        )

    async def _stream_graph(self, graph, state, config, stream_mode):
        # Employer flows are subgraph nodes: their events stream one namespace down. Only the root's
        # values are the turn's state, and a child's __interrupt__ would add a second done.
        async for namespace, mode, chunk in graph.astream(
                state, config, stream_mode=stream_mode or ["custom", "values"], subgraphs=True):
            if namespace and mode != "custom":
                continue
            yield mode, chunk
            if mode == "values" and isinstance(chunk, dict) and chunk.get("__interrupt__"):
                value = getattr(chunk["__interrupt__"][0], "value", None) or {}
                yield "custom", {"type": "done", "awaiting": value.get("awaiting") or "approval"}

    async def _remember_turn(self, payload: dict, reply: str) -> None:
        from app.harness.personal.conversation_memory import (
            SAVE_TIMEOUT_S, note_failed_save, remember_turn, self_hosted, shared_embedder)
        if not self_hosted():
            return
        try:
            await asyncio.wait_for(remember_turn(
                self.svc.db, shared_embedder(), payload.get("user_id"), payload.get("conversation_id"),
                _stable_ids(payload.get("job_id"))[1], _user_text(payload), reply), SAVE_TIMEOUT_S)
        except Exception:
            # The reply is already saved; a turn left out of memory only recalls less later.
            logging.getLogger(__name__).warning("conversation memory save failed", exc_info=True)
            note_failed_save()

    async def _persist_user_text(self, payload: dict[str, Any]) -> None:
        if not _user_text(payload):
            return
        svc = self.svc
        conversation = await svc.conversations.get(payload["user_id"], payload["conversation_id"])
        now = datetime.now(UTC)
        await svc.conversations.upsert_user_message(_user_message(payload, conversation, now))

    async def _persist(
        self, payload: dict, reply: str, ai, turn: dict,
        error: ent.OperationError | None = None) -> ent.Operation:
        from app.domain.services.ai import record_usage
        svc = self.svc
        user_id = payload["user_id"]
        conversation = await svc.conversations.get(user_id, payload["conversation_id"])
        now = datetime.now(timezone.utc)
        user_msg_id, assistant_msg_id, op_id = _stable_ids(payload.get("job_id"))
        text = _user_text(payload)
        user_msg = _user_message(payload, conversation, now)
        assistant_msg = ent.Message(
            id=assistant_msg_id, user_id=user_id, conversation_id=conversation.id,
            role="ASSISTANT", text=reply, attachments=[], operation_id=op_id, created_at=now)
        # Ids only: the turn's text lives in messages alone, so an erase of the thread leaves no copy.
        value = {"assistantMessageId": str(assistant_msg_id), "approvalIds": []}
        if text:
            value["userMessageId"] = str(user_msg_id)
        op = ent.Operation(
            id=op_id, user_id=user_id, type=ent.OP_CHAT_MESSAGE,
            application_id=conversation.application_id,
            status=ent.OP_FAILED if error is not None else ent.OP_SUCCEEDED,
            result=(None if error is not None
                    else ent.OperationResult(kind=ent.OP_CHAT_MESSAGE, value=value)),
            error=error,
            created_at=now, updated_at=now)
        completion = ent.AICompletion(
            text=reply, input_tokens=turn.get("input_tokens", 0),
            output_tokens=turn.get("output_tokens", 0))

        found = listed()

        async def work():
            if text:
                await svc.conversations.upsert_user_message(user_msg)
            await svc.conversations.create_message(assistant_msg)
            if found:
                await svc.db.q().execute(
                    "UPDATE messages SET attachments = $2::jsonb WHERE id = $1",
                    assistant_msg_id,
                    json.dumps(found, ensure_ascii=False),
                )
            await svc.ops.create(op)
            if ai is not None and turn.get("checked"):
                usage_ids = [turn["usage_id"]] if turn.get("usage_id") else []
                await record_usage(svc.usage, user_id, op_id, ai, completion, usage_ids,
                                   job_id=payload.get("job_id"))
            if text and (conversation.title or "") in _PLACEHOLDER_TITLES:
                fresh = await svc.conversations.get(user_id, conversation.id)
                fresh.title = text[:40]
                await svc.conversations.update(fresh, fresh.revision)

        await svc.db.run(work)
        return op

    async def ainvoke(self, payload, config=None, **kwargs):
        result: dict = {}
        async for mode, chunk in self.astream(payload, config):
            if mode == "values" and isinstance(chunk, dict) and chunk.get("operation") is not None:
                result["operation"] = chunk["operation"]
        return result
