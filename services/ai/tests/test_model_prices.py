"""Every model the code or deploy config can call has a price; a change without one fails here."""
from __future__ import annotations

import re
from dataclasses import fields
from datetime import date
from pathlib import Path

import pytest

from app.config import Config
from app.domain.entities import OPENAI_MODELS, ai_cost_micro_credits
from app.domain.entities.ai_usage import (
    CREDIT_MULTIPLIER,
    DENIED_MODELS,
    MODEL_CHECKS,
    MODEL_MICRO_PER_1M,
    RUN_CONTAINER_MULTIPLIER,
    RUN_MODEL_MULTIPLIER,
)
from app.domain.plan_levers import _US_PROVIDERS, levers_for

AI_ROOT = Path(__file__).resolve().parents[1]
REPO = AI_ROOT.parents[1]
# Vendor-prefixed model slug in a string literal or a deploy value.
VENDORS = "deepseek|anthropic|openai|google|meta-llama|qwen|mistralai|x-ai"
SLUG = re.compile(rf"(?<![\w/.-])(?:{VENDORS})/[A-Za-z0-9._-]+")
# A normal chat turn: median of settled staging turns, 2026-12-22, input and output tokens over all its calls.
NORMAL_TURN = (46_174, 675)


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
    for name in ("core-api", "code-api", "gateway"):
        for path in (REPO / "services" / name / "src").rglob("*.ts"):
            # code-api agent.ts sends the dotted id of the same model
            used |= {re.sub(r"^(anthropic/claude-[a-z]+-\d+)\.(\d+)$", r"\1-\2", slug)
                     for slug in _slugs(path.read_text())}
    return used


def model_record_problems(used: set[str], checks: dict, denied: dict) -> list[str]:
    problems = []
    for model in sorted(used):
        if model not in checks:
            problems.append(f"no check record: {model}")
        if model in denied:
            problems.append(f"denied: {model}: {denied[model]}")
    for model, (checked_on, _, fallback) in sorted(checks.items()):
        try:
            date.fromisoformat(checked_on)
        except ValueError:
            problems.append(f"bad check date: {model}: {checked_on}")
        if fallback is not None and fallback not in checks:
            problems.append(f"fallback not checked: {model} -> {fallback}")
    return problems


def test_every_configured_or_used_model_has_a_price():
    used = _used_models()
    assert {"anthropic/claude-sonnet-5-5", "deepseek/deepseek-v4.1-flash"} <= used
    missing = sorted(used - set(MODEL_MICRO_PER_1M))
    assert not missing, f"add these models to MODEL_MICRO_PER_1M: {missing}"


def test_every_used_model_has_a_check_record():
    assert model_record_problems(_used_models(), MODEL_CHECKS, DENIED_MODELS) == []


def test_every_priced_model_has_a_check_record():
    assert set(MODEL_MICRO_PER_1M) == set(MODEL_CHECKS)


def test_denied_model_fails_with_its_reason():
    problems = model_record_problems(
        {"x/y"}, {"x/y": ("2026-12-21", "ok", None)}, {"x/y": "retired"}
    )
    assert "denied: x/y: retired" in problems


def test_unchecked_fallback_fails():
    problems = model_record_problems(set(), {"x/y": ("2026-12-21", "ok", "a/b")}, {})
    assert "fallback not checked: x/y -> a/b" in problems


def test_every_price_is_positive_for_input():
    for model, (inp, out, read, write) in MODEL_MICRO_PER_1M.items():
        assert inp > 0 and out >= 0 and 0 < read <= inp <= write, model


def test_deepseek_cost_is_the_real_cost_times_the_multiplier():
    # 1,206 in / 2,048 out at 0.45 / 1.80 USD per 1M = 4,229.1 micro-USD, x2.5 rounded up.
    assert ai_cost_micro_credits("OPENAI", "deepseek/deepseek-v4.1-flash", 1_206, 2_048) == 10_573


def test_the_three_credit_rates_are_the_same_in_core():
    text = (REPO / "services/core-api/src/credit-multiplier.ts").read_text()
    core = {name: float(value) for name, value in re.findall(r"^export const (\w+_MULTIPLIER) = ([\d.]+);", text, re.M)}
    assert core == {
        "CREDIT_MULTIPLIER": CREDIT_MULTIPLIER,
        "RUN_MODEL_MULTIPLIER": RUN_MODEL_MULTIPLIER,
        "RUN_CONTAINER_MULTIPLIER": RUN_CONTAINER_MULTIPLIER,
    }
    assert (CREDIT_MULTIPLIER, RUN_MODEL_MULTIPLIER, RUN_CONTAINER_MULTIPLIER) == (2.5, 3, 1)


def test_online_suffix_prices_like_the_base_model():
    assert ai_cost_micro_credits("OPENAI", "anthropic/claude-opus-5-5:online", 1000, 1000) == 60_000


def test_unknown_model_bills_the_dearest_rate():
    assert ai_cost_micro_credits("OPENAI", "no/such-model", 1_000_000, 0) == max(
        rates[0] for rates in MODEL_MICRO_PER_1M.values()) * CREDIT_MULTIPLIER


@pytest.mark.parametrize("plan", ["FREE", "PRO", "ULTRA"])
def test_a_normal_turn_costs_less_than_the_plans_first_hold(plan):
    text = (REPO / "services/core-api/src/credit-multiplier.ts").read_text()
    block = text[text.index("CHAT_HOLD_MICRO = "):]
    hold = int(re.search(rf"{plan}: ([\d_]+)n", block).group(1).replace("_", ""))
    model = levers_for("PERSONAL", plan, Config()).model
    assert ai_cost_micro_credits("OPENAI", model, *NORMAL_TURN) <= hold, model
