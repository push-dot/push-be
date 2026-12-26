from __future__ import annotations

from contextvars import ContextVar, Token
from typing import TYPE_CHECKING, Any

from app.domain.errors import validation_field
from app.domain.plan_levers import levers_for

if TYPE_CHECKING:
    from app.domain import entities as ent

INTENTS = frozenset({"posting", "review", "interview", "general"})
PERSONAL_INTENTS = frozenset({
    "match_posting", "fit", "gaps", "experience", "boost",
    "find_postings", "deadline_postings", "applications", "calendar",
    "hub_profile", "offer_reply", "coffee_chat", "career_post",
})
_UNSET = object()
_plan: ContextVar[object] = ContextVar("employer_company_plan", default=_UNSET)


def known_intent(intent: str | None) -> str | None:
    if intent is None or intent == "":
        return None
    if not isinstance(intent, str) or intent not in INTENTS | PERSONAL_INTENTS:
        raise validation_field("intent", "unsupported intent")
    return intent


def turn_from_payload(payload: dict[str, Any] | None) -> dict[str, Any]:
    body = payload if isinstance(payload, dict) else {}
    intent = known_intent(body.get("intent"))
    application_id = body.get("application_id")
    if application_id is None:
        application_id = body.get("applicationId")
    out: dict[str, Any] = {}
    if intent:
        out["intent"] = intent
    if application_id:
        out["application_id"] = application_id
    return out


def apply_employer_turn(ai: ent.AiOptions, plan: str | None, intent: str | None, config: object) -> ent.AiOptions:
    levers = levers_for("EMPLOYER", plan, config)
    ai.model = levers.model
    ai.effort = levers.effort
    if intent == "posting":
        ai.web_search = True
    return ai


def bind_employer_plan(plan: str | None) -> Token[object]:
    stored = "" if plan is None or str(plan).strip() == "" else str(plan)
    return _plan.set(stored)


def reset_employer_plan(token: Token[object]) -> None:
    _plan.reset(token)


def current_employer_plan() -> str | None:
    bound = _plan.get()
    if bound is _UNSET:
        return None
    return str(bound)
