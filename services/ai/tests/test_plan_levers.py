from __future__ import annotations

import pytest

from app.config import load_config
from app.domain.errors import DomainError
from app.domain.plan_levers import (
    _ROWS,
    PlanLevers,
    levers_for,
    openrouter_route,
    provider_for,
)
from app.infrastructure.openai_client import (
    OpenAIClient,
    completion_body,
    stream_body,
)
from tests.permits import PERMIT

FREE = "deepseek/deepseek-v4.1-flash-1017"
PRO = "anthropic/claude-sonnet-5-5"
ULTRA = "anthropic/claude-opus-5-5"
EMPLOYER_ULTRA = "anthropic/claude-fable-5-1"
PIN = {"allow_fallbacks": False, "data_collection": "deny"}
DEEPSEEK_US = {"order": ["together", "fireworks"], "only": ["together", "fireworks"], **PIN}
ANTHROPIC_US = {"only": ["anthropic"], **PIN}
VISION_US = {"only": ["deepinfra"], "zdr": True, **PIN}


def _cfg():
    return load_config()


@pytest.mark.parametrize(
    ("audience", "plan", "expected"),
    [
        ("PERSONAL", "FREE", PlanLevers(FREE, "LOW", "basic", "same", "same", 1_800_000)),
        ("PERSONAL", None, PlanLevers(FREE, "LOW", "basic", "same", "same", 1_800_000)),
        ("PERSONAL", "", PlanLevers(FREE, "LOW", "basic", "same", "same", 1_800_000)),
        ("PERSONAL", "PRO", PlanLevers(PRO, "MEDIUM", "extended", "plus1", "up1", 27_000_000)),
        ("PERSONAL", "ULTRA", PlanLevers(ULTRA, "HIGH", "full", "plus2", "top", 108_000_000)),
        ("EMPLOYER", "BASIC", PlanLevers(PRO, "MEDIUM", "extended", "plus1", "up1", 18_000_000)),
        ("EMPLOYER", None, PlanLevers(PRO, "MEDIUM", "extended", "plus1", "up1", 0)),
        ("EMPLOYER", "", PlanLevers(PRO, "MEDIUM", "extended", "plus1", "up1", 0)),
        ("EMPLOYER", "PRO", PlanLevers(ULTRA, "HIGH", "full", "plus2", "top", 90_000_000)),
        ("EMPLOYER", "ULTRA", PlanLevers(EMPLOYER_ULTRA, "MAX", "full", "all", "all", 180_000_000)),
    ],
)
def test_levers_for_plan_table(audience, plan, expected):
    assert levers_for(audience, plan, _cfg()) == expected


def test_levers_read_model_ids_from_config(monkeypatch):
    monkeypatch.setenv("MODEL_FREE", "custom/free")
    monkeypatch.setenv("MODEL_PRO", "custom/pro")
    monkeypatch.setenv("MODEL_ULTRA", "custom/ultra")
    monkeypatch.setenv("MODEL_EMPLOYER_ULTRA", "custom/employer-ultra")
    cfg = load_config()
    assert levers_for("PERSONAL", "FREE", cfg).model == "custom/free"
    assert levers_for("PERSONAL", "PRO", cfg).model == "custom/pro"
    assert levers_for("EMPLOYER", "BASIC", cfg).model == "custom/pro"
    assert levers_for("PERSONAL", "ULTRA", cfg).model == "custom/ultra"
    assert levers_for("EMPLOYER", "PRO", cfg).model == "custom/ultra"
    assert levers_for("EMPLOYER", "ULTRA", cfg).model == "custom/employer-ultra"
    # A configured model outside the pinned list is refused, not sent unpinned.
    with pytest.raises(DomainError):
        provider_for("custom/free")


def test_empty_model_env_keeps_defaults(monkeypatch):
    monkeypatch.setenv("MODEL_FREE", "")
    monkeypatch.setenv("MODEL_PRO", "")
    monkeypatch.setenv("MODEL_ULTRA", "")
    monkeypatch.setenv("MODEL_EMPLOYER_ULTRA", "")
    cfg = load_config()
    assert levers_for("PERSONAL", None, cfg).model == FREE
    assert levers_for("PERSONAL", "PRO", cfg).model == PRO
    assert levers_for("PERSONAL", "ULTRA", cfg).model == ULTRA
    assert levers_for("EMPLOYER", "ULTRA", cfg).model == EMPLOYER_ULTRA


def test_client_default_base_url_is_openrouter():
    from inspect import signature

    assert signature(OpenAIClient.__init__).parameters["base_url"].default == (
        "https://openrouter.ai/api/v1")


@pytest.mark.parametrize(("audience", "plan"), sorted(_ROWS))
def test_every_plan_model_is_pinned_to_us_providers(audience, plan):
    model = levers_for(audience, plan, _cfg()).model
    expected = DEEPSEEK_US if model == FREE else ANTHROPIC_US
    messages = [{"role": "user", "content": "hi"}]
    for body in (completion_body(model, messages, "low"), stream_body(model, messages, "low"),
                 completion_body(model + ":online", messages)):
        assert body["provider"] == expected
    assert completion_body(model + ":online", messages)["plugins"] == [
        {"id": "web", "engine": "exa"}]
    assert "plugins" not in completion_body(model, messages)


def test_vision_route_uses_image_capable_providers_only():
    assert provider_for(FREE, vision=True) == VISION_US
    assert provider_for(FREE) == DEEPSEEK_US
    assert provider_for(PRO, vision=True) == ANTHROPIC_US
    assert openrouter_route(FREE, vision=True)["provider"] == VISION_US
    assert openrouter_route(FREE)["provider"] == DEEPSEEK_US
    messages = [{"role": "user", "content": [{"type": "text", "text": "hi"}]}]
    assert completion_body(FREE, messages, "low", vision=True)["provider"] == VISION_US
    assert stream_body(FREE, messages, "low", vision=True)["provider"] == VISION_US
    assert completion_body(FREE, messages, "low")["provider"] == DEEPSEEK_US


class _CaptureModel:
    def __init__(self, **kwargs):
        self.kwargs = kwargs


def test_chat_model_for_passes_the_vision_route():
    from app.framework.llm import chat_model_for

    cfg = _cfg()
    levers = levers_for("PERSONAL", "FREE", cfg)
    vision = chat_model_for(levers, permit=PERMIT, streaming=False, config=cfg, cls=_CaptureModel, vision=True)
    assert vision.kwargs["extra_body"]["provider"] == VISION_US
    text = chat_model_for(levers, permit=PERMIT, streaming=False, config=cfg, cls=_CaptureModel)
    assert text.kwargs["extra_body"]["provider"] == DEEPSEEK_US


class _Capture:
    def __init__(self):
        self.body = None

    async def post(self, url, json=None, headers=None):
        self.body = json

        class _Resp:
            status_code = 200

            def json(self):
                return {"choices": [{"message": {"content": "ok"}}],
                        "usage": {"prompt_tokens": 1, "completion_tokens": 1}}

        return _Resp()


async def test_managed_client_chat_body_pins_every_model():
    client = OpenAIClient(base_url="https://openrouter.ai/api/v1", config=_cfg())
    capture = _Capture()
    client._client = capture
    await client.chat("sk", FREE, "", "hi", "low")
    assert capture.body["provider"] == DEEPSEEK_US
    await client.chat("sk", PRO, "", "hi", "medium")
    assert capture.body["provider"] == ANTHROPIC_US


async def test_vision_request_body_carries_privacy_preferences():
    client = OpenAIClient(base_url="https://openrouter.ai/api/v1", config=_cfg())
    capture = _Capture()
    client._client = capture
    await client.chat("sk", FREE, "", [{"type": "text", "text": "hi"}], "low", vision=True)
    assert capture.body["provider"] == VISION_US
    assert capture.body["provider"]["data_collection"] == "deny"
    assert capture.body["provider"]["zdr"] is True
    assert capture.body["provider"]["allow_fallbacks"] is False


class _Refusing:
    def __init__(self, status=404):
        self.status = status
        self.body = None
        self.calls = 0

    async def post(self, url, json=None, headers=None):
        self.calls += 1
        self.body = json

        class _Resp:
            status_code = self.status

            def json(self):
                return {"error": {"message": "No allowed providers are available"}}

        return _Resp()


async def test_vision_provider_refusal_fails_closed_without_an_unpinned_retry():
    from app.framework.provider_failure import ProviderHttpError

    client = OpenAIClient(base_url="https://openrouter.ai/api/v1", config=_cfg())
    capture = _Refusing()
    client._client = capture
    with pytest.raises(ProviderHttpError):
        await client.chat("sk", FREE, "", "hi", "low", vision=True)
    assert capture.calls == 1
    assert capture.body["provider"] == VISION_US


def test_allowed_providers_equal_the_companies_the_policy_names():
    """문구와 버전을 먼저 고친다: change the consent text and its version before this list."""
    import json
    from pathlib import Path

    from app.domain.plan_levers import _US_PROVIDERS, _VISION_PROVIDERS

    named = json.loads(
        (Path(__file__).parents[3] / "packages/contracts/ai-providers.json").read_text(encoding="utf-8"))
    chat = {name for model, only in _US_PROVIDERS if "embedding" not in model for name in only}
    embedding = {name for model, only in _US_PROVIDERS if "embedding" in model for name in only}
    assert sorted(chat) == named["chat"]
    assert sorted(embedding) == named["embedding"]
    assert sorted(_VISION_PROVIDERS) == named["scan"]


@pytest.mark.parametrize("model", [FREE, "deepseek/deepseek-v4.1-flash-1214"])
async def test_both_companies_busy_is_the_normal_error_and_no_third_one_is_named(model):
    """OpenRouter tries the companies in `order`; with allow_fallbacks off it stops after them."""
    from app.framework.provider_failure import ProviderHttpError

    client = OpenAIClient(base_url="https://openrouter.ai/api/v1", config=_cfg())
    capture = _Refusing(429)
    client._client = capture
    with pytest.raises(ProviderHttpError) as err:
        await client.chat("sk", model, "", "hi", "low")
    assert err.value.status_code == 429
    assert capture.calls == 1
    assert capture.body["provider"] == DEEPSEEK_US
    assert "models" not in capture.body and "route" not in capture.body
