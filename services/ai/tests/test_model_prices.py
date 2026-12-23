"""Every model the code or deploy config can call has a price; a change without one fails here."""
from __future__ import annotations

import re
from dataclasses import fields
from pathlib import Path

from app.config import Config
from app.domain.entities import OPENAI_MODELS, ai_cost_micro_credits
from app.domain.entities.ai_usage import CREDIT_MULTIPLIER, MODEL_MICRO_PER_1M
from app.domain.plan_levers import _US_PROVIDERS

AI_ROOT = Path(__file__).resolve().parents[1]
REPO = AI_ROOT.parents[1]
# Vendor-prefixed model slug in a string literal or a deploy value.
VENDORS = "deepseek|anthropic|openai|google|meta-llama|qwen|mistralai|x-ai"
SLUG = re.compile(rf"(?<![\w/.-])(?:{VENDORS})/[A-Za-z0-9._-]+")
# p95 of 226 settled staging ai_usage jobs at MODEL_MICRO_PER_1M, 2026-12-14 (method in the PR).
CHAT_P95_MICRO = {"FREE": 120_556, "PRO": 581_646, "ULTRA": 1_163_292}


def _slugs(text: str) -> set[str]:
    return {m.removesuffix(":online") for m in SLUG.findall(text)}


def _used_models() -> set[str]:
    used = {m.model for m in OPENAI_MODELS}
    cfg = Config()
    # An empty fallback means the retry reuses the turn's model, so it names no new model.
    used |= {getattr(cfg, f.name) for f in fields(Config)
             if f.name.startswith("model_") and getattr(cfg, f.name)}
    used |= {name for name, _ in _US_PROVIDERS if not name.endswith("/")}
    for path in (AI_ROOT / "src").rglob("*.py"):
        used |= _slugs(path.read_text())
    for path in (REPO / "infra" / "vps").glob("compose*.yaml"):
        used |= _slugs(path.read_text())
    return used


def test_every_configured_or_used_model_has_a_price():
    used = _used_models()
    assert {"anthropic/claude-sonnet-5-5", "deepseek/deepseek-v4.1-flash"} <= used
    missing = sorted(used - set(MODEL_MICRO_PER_1M))
    assert not missing, f"add these models to MODEL_MICRO_PER_1M: {missing}"


def test_every_price_is_positive_for_input():
    for model, (inp, out, read, write) in MODEL_MICRO_PER_1M.items():
        assert inp > 0 and out >= 0 and 0 < read <= inp <= write, model


def test_deepseek_cost_is_the_real_cost_times_the_multiplier():
    # 1,206 in / 2,048 out at 0.45 / 1.80 USD per 1M = 4,229.1 micro-USD, x2.5 rounded up.
    assert ai_cost_micro_credits("OPENAI", "deepseek/deepseek-v4.1-flash", 1_206, 2_048) == 10_573


def test_online_suffix_prices_like_the_base_model():
    assert ai_cost_micro_credits("OPENAI", "anthropic/claude-opus-5-5:online", 1000, 1000) == 60_000


def test_unknown_model_bills_the_dearest_rate():
    assert ai_cost_micro_credits("OPENAI", "no/such-model", 1_000_000, 0) == max(
        rates[0] for rates in MODEL_MICRO_PER_1M.values()) * CREDIT_MULTIPLIER


def test_core_api_chat_reserve_covers_the_p95():
    text = (REPO / "services/core-api/src/jobs/config.ts").read_text()
    block = text[text.index("CHAT_RESERVE_MICRO: Record"):]
    for plan, p95 in CHAT_P95_MICRO.items():
        reserve = int(re.search(rf"{plan}: ([\d_]+)n", block).group(1).replace("_", ""))
        assert reserve >= p95, plan
