"""The numbers of one ai_usage row: its id, its credits and the plan's allowance."""

from __future__ import annotations

from dataclasses import dataclass
from fractions import Fraction
from typing import Optional
from uuid import UUID, uuid4, uuid5

from app.domain import entities as ent
from app.domain.errors import (
    validation_field,
)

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
