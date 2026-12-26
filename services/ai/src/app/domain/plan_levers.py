from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from app.domain.entities import PLAN_CREDITS_MICRO, PLAN_FREE, PLAN_PRO, PLAN_ULTRA

_DEFAULT_FREE = "deepseek/deepseek-v4.1-flash-1017"
_DEFAULT_PRO = "anthropic/claude-sonnet-5-5"
_DEFAULT_ULTRA = "anthropic/claude-opus-5-5"
_DEFAULT_EMPLOYER_ULTRA = "anthropic/claude-fable-5-1"

_ROWS = {
    ("PERSONAL", "FREE"): ("model_free", _DEFAULT_FREE, "LOW", "basic", "same", "same", PLAN_CREDITS_MICRO[PLAN_FREE]),
    ("PERSONAL", "PRO"): ("model_pro", _DEFAULT_PRO, "MEDIUM", "extended", "plus1", "up1", PLAN_CREDITS_MICRO[PLAN_PRO]),
    ("PERSONAL", "ULTRA"): ("model_ultra", _DEFAULT_ULTRA, "HIGH", "full", "plus2", "top", PLAN_CREDITS_MICRO[PLAN_ULTRA]),
    ("EMPLOYER", ""): ("model_pro", _DEFAULT_PRO, "MEDIUM", "extended", "plus1", "up1", 0),
    ("EMPLOYER", "BASIC"): ("model_pro", _DEFAULT_PRO, "MEDIUM", "extended", "plus1", "up1", 18_000_000),
    ("EMPLOYER", "PRO"): ("model_ultra", _DEFAULT_ULTRA, "HIGH", "full", "plus2", "top", 90_000_000),
    ("EMPLOYER", "ULTRA"): (
        "model_employer_ultra", _DEFAULT_EMPLOYER_ULTRA, "MAX", "full", "all", "all", 180_000_000,
    ),
}


@dataclass(frozen=True, slots=True)
class PlanLevers:
    model: str
    effort: str
    reference: str
    tenure: str
    score_band: str
    monthly_micro: int


def _cfg(config: object, name: str, default: str) -> str:
    value = getattr(config, name, None)
    if value is None or value == "":
        return default
    return str(value)


def levers_for(audience: str, plan: str | None, config: object) -> PlanLevers:
    who = (audience or "").strip().upper()
    tier = (plan or "").strip().upper()
    if who == "PERSONAL" and tier == "":
        tier = "FREE"
    row = _ROWS.get((who, tier))
    if row is None:
        raise ValueError("unsupported audience or plan")
    field, default, effort, reference, tenure, score_band, monthly_micro = row
    return PlanLevers(
        _cfg(config, field, default), effort, reference, tenure, score_band, monthly_micro,
    )


# OpenRouter provider pins, the 개인정보처리방침 국외 이전 list: US providers that do not train
# on requests. Checked 2026-11-09 against openrouter.ai/api/v1/models/<model>/endpoints and
# /api/v1/providers (headquarters US); see decisions.tsv. A prefix ending in "/" covers its family.
_US_PROVIDERS = (
    ("deepseek/deepseek-v4.1-flash-1017", ("together", "fireworks")),
    ("deepseek/deepseek-v4.1-flash-1214", ("together", "fireworks")),
    ("anthropic/", ("anthropic",)),
    ("openai/text-embedding-3-small", ("openai",)),
)


# Vision input is not declared by the text pin's providers on OpenRouter's model page
# (features.supports_image_urls / supports_base64_image_input are null for together and fireworks).
# DeepInfra declares both, is US-headquartered and does not train on requests, so only
# the vision call path may use them. Checked 2026-12-14 against the model page and
# /api/v1/providers.
_VISION_PROVIDERS = ("deepinfra",)


def provider_for(model: str, *, vision: bool = False) -> dict[str, Any]:
    """OpenRouter provider preferences; a model without a pinned list is refused before any call."""
    base = model.removesuffix(":online")
    if vision and base == _DEFAULT_FREE:
        return {
            "only": list(_VISION_PROVIDERS),
            "allow_fallbacks": False,
            "data_collection": "deny",
            "zdr": True,
        }
    for name, only in _US_PROVIDERS:
        if base == name or (name.endswith("/") and base.startswith(name)):
            # `order` names the same companies: without it, allow_fallbacks=False stops at the first one, even on a 429.
            order = {"order": list(only)} if len(only) > 1 else {}
            return {**order, "only": list(only), "allow_fallbacks": False, "data_collection": "deny"}
    from app.domain.errors import not_configured
    raise not_configured("model " + base + " has no approved provider")


def openrouter_route(model: str, *, vision: bool = False) -> dict[str, Any]:
    """Request fields every OpenRouter chat call carries. Web search always runs on Exa."""
    route: dict[str, Any] = {"provider": provider_for(model, vision=vision)}
    if model.endswith(":online"):
        route["plugins"] = [{"id": "web", "engine": "exa"}]
    return route
