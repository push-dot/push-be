from __future__ import annotations

import asyncio
import json
import logging
import time
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

import httpx

from app.domain import entities as ent
from app.domain.a2ui import CARD_KINDS
from app.domain.errors import DomainError
from app.domain.ui_text import english, english_text
from app.framework.log_event import TURN_DONE, log_event
from app.framework.tasks import side_by_side
from app.framework.turn_times import mark, note
from app.harness.binding import bound_core, bound_services
from app.harness.chat_turn import chat_turn
from app.harness.consent import require_consent
from app.harness.document_edits import env_core
from app.harness.evidence_loop import stats
from app.harness.graph import build_harness_graph
from app.harness.model import GateModel, StubModel, settle_turn
from app.harness.reply_lang import app_lang, lang_of_turn, turn_lang
from app.harness.router import select_harness
from app.harness.runtime_save import (
    _persist,
    _shield_settle_turn,
)
from app.harness.runtime_state import (
    _column,
    _job_uuid,
    _turn_inputs,
    bot_context,
)
from app.harness.sources import TurnSources, current_sources
from app.harness.status import THINKING, Run, current_run, wire_time
from app.harness.turn import turn_model
from app.harness.turn_saves import TurnSaves, turn_saves
from app.harness.turn_zone import SEOUL, turn_zone, zone_of_user

if TYPE_CHECKING:
    from app.harness.tools import HarnessSpec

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
    def __init__(self, svc: Any, model_cls: Any = None, http_async_client: httpx.AsyncClient | None = None):
        self.svc = svc
        self._core = env_core()
        self._compiled: dict[str, Any] = {}
        self._model_cls = model_cls
        self._http_async_client = http_async_client

    def _graph(self, spec: HarnessSpec) -> Any:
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

    def get_graph(self) -> Any:
        from app.harness.registry import REGISTRY
        return self._graph(REGISTRY["personal"]).get_graph()

    async def _conversation(self, payload: dict[str, Any]) -> dict[str, Any]:
        context: Any = payload.get("context") if isinstance(payload.get("context"), dict) else {}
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

    async def _inputs(self, payload: dict[str, Any], posting_id: object = None) -> dict[str, Any]:
        return await _turn_inputs(payload, self.svc.db, posting_id)

    async def _open(self, payload: dict[str, Any]) -> tuple[dict[str, Any], HarnessSpec, Any, Any]:
        conversation = await self._conversation(payload)
        spec = select_harness(conversation)
        plan = None
        if spec.id == "employer":
            plan = await self._company_plan(conversation)
        return conversation, spec, self._graph(spec), plan

    async def _company_plan(self, conversation: dict[str, Any]) -> Any:
        company_id = conversation.get("company_id")
        if company_id is None:
            return None
        try:
            return await self.svc.conversations.company_plan(company_id)
        except Exception as exc:
            logging.getLogger(__name__).warning("company plan not read: %s", type(exc).__name__)
            return None

    def _ai(self, payload: dict[str, Any], spec: HarnessSpec, plan: Any) -> ent.AiOptions | None:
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

    def _model(self, payload: dict[str, Any], ai: ent.AiOptions | None, turn: dict[str, Any]) -> StubModel | GateModel:
        gate = getattr(self.svc, "ai", None)
        if ai is None or gate is None:
            return StubModel(payload.get("text") or "")
        return GateModel(gate, payload.get("user_id"), ai, payload.get("job_id"), turn,
                         cls=self._model_cls, http_async_client=self._http_async_client)

    async def astream(self, payload: dict[str, Any], config: dict[str, Any] | None = None, stream_mode: Any = None, **kwargs: Any) -> AsyncIterator[Any]:
        conversation, spec, graph, plan = await self._open(payload)
        mark("opened")
        bot = conversation.get("bot")
        note(bot=str(bot.get("kind") or "") if isinstance(bot, dict) else spec.id)
        if spec.id == "personal":
            _, lang, zone = await side_by_side(
                require_consent(self.svc.db, payload.get("user_id")),
                lang_of_turn(self.svc.db, payload),
                zone_of_user(self.svc.db, payload.get("user_id")))
        else:
            lang, zone = "ko", SEOUL
        from app.domain.employer_chat import bind_employer_plan, reset_employer_plan
        ai = self._ai(payload, spec, plan)
        turn: dict[str, Any] = {}
        started = conversation.get("job_created_at") or datetime.now(UTC)
        run = Run(str(payload.get("job_id") or ""), wire_time(started),
                  announce=conversation.get("bot") is not None,
                  user_id=str(payload.get("user_id") or ""))
        mark("consent_lang")
        tokens = [
            (bound_services, bound_services.set(self.svc)),
            (turn_model, turn_model.set(self._model(payload, ai, turn))),
            (bound_core, bound_core.set(self._core)),
            (current_run, current_run.set(run)),
            (current_sources, current_sources.set(TurnSources())),
            (stats.current, stats.current.set(turn)),
            (turn_lang, turn_lang.set(lang)),
            (turn_zone, turn_zone.set(zone)),
            (app_lang, app_lang.set("en" if payload.get("lang") == "en" else "ko")),
        ]
        thread_id = ((config or {}).get("configurable") or {}).get("thread_id")
        if thread_id:
            tokens.append((turn_saves, turn_saves.set(TurnSaves(str(thread_id)))))
        plan_token = bind_employer_plan(plan or "") if spec.id == "employer" else None
        ok = False
        began = time.perf_counter()
        try:
            first = run.status("thinking", THINKING)
            if first is not None:
                yield "custom", _localized("custom", first, lang)
            async for item in chat_turn(
                    self, graph, payload, conversation, config, stream_mode, ai, turn, spec):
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
            saves = turn_saves.get()
            saver = getattr(self.svc, "_checkpointer", None)
            cancelled: BaseException | None = None
            if saves is not None and getattr(type(saver), "is_turn_saver", False):
                try:
                    await _shield_settle_turn(saves.finish(saver))
                except asyncio.CancelledError as err:
                    cancelled = err
                except Exception:
                    logging.getLogger(__name__).warning("turn save failed", exc_info=True)
            if gate is not None:
                await _shield_settle_turn(settle_turn(gate, turn, ok))
            if plan_token is not None:
                reset_employer_plan(plan_token)
            for var, token in reversed(tokens):
                var.reset(token)
            if cancelled is not None:
                raise cancelled

    async def _stream_graph(self, graph: Any, state: Any, config: dict[str, Any] | None, stream_mode: Any) -> AsyncIterator[tuple[str, Any]]:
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

    async def _persist(
        self, payload: dict[str, Any], reply: str, ai: ent.AiOptions | None, turn: dict[str, Any],
        error: ent.OperationError | None = None) -> ent.Operation:
        return await _persist(self.svc, payload, reply, ai, turn, error)

    async def ainvoke(self, payload: dict[str, Any], config: dict[str, Any] | None = None, **kwargs: Any) -> dict[str, Any]:
        result: dict[str, Any] = {}
        async for mode, chunk in self.astream(payload, config):
            if mode == "values" and isinstance(chunk, dict) and chunk.get("operation") is not None:
                result["operation"] = chunk["operation"]
        return result
