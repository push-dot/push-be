from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass
from datetime import datetime
from fractions import Fraction
from typing import Final, Optional
from uuid import UUID, uuid4, uuid5

import httpx

from app.claimctx import LostClaim
from app.clock import utcnow
from app.db import DB, NotFoundError
from app.domain import entities as ent
from app.domain.employer_chat import current_employer_plan
from app.domain.errors import (
    PROVIDER_ERROR,
    DomainError,
    feature_disabled,
    internal,
    not_configured,
    not_found,
    provider_error,
    validation_field,
)
from app.domain.plan_levers import PlanLevers, levers_for
from app.domain.validators import code_point_len
from app.framework.permit import AiPermit
from app.framework.provider_failure import category_of, provider_failure, provider_request_id
from app.framework.tasks import spawn
from app.infrastructure.store_ai import AiUsageStore
from app.infrastructure.store_applications import ApplicationStore
from app.infrastructure.store_auth import UserStore
from app.infrastructure.store_operations import OperationStore
from app.jobs import queue_backend

_SEARCH_MODEL = "deepseek/deepseek-v4.1-flash-1017"
# OpenRouter has the cost of a cut request on record about 5 seconds later (2026-12-23).
_RECORD_DELAYS_S: Final = (5, 10, 30, 60)
_USAGE_NS = UUID("6ba7b811-9dad-11d1-80b4-00c04fd430c8")


def usage_row_id(job_id, purpose: str) -> UUID:
    """One ai_usage row per chat job and purpose, stable across retries."""
    if not job_id:
        return uuid4()
    return uuid5(_USAGE_NS, f"push:ai-usage:{job_id}:{purpose}")


@dataclass(frozen=True)
class UsageHold:
    """The usage row this attempt reserved, and the generation it must release."""

    id: UUID
    generation: int



def managed_allowance(plan: str | None) -> int:
    return ent.PLAN_CREDITS_MICRO.get(plan or ent.PLAN_FREE, 0)


def validate_ai_options(ai: Optional[ent.AiOptions]) -> None:
    if ai is None:
        return
    if not ent.valid_effort(ai.effort):
        raise validation_field("ai.effort", "unsupported effort")


def _cost_of(model: str, c: ent.AICompletion) -> Fraction:
    return ent.model_cost_micro(
        model, {"input_tokens": c.input_tokens, "output_tokens": c.output_tokens, **c.usage})


def _credits(model: str, input_tokens: int, output_tokens: int, cost: Fraction | None) -> int:
    if cost is None:
        cost = ent.model_cost_micro(model, {"input_tokens": input_tokens, "output_tokens": output_tokens})
    return ent.credits_for(cost)


class AIGate:
    def __init__(self, db: DB, managed_key: str, chat, config=None):
        self.db = db
        self.users = UserStore(db)
        self.usage = AiUsageStore(db)
        self.managed_key = managed_key
        self.chat = chat
        self.config = config

    def _permit(self, user_id) -> AiPermit:
        return AiPermit(getattr(self.db, "q", None), user_id)

    def _levers_config(self):
        if self.config is not None:
            return self.config
        from app.config import Config
        return Config()

    async def _meter(self, user_id: Optional[UUID], model: str,
                     input_tokens: int, output_tokens: int,
                     job_id=None, *, cost: Fraction | None = None) -> None:
        if user_id is None:
            return
        row = ent.AiUsage(
            id=usage_row_id(job_id, "meter:" + model), user_id=user_id,
            provider="OPENAI", model=model, managed=True,
            input_tokens=input_tokens, output_tokens=output_tokens,
            cost_micro_credits=_credits(model, input_tokens, output_tokens, cost),
            status=ent.USAGE_SETTLED, created_at=utcnow())
        try:
            # A queue job's meter rows join the job, so its settle counts them against the reservation.
            if job_id and queue_backend() == "redis":
                await self.usage.create_for_job(row, job_id)
            else:
                await self.usage.create(row)
        except LostClaim:
            raise
        except Exception:
            logging.getLogger(__name__).exception(
                "usage metering failed user=%s model=%s", user_id, model)

    async def company_research(self, company: str, model: str = "",
                               context: str = "",
                               user_id: Optional[UUID] = None,
                               job_id=None, purpose: str = "채용 지원을 돕기 위해") -> str:
        if not self.managed_key or self.chat is None:
            return ""
        system = (
            purpose + " 이 특정 회사를 조사해요: " + company + ". "
            "반드시 이 회사의 공식 사이트와 채용 공고를 먼저 찾아 확인하고, "
            "회사의 서비스/제품, 기술 스택, 진행 중인 다른 채용 공고, "
            "최근 소식(투자/수상/출시), 조직 문화를 한국어로 간결히 정리해요. "
            "확인 가능한 출처 URL을 붙여요. "
            "조회 결과가 해당 회사와 무관하면 무관하다고만 답해요.")
        user = company + ("\n\n[공고 컨텍스트]\n" + context[:3000] if context else "")
        name = model or _SEARCH_MODEL
        try:
            c = await self._langchain_text(
                name, system, user, user_id=user_id, job_id=job_id, web_search=True)
            if c is None:
                await self._permit(user_id).check()
                c = await self.chat.chat(
                    self.managed_key, name + ":online", system, user)
        except Exception as exc:
            logging.getLogger(__name__).warning("company research failed: %s", type(exc).__name__)
            return ""
        await self._meter(user_id, model or _SEARCH_MODEL,
                          c.input_tokens, c.output_tokens, job_id, cost=_cost_of(name, c))
        return c.text

    async def check(self, user_id: UUID, ai: Optional[ent.AiOptions]) -> None:
        if ai is None:
            return
        validate_ai_options(ai)
        try:
            u = await self.users.get(user_id)
        except NotFoundError:
            raise not_found()
        # Client-sent provider and model are ignored: the plan picks the managed model.
        bound = current_employer_plan()
        if bound is not None:
            levers = levers_for("EMPLOYER", bound or None, self._levers_config())
        else:
            levers = levers_for("PERSONAL", u.plan, self._levers_config())
        ai.provider = "OPENAI"
        ai.model = levers.model
        ai.effort = levers.effort
        if ai.ultra_resume and u.plan != ent.PLAN_ULTRA:
            raise feature_disabled("ultraResume requires the ULTRA plan")
        now = utcnow()
        month_start = now.replace(day=1, hour=0, minute=0, second=0,
                                  microsecond=0)
        spent = await self.usage.sum_cost_since(user_id, month_start)
        if spent >= managed_allowance(u.plan):
            raise feature_disabled(
                "monthly managed AI usage limit reached for plan " + (u.plan or ent.PLAN_FREE))
        if not self.managed_key:
            raise not_configured("managed AI is not configured")

    async def _reserve(self, user_id: UUID, ai: ent.AiOptions,
                       system: str, user: str, job_id=None,
                       purpose: str = "chat") -> UsageHold | None:
        # Only queue jobs reserve against their job; a jobless call (e.g. /ai/generate) takes the locked path so the allowance still caps it.
        if queue_backend() == "redis" and job_id:
            now = utcnow()
            est_in = code_point_len(system + user) // 4
            row = ent.AiUsage(
                id=usage_row_id(job_id, purpose), user_id=user_id,
                provider="OPENAI", model=ai.model,
                managed=True, input_tokens=est_in, output_tokens=2048,
                cost_micro_credits=ent.ai_cost_micro_credits(
                    "OPENAI", ai.model, est_in, 2048),
                status=ent.USAGE_RESERVED, created_at=now)
            gen = await self.usage.create_for_job(row, job_id)
            return UsageHold(row.id, gen if isinstance(gen, int) else 1)
        out: UsageHold | None = None

        async def work():
            nonlocal out
            await self.usage.lock_user(user_id)
            await self.usage.expire_stale()
            u = await self.users.get(user_id)
            now = utcnow()
            month_start = now.replace(day=1, hour=0, minute=0, second=0,
                                      microsecond=0)
            spent = await self.usage.sum_cost_since(user_id, month_start)
            if spent >= managed_allowance(u.plan):
                raise feature_disabled(
                    "monthly managed AI usage limit reached for plan " + (u.plan or ent.PLAN_FREE))
            est_in = code_point_len(system + user) // 4
            row = ent.AiUsage(
                id=usage_row_id(job_id, purpose), user_id=user_id,
                provider="OPENAI", model=ai.model,
                managed=True, input_tokens=est_in, output_tokens=2048,
                cost_micro_credits=ent.ai_cost_micro_credits(
                    "OPENAI", ai.model, est_in, 2048),
                status=ent.USAGE_RESERVED, created_at=now)
            gen = await self.usage.create(row)
            out = UsageHold(row.id, gen if isinstance(gen, int) else 1)

        await self.db.run(work)
        return out

    async def raise_hold(self, job_id, usage_id, total: int, least: int | None = None) -> str | None:
        """See queue/credits.py raise_hold. A busy owner row lets the call go: the close still writes off what the
        balance does not cover."""
        if queue_backend() != "redis" or not job_id:
            return None
        from app.queue.credits import lock_busy, raise_hold

        short = None

        async def work():
            nonlocal short
            short = await raise_hold(self.db.q(), UUID(str(job_id)), usage_id, total, utcnow(), least=least)

        try:
            await self.db.run(work)
        except Exception as err:
            if not lock_busy(err):
                raise
            logging.getLogger(__name__).warning("hold not raised, owner row busy: job %s", job_id)
        return short

    async def charge_reported(self, user_id, job_id, request_id: str, model: str, usage: dict, *,
                              usage_id=None, generation=None) -> None:
        """A usage that came after its stream was cut: charged now, or later when the job is still running."""
        if await self._charge_late(
                user_id, job_id, request_id, model, usage, usage_id=usage_id, generation=generation):
            turn = {"owner": (user_id, job_id), "usage_id": usage_id, "usage_generation": generation,
                    "unreported": {request_id: model}}
            spawn(self.charge_unreported(turn, known={request_id: usage}), name="ai.charge_unreported")

    async def charge_unreported(self, turn: dict, transport=None, known: dict[str, dict] | None = None) -> None:
        """Charge the turn's requests that were cut before they reported their usage, at the cost OpenRouter has on
        record a few seconds later. One it never answers for stays free. `known` holds usages that need no record."""
        known = dict(known or {})
        if not self.managed_key and not known:
            return
        user_id, job_id = turn["owner"]
        waiting = turn["unreported"]
        url = str(getattr(self._levers_config(), "ai_base_url", "")).rstrip("/") + "/generation"
        async with httpx.AsyncClient(transport=transport, timeout=10) as client:
            for delay in _RECORD_DELAYS_S:
                await asyncio.sleep(delay)
                for request_id, model in list(waiting.items()):
                    if usage := known.get(request_id):
                        if not await self._charge_late(
                                user_id, job_id, request_id, model, usage,
                                usage_id=turn.get("usage_id"), generation=turn.get("usage_generation")):
                            waiting.pop(request_id, None)
                        continue
                    try:
                        answer = await client.get(
                            url, params={"id": request_id}, headers={"Authorization": "Bearer " + self.managed_key})
                    except httpx.HTTPError:
                        continue
                    if answer.status_code != 200:
                        continue
                    record = answer.json().get("data") or {}
                    usage = {
                        "input_tokens": record.get("native_tokens_prompt") or 0,
                        "output_tokens": record.get("native_tokens_completion") or 0,
                        "cache_read": record.get("native_tokens_cached") or 0,
                        # The recorded cost of a web search request also has the search fee.
                        "cost_usd": None if model.endswith(":online") else record.get("total_cost"),
                    }
                    known[request_id] = usage
                    if not await self._charge_late(
                            user_id, job_id, request_id, model, usage,
                            usage_id=turn.get("usage_id"), generation=turn.get("usage_generation")):
                        waiting.pop(request_id, None)
                if not waiting:
                    return
        logging.getLogger(__name__).warning("%d cut requests were not charged and stay free", len(waiting))

    async def _charge_late(self, user_id, job_id, request_id: str, model: str, usage: dict, *,
                           usage_id=None, generation=None) -> bool | None:
        from app.queue.credits import charge_late

        row = ent.AiUsage(
            id=uuid5(_USAGE_NS, "push:ai-usage:request:" + request_id), user_id=user_id,
            provider="OPENAI", model=model, managed=True,
            input_tokens=usage["input_tokens"], output_tokens=usage["output_tokens"],
            cost_micro_credits=ent.credits_for(ent.model_cost_micro(model, usage)),
            status=ent.USAGE_SETTLED, created_at=utcnow())

        async def work():
            tried = {"turn_row": usage_id, "generation": generation} if usage_id else {}
            return await charge_late(self.db.q(), self.usage, row, job_id, **tried)

        return await self.db.run(work)

    async def _settle(self, usage_id: Optional[UUID], model: str,
                      input_tokens: int, output_tokens: int,
                      generation: int | None = None, *, cost: Fraction | None = None) -> None:
        if usage_id is None:
            return
        try:
            await self.usage.settle(
                usage_id, input_tokens, output_tokens,
                _credits(model, input_tokens, output_tokens, cost),
                generation)
        except LostClaim:
            await self._release(usage_id, generation)
            raise
        except Exception as exc:
            from app.db import is_pool_closed_error

            if is_pool_closed_error(exc):
                logging.getLogger(__name__).warning(
                    "usage settle skipped: database pool closed id=%s "
                    "(reservation remains for reconciliation)",
                    usage_id,
                )
                return
            logging.getLogger(__name__).exception(
                "usage settle failed id=%s", usage_id)

    async def _release(self, usage_id: Optional[UUID], generation: int | None = None) -> None:
        if usage_id is None:
            return
        try:
            await self.usage.release(usage_id, generation)
        except Exception:
            logging.getLogger(__name__).exception(
                "usage release failed id=%s", usage_id)

    async def _fail_usage(self, usage_id: Optional[UUID], user_id: Optional[UUID],
                          model: str, err: BaseException,
                          generation: int | None = None) -> None:
        cause = category_of(err)
        request_id = provider_request_id(err)
        try:
            if usage_id is not None:
                await self.usage.fail(usage_id, cause, request_id, generation)
            elif user_id is not None:
                await self.usage.record_failure(user_id, model, cause, request_id)
        except Exception:
            logging.getLogger(__name__).exception(
                "usage failure record failed id=%s", usage_id)

    async def _search_context(self, user_id: UUID, ai: ent.AiOptions,
                              user: str, job_id=None) -> str:
        if not ai.web_search:
            return ""
        if not self.managed_key or self.chat is None:
            raise not_configured("web search is not configured")
        system = "사용자 질문에 답하는 데 필요한 최신 정보를 검색하고, 핵심 사실과 출처 URL을 간결하게 정리해요."
        try:
            c = await self._langchain_text(
                _SEARCH_MODEL, system, user, user_id=user_id, job_id=job_id,
                web_search=True)
            if c is None:
                await self._permit(user_id).check()
                c = await self.chat.chat(
                    self.managed_key, _SEARCH_MODEL + ":online", system, user)
        except DomainError:
            raise
        except Exception:
            raise provider_error("web search failed")
        await self._meter(user_id, _SEARCH_MODEL,
                          c.input_tokens, c.output_tokens, job_id, cost=_cost_of(_SEARCH_MODEL, c))
        return "\n\n[웹 검색 결과]\n" + c.text

    async def _route(self, user_id: UUID, ai: ent.AiOptions):
        model = ai.model
        if ai.web_search:
            model += ":online"
        return self.chat, self.managed_key, model, None

    def _factory_config(self, chat):
        from dataclasses import replace
        config = self._levers_config()
        updates = {}
        if not getattr(config, "managed_ai_key", "") and self.managed_key:
            updates["managed_ai_key"] = self.managed_key
        if self.config is None:
            base = getattr(chat, "base_url", "") or getattr(config, "ai_base_url", "")
            if base:
                updates["ai_base_url"] = base
        return replace(config, **updates) if updates else config

    def _factory_call(self, ai: ent.AiOptions, user_id, job_id, usage_id, chat,
                      generation: int | None = None):
        from app.framework.llm import AiUsageCallback
        web = bool(ai.web_search)
        return {
            "permit": self._permit(user_id),
            "levers": PlanLevers(ai.model, ai.effort, "", "", "", 0),
            "web_search": web,
            "app_config": self._factory_config(chat),
            "callback": AiUsageCallback(self.usage, user_id, job_id, usage_id, generation, model=ai.model),
        }

    async def _langchain_text(self, model_name: str, system: str, user: str, *,
                              user_id, job_id, web_search: bool):
        from app.framework.flag import use_langchain
        from app.framework.models import complete_langchain, openai_compatible
        if self.chat is None or not use_langchain() or not openai_compatible(self.chat):
            return None
        from app.framework.llm import AiUsageCallback
        try:
            return await complete_langchain(
                self.chat, self.managed_key, model_name, system, user, "low", None,
                permit=self._permit(user_id),
                levers=PlanLevers(model_name, "LOW", "", "", "", 0),
                web_search=web_search,
                app_config=self._factory_config(self.chat),
                callback=AiUsageCallback(self.usage, user_id, job_id, None, model=model_name))
        except ImportError:
            return None

    async def complete(self, user_id: UUID, ai: ent.AiOptions,
                       system: str, user: str,
                       search_query: str = "",
                       job_id=None) -> ent.AICompletion:
        await self.check(user_id, ai)
        if self.chat is None:
            raise not_configured("AI provider " + ai.provider + " is not supported")
        system += await self._search_context(
            user_id, ai, search_query or user, job_id)
        chat, key, model, headers = await self._route(user_id, ai)
        reasoning = ai.effort.lower()
        hold = await self._reserve(user_id, ai, system, user, job_id)
        usage_id = None if hold is None else hold.id
        generation = None if hold is None else hold.generation
        try:
            from app.framework.models import complete_or_none
            c = await complete_or_none(
                chat, key, model, system, user, reasoning, headers,
                **self._factory_call(ai, user_id, job_id, usage_id, chat, generation))
            if c is None:
                await self._permit(user_id).check()
                c = await chat.chat(key, model, system, user, reasoning, headers)
        except DomainError as err:
            if err.code == PROVIDER_ERROR:
                await self._fail_usage(usage_id, user_id, model, err, generation)
            await self._release(usage_id, generation)
            raise
        except Exception as err:
            await self._fail_usage(usage_id, user_id, model, err, generation)
            await self._release(usage_id, generation)
            raise provider_failure(err, ai.provider, model) from None
        except BaseException:
            # Cancellation must not leave the reservation counting against the allowance.
            await self._release(usage_id, generation)
            raise
        await self._settle(usage_id, model, c.input_tokens, c.output_tokens, generation, cost=_cost_of(model, c))
        return c.model_copy(update={"usage_id": usage_id})

    async def stream(self, user_id: UUID, ai: ent.AiOptions,
                     system: str, user: str, usage: dict,
                     search_query: str = "",
                     assistant_prefix: str = "", job_id=None):
        await self.check(user_id, ai)
        if self.chat is None:
            raise not_configured("AI provider " + ai.provider + " is not supported")
        system += await self._search_context(
            user_id, ai, search_query or user, job_id)
        chat, key, model, headers = await self._route(user_id, ai)
        reasoning = ai.effort.lower()
        hold = await self._reserve(user_id, ai, system, user, job_id)
        usage_id = None if hold is None else hold.id
        generation = None if hold is None else hold.generation
        if usage_id is not None:
            usage.setdefault("usage_ids", []).append(usage_id)
        settled = False
        try:
            from app.framework.models import stream_or_none
            lc = stream_or_none(
                chat, key, model, system, user, usage, reasoning, headers,
                assistant_prefix,
                **self._factory_call(ai, user_id, job_id, usage_id, chat, generation))
            ran_legacy = True
            if lc is not None:
                produced = False
                try:
                    async for tok in lc:
                        produced = True
                        yield tok
                except ImportError:
                    if produced:
                        raise
                else:
                    ran_legacy = False
            if ran_legacy:
                await self._permit(user_id).check()
                chat_stream = getattr(chat, "chat_stream", None)
                if chat_stream is None:
                    c = await chat.chat(key, model, system, user, reasoning,
                                        headers)
                    usage.update({"input_tokens": c.input_tokens, "output_tokens": c.output_tokens, **c.usage})
                    yield c.text
                else:
                    async for tok in chat_stream(
                            key, model, system, user, usage,
                            reasoning, headers, assistant_prefix):
                        yield tok
            await self._settle(usage_id, model,
                               usage.get("input_tokens", 0),
                               usage.get("output_tokens", 0), generation,
                               cost=ent.model_cost_micro(model, usage))
            settled = True
        except DomainError as err:
            if err.code == "PROVIDER_ERROR":
                await self._fail_usage(usage_id, user_id, model, err, generation)
            raise
        except LostClaim:
            raise
        except Exception as err:
            await self._fail_usage(usage_id, user_id, model, err, generation)
            raise provider_failure(err, ai.provider, model) from None
        finally:
            if not settled:
                await self._release(usage_id, generation)


async def record_usage(usage: AiUsageStore, user_id: UUID, op_id: UUID,
                       ai: ent.AiOptions, c: ent.AICompletion,
                       usage_ids=(), job_id=None) -> None:
    await usage.attach_operations(op_id, list(usage_ids))


class AIService:
    def __init__(self, db: DB, gate: AIGate):
        self.db = db
        self.gate = gate
        self.ops = OperationStore(db)
        self.usage = AiUsageStore(db)
        self.applications = ApplicationStore(db)

    async def generate(self, user_id: UUID, ai: Optional[ent.AiOptions], prompt: str,
                       application_id: UUID, evidence_ids: list[UUID]) -> ent.Operation:
        if ai is None:
            raise validation_field("ai", "required")
        if not prompt or code_point_len(prompt) > 20000:
            raise validation_field("prompt", "prompt must be 1-20000 characters")
        try:
            await self.applications.get(user_id, application_id)
        except NotFoundError:
            raise not_found()
        except Exception:
            raise internal()
        c = await self.gate.complete(user_id, ai, "", prompt)
        op = None

        async def work():
            nonlocal op
            now = utcnow()
            op_id = uuid4()
            op = ent.Operation(
                id=op_id, user_id=user_id, type=ent.OP_AI_GENERATE,
                application_id=application_id, status=ent.OP_SUCCEEDED,
                result=ent.OperationResult(kind=ent.OP_AI_GENERATE, value={
                    "text": c.text, "citations": [],
                    "usage": {"inputTokens": c.input_tokens,
                              "outputTokens": c.output_tokens}}),
                created_at=now, updated_at=now)
            await self.ops.create(op)
            await record_usage(self.usage, user_id, op_id, ai, c,
                               [c.usage_id] if c.usage_id else [])

        await self.db.run(work)
        return op
