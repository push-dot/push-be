from __future__ import annotations

import logging
import math
from datetime import datetime
from fractions import Fraction
from typing import Optional
from uuid import UUID

from pydantic import BaseModel, Field

from app.domain.entities.base import Model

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
    models: dict = {}


class AIModelInfo(BaseModel):
    provider: str
    model: str
    label: str


# Only models with a pinned provider in plan_levers.provider_for; anything else is refused.
OPENAI_MODELS = [
    AIModelInfo(provider="OPENAI", model="deepseek/deepseek-v4.1-flash-1017",
                label="DeepSeek V4.1 Flash 1017"),
]

# Model list price in micro-USD per 1M tokens (input, output).
# A use is charged at CREDIT_MULTIPLIER.
# Each price is the most expensive standard endpoint among the pinned providers
# (plan_levers._US_PROVIDERS), read 2026-12-14 from openrouter.ai/api/v1/models/<model>/endpoints.
# Opt-in speed tiers (fast, ultrafast, spot, flex) are left out: a pinned call never asks for them.
# Cache reads and writes are not metered, so they bill at the input rate (never below real cost).
# Changing a model setting without adding its price here fails test_model_prices.
# Vision OCR (fix/resume-extract-unreadable, not on develop yet) calls model_free pinned to deepinfra/particle-ai;
# their standard endpoints are at most 0.098 in / 0.90 out USD (2026-12-14), under the deepseek rate below.
# That call passes no AiUsageCallback, so it is unmetered: pass model=levers.model when it lands.
MODEL_MICRO_PER_1M: dict[str, tuple[int, int]] = {
    # fireworks/us 0.45 / 1.80 USD
    "deepseek/deepseek-v4.1-flash": (450_000, 1_800_000),
    "deepseek/deepseek-v4.1-flash-1017": (450_000, 1_800_000),
    # together 0.24 / 0.96 USD (highest non-speed-tier pinned endpoint, read 2026-12-18)
    "deepseek/deepseek-v4.1-flash-1214": (240_000, 960_000),
    # anthropic 0.10 / 0.50 USD
    "anthropic/claude-haiku-5-5": (100_000, 500_000),
    # anthropic 2 / 10 USD
    "anthropic/claude-sonnet-5-5": (2_000_000, 10_000_000),
    # anthropic 4 / 20 USD
    "anthropic/claude-opus-5-5": (4_000_000, 20_000_000),
    # anthropic 10 / 50 USD
    "anthropic/claude-fable-5-1": (10_000_000, 50_000_000),
    # openai 0.10 / 0.50 USD
    "openai/gpt-6-luna": (100_000, 500_000),
    # openai 1 / 5 USD
    "openai/gpt-6.1-terra": (1_000_000, 5_000_000),
    # openai 0.02 USD input only
    "openai/text-embedding-3-small": (20_000, 0),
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


# Credits charged per micro-USD of model cost.
# core-api credit-multiplier.ts CREDIT_MULTIPLIER is the same value.
CREDIT_MULTIPLIER = Fraction(5, 2)


def ai_cost_micro_credits(provider: str, model: str, in_tokens: int, out_tokens: int) -> int:
    if provider != "OPENAI":
        return 0
    rates = MODEL_MICRO_PER_1M.get(model.removesuffix(":online"))
    if rates is None:
        # A priceless model is a CI failure; at run time bill the dearest rate rather than nothing.
        logging.getLogger(__name__).error("no price for model %r", model)
        rates = max(MODEL_MICRO_PER_1M.values())
    cost = Fraction(in_tokens * rates[0] + out_tokens * rates[1], 1_000_000)
    return math.ceil(cost * CREDIT_MULTIPLIER)


USAGE_RESERVED = "RESERVED"
USAGE_SETTLED = "SETTLED"
USAGE_RELEASED = "RELEASED"
USAGE_EXPIRED = "EXPIRED"
USAGE_FAILED = "FAILED"


class AiUsage(Model):
    id: UUID
    user_id: UUID = Field(exclude=True)
    operation_id: Optional[UUID] = None
    provider: str
    model: str
    managed: bool
    input_tokens: int
    output_tokens: int
    cost_micro_credits: int
    status: str
    created_at: datetime
    error_cause: Optional[str] = None
    provider_request_id: Optional[str] = None


class AICompletion(BaseModel):
    text: str
    input_tokens: int
    output_tokens: int
    usage_id: Optional[UUID] = None
