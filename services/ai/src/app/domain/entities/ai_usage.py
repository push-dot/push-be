from __future__ import annotations

import logging
import math
from datetime import datetime
from fractions import Fraction
from typing import Any
from uuid import UUID

from pydantic import BaseModel, Field

from app.domain.entities.base import Model
from app.framework.log_event import AI_COST_MISSING, log_event

logger = logging.getLogger(__name__)

AI_PROVIDERS = {"OPENAI", "OPENROUTER", "CLAUDE", "GEMINI", "GROK"}
EFFORTS = {"LOW", "MEDIUM", "HIGH", "MAX"}


def valid_ai_provider(p: str) -> bool:
    return p in AI_PROVIDERS


def valid_effort(e: str) -> bool:
    return e in EFFORTS


class AiOptions(Model):
    provider: str
    model: str
    effort: str
    ultra_resume: bool = False
    web_search: bool = False
    models: dict[str, Any] = {}


class AIModelInfo(BaseModel):
    provider: str
    model: str
    label: str


# Only models with a pinned provider in plan_levers.provider_for; anything else is refused.
OPENAI_MODELS = [
    AIModelInfo(provider="OPENAI", model="deepseek/deepseek-v4.1-flash-1017",
                label="DeepSeek V4.1 Flash 1017"),
]

# The rule for every AI use but runs: credits taken = the cost OpenRouter reports for the request x CREDIT_MULTIPLIER.
# This table only estimates holds and stands in for a missing cost (model_cost_micro logs that).
# Micro-USD per 1M tokens: (input, output, cache read, cache write), the most expensive standard endpoint among the
# pinned providers (plan_levers._US_PROVIDERS), read 2026-12-23 from openrouter.ai/api/v1/models/<model>/endpoints.
# Opt-in speed tiers (fast, ultrafast, spot, flex) are left out: a pinned call never asks for them.
# An endpoint without a cache write price bills those tokens as input.
# Changing a model setting without adding its price here fails test_model_prices.
MODEL_MICRO_PER_1M: dict[str, tuple[int, int, int, int]] = {
    # fireworks/us
    "deepseek/deepseek-v4.1-flash": (450_000, 1_800_000, 9_000, 450_000),
    "deepseek/deepseek-v4.1-flash-1017": (450_000, 1_800_000, 9_000, 450_000),
    # together/us
    "deepseek/deepseek-v4.1-flash-1214": (300_000, 1_200_000, 6_000, 300_000),
    # shortcut: five times this above 100,000 prompt tokens, add the step when a turn can get that long.
    "anthropic/claude-haiku-5-5": (100_000, 500_000, 10_000, 125_000),
    "anthropic/claude-sonnet-5-5": (2_000_000, 10_000_000, 100_000, 2_500_000),
    "anthropic/claude-opus-5-5": (4_000_000, 20_000_000, 200_000, 5_000_000),
    "anthropic/claude-fable-5-1": (10_000_000, 50_000_000, 250_000, 12_500_000),
    "openai/gpt-6-luna": (100_000, 500_000, 10_000, 125_000),
    "openai/gpt-6.1-terra": (1_000_000, 5_000_000, 50_000, 1_250_000),
    "openai/text-embedding-3-small": (20_000, 0, 20_000, 20_000),
}

# Model -> (checked on, smoke result, fallback model or None).
# Update the row whenever a model is re-checked.
MODEL_CHECKS: dict[str, tuple[str, str, str | None]] = {
    "deepseek/deepseek-v4.1-flash": (
        "2026-12-14", "price and US endpoint read", "anthropic/claude-haiku-5-5"
    ),
    "deepseek/deepseek-v4.1-flash-1017": (
        "2026-12-16", "price and US endpoint read", "anthropic/claude-haiku-5-5"
    ),
    "deepseek/deepseek-v4.1-flash-1214": (
        "2026-12-18", "price and US endpoint read", "anthropic/claude-haiku-5-5"
    ),
    "anthropic/claude-haiku-5-5": (
        "2026-12-14", "price and US endpoint read", "openai/gpt-6-luna"
    ),
    "anthropic/claude-sonnet-5-5": (
        "2026-12-14", "price and US endpoint read", "openai/gpt-6.1-terra"
    ),
    "anthropic/claude-opus-5-5": (
        "2026-12-14", "price and US endpoint read", "anthropic/claude-sonnet-5-5"
    ),
    "anthropic/claude-fable-5-1": (
        "2026-12-14", "price and US endpoint read", "anthropic/claude-opus-5-5"
    ),
    "openai/gpt-6-luna": (
        "2026-12-14", "price and US endpoint read", "anthropic/claude-haiku-5-5"
    ),
    "openai/gpt-6.1-terra": (
        "2026-12-14", "price and US endpoint read", "anthropic/claude-sonnet-5-5"
    ),
    "openai/text-embedding-3-small": (
        "2026-12-14", "price read", None
    ),
}
# Model -> why it must not be used.
# A used model listed here fails test_model_prices with the reason.
DENIED_MODELS: dict[str, str] = {}


# Credits charged per micro-USD of cost. core-api credit-multiplier.ts has the same three values.
CREDIT_MULTIPLIER = Fraction(5, 2)
# A Code or project run: its model cost and its container time. core-api charges the runs (run-settle.ts).
RUN_MODEL_MULTIPLIER = Fraction(3)
RUN_CONTAINER_MULTIPLIER = Fraction(1)


def _table_cost_micro(model: str, usage: dict[str, Any]) -> Fraction:
    rates = MODEL_MICRO_PER_1M.get(model.removesuffix(":online"))
    if rates is None:
        # A priceless model is a CI failure; at run time bill the dearest rate rather than nothing.
        logger.error("no price for model %r", model)
        rates = max(MODEL_MICRO_PER_1M.values())
    read, write = usage.get("cache_read") or 0, usage.get("cache_write") or 0
    fresh = max((usage.get("input_tokens") or 0) - read - write, 0)
    counts = (fresh, usage.get("output_tokens") or 0, read, write)
    return Fraction(sum(n * rate for n, rate in zip(counts, rates, strict=True)), 1_000_000)


def model_cost_micro(model: str, usage: dict[str, Any]) -> Fraction:
    """What one request cost, in micro-USD: the cost OpenRouter reported, else the price table and a log line.

    usage: input_tokens (all of them, cached ones too), output_tokens, cache_read, cache_write, cost_usd."""
    cost = usage.get("cost_usd")
    if isinstance(cost, (int, float)) and not isinstance(cost, bool) and math.isfinite(cost) and cost > 0:
        return Fraction(str(cost)) * 1_000_000
    if not (usage.get("input_tokens") or usage.get("output_tokens")):
        return Fraction(0)
    log_event(AI_COST_MISSING, level=logging.WARNING, model=model)
    return _table_cost_micro(model, usage)


def credits_for(cost_micro: Fraction) -> int:
    return math.ceil(cost_micro * CREDIT_MULTIPLIER)


def ai_cost_micro_credits(provider: str, model: str, in_tokens: int, out_tokens: int) -> int:
    """An estimate for a hold. A finished request is charged with model_cost_micro."""
    if provider != "OPENAI":
        return 0
    return credits_for(_table_cost_micro(model, {"input_tokens": in_tokens, "output_tokens": out_tokens}))


USAGE_RESERVED = "RESERVED"
USAGE_SETTLED = "SETTLED"
USAGE_RELEASED = "RELEASED"
USAGE_EXPIRED = "EXPIRED"
USAGE_FAILED = "FAILED"


class AiUsage(Model):
    id: UUID
    user_id: UUID = Field(exclude=True)
    operation_id: UUID | None = None
    provider: str
    model: str
    managed: bool
    input_tokens: int
    output_tokens: int
    cost_micro_credits: int
    status: str
    created_at: datetime
    error_cause: str | None = None
    provider_request_id: str | None = None


class AICompletion(BaseModel):
    text: str
    # What model_cost_micro reads, for a caller that charges the call itself.
    usage: dict[str, Any] = Field(default_factory=dict, exclude=True)
    input_tokens: int
    output_tokens: int
    usage_id: UUID | None = None
