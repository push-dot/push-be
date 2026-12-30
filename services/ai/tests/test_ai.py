from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from uuid import uuid4

import pytest

from app.domain import entities as ent
from app.domain.errors import DomainError
from app.domain.services.ai import AIGate
from app.domain.services.ai_service import AIService
from app.framework.permit import AiPermit
from app.harness.runtime import HarnessRuntime
from tests.harness_fakes import ScriptedLC, run, service
from tests.stubs import (
    FakeDB,
    StubAiUsageStore,
    StubApplicationStore,
    StubChatCompleter,
    StubOperationStore,
    StubUserStore,
)


def _now():
    return datetime.now(UTC)


def _managed():
    return ent.AiOptions(provider="OPENAI", model="gpt-4o-mini",
                         effort="LOW")


def _user(plan="ULTRA"):
    return ent.User(id=uuid4(), provider="dev", provider_subject="d",
                    display_name="d", created_at=_now(), plan=plan)


def _gate(managed_key="", chat=None):
    g = AIGate(FakeDB(), managed_key, chat)
    g.users = StubUserStore(_user())
    g.usage = StubAiUsageStore()
    return g


async def test_gate_complete_managed():
    chat = StubChatCompleter(text="hello", in_tokens=3, out_tokens=5)
    g = _gate(managed_key="sk-managed", chat=chat)
    c = await g.complete(uuid4(), _managed(), "sys", "hi")
    assert c.text == "hello" and c.input_tokens == 3 and c.output_tokens == 5
    assert chat.got == {"key": "sk-managed",
                       "model": "anthropic/claude-opus-5-5",
                       "system": "sys", "user": "hi", "reasoning": "high"}


async def test_gate_complete_managed_not_configured():
    g = _gate(chat=StubChatCompleter())
    with pytest.raises(DomainError) as e:
        await g.complete(uuid4(), _managed(), "", "hi")
    assert e.value.code == "NOT_CONFIGURED"


async def test_gate_complete_provider_failure():
    chat = StubChatCompleter(err=RuntimeError("boom"))
    g = _gate(managed_key="sk", chat=chat)
    with pytest.raises(DomainError) as e:
        await g.complete(uuid4(), _managed(), "", "hi")
    assert e.value.code == "PROVIDER_ERROR"


async def test_gate_ultra_resume_requires_ultra_plan():
    user_id = uuid4()
    g = _gate("sk-managed", chat=StubChatCompleter())
    g.users = StubUserStore(ent.User(id=user_id, provider="dev",
                                   provider_subject="d", display_name="d",
                                   created_at=_now(), plan="FREE"))
    ai = ent.AiOptions(provider="OPENAI", model="m", effort="LOW", ultra_resume=True)
    with pytest.raises(DomainError) as e:
        await g.check(user_id, ai)
    assert e.value.code == "FEATURE_DISABLED"

    g.users = StubUserStore(ent.User(id=user_id, provider="dev",
                                   provider_subject="d", display_name="d",
                                   created_at=_now(), plan="ULTRA"))
    await g.check(user_id, ai)


async def test_check_reads_the_user_and_the_month_at_the_same_time():
    user_seen, spent_seen = asyncio.Event(), asyncio.Event()

    class Users(StubUserStore):
        async def get(self, id_):
            user_seen.set()
            await asyncio.wait_for(spent_seen.wait(), 1)
            return _user("FREE")

    class Usage(StubAiUsageStore):
        async def sum_cost_since(self, user_id, since):
            spent_seen.set()
            await asyncio.wait_for(user_seen.wait(), 1)
            return 0

    gate = _gate("sk-managed", chat=StubChatCompleter())
    gate.users = Users()
    gate.usage = Usage()
    await gate.check(uuid4(), _managed())


async def test_a_turn_without_consent_never_reaches_the_model(monkeypatch):
    built: list[object] = []

    class Seeing(ScriptedLC):
        def __init__(self, **kwargs):
            built.append(self)
            super().__init__(**kwargs)

    async def refused(self):
        return False

    monkeypatch.setattr(AiPermit, "_agreed", refused)
    svc = service()
    with pytest.raises(DomainError) as err:
        await run(HarnessRuntime(svc, model_cls=Seeing), {
            "text": "안녕",
            "user_id": "88888888-8888-4888-8888-888888888888",
            "conversation_id": "77777777-7777-4777-8777-777777777777",
            "job_id": "99999999-9999-4999-8999-999999999999",
            "access_mode": "AUTO",
            "ai": {"provider": "OPENAI", "model": "managed", "effort": "LOW"},
            "context": {},
        })
    assert err.value.code == "CONSENT_REQUIRED"
    assert built == []
    assert svc.messages == []


async def test_gate_managed_monthly_limit():
    user_id = uuid4()
    g = _gate("sk-managed", chat=StubChatCompleter())
    g.users = StubUserStore(_user("FREE"))
    await g.check(user_id, _managed())
    g.usage = StubAiUsageStore([
        ent.AiUsage(id=uuid4(), user_id=user_id, provider="OPENAI",
                    model="m", managed=True, input_tokens=1, output_tokens=1,
                    cost_micro_credits=1_800_000,
                    status="SETTLED", created_at=_now())])
    with pytest.raises(DomainError) as e:
        await g.check(user_id, _managed())
    assert e.value.code == "FEATURE_DISABLED"
    assert "FREE" in e.value.message
    g.usage = StubAiUsageStore()
    g.users = StubUserStore(_user("PRO"))
    await g.check(user_id, _managed())
    g.usage = StubAiUsageStore([
        ent.AiUsage(id=uuid4(), user_id=user_id, provider="OPENAI",
                    model="m", managed=True, input_tokens=1, output_tokens=1,
                    cost_micro_credits=ent.PLAN_CREDITS_MICRO["PRO"],
                    status="SETTLED", created_at=_now())])
    with pytest.raises(DomainError) as e:
        await g.check(user_id, _managed())
    assert e.value.code == "FEATURE_DISABLED"


async def test_gate_ignores_a_client_sent_model():
    user_id = uuid4()
    managed_chat = StubChatCompleter(text="router")
    g = AIGate(FakeDB(), "sk-managed", managed_chat)
    g.users = StubUserStore(_user())
    g.usage = StubAiUsageStore()
    ai = ent.AiOptions(provider="OPENAI",
                       model="opencode-go/deepseek-v4.1-flash-1017",
                       effort="LOW")
    c = await g.complete(user_id, ai, "", "hi")
    assert c.text == "router"
    assert managed_chat.got["model"] == "anthropic/claude-opus-5-5"


async def test_gate_web_search_managed_uses_online_suffix():
    user_id = uuid4()
    chat = StubChatCompleter(text="answer")
    g = _gate("sk-managed", chat=chat)
    ai = ent.AiOptions(provider="OPENAI", model="m", effort="LOW", web_search=True)
    await g.complete(user_id, ai, "sys", "hi")
    assert chat.got["model"] == "anthropic/claude-opus-5-5:online"


async def test_gate_ignores_client_provider_and_model():
    user_id = uuid4()
    chat = StubChatCompleter(text="managed")
    g = _gate("sk-managed", chat=chat)
    g.users = StubUserStore(_user("PRO"))
    ai = ent.AiOptions(provider="CLAUDE", model="claude-sonnet-4",
                       effort="LOW")
    c = await g.complete(user_id, ai, "", "hi")
    assert c.text == "managed" and chat.got["key"] == "sk-managed"
    assert chat.got["model"] == "anthropic/claude-sonnet-5-5"
    assert ai.provider == "OPENAI"


async def test_gate_stream_passes_assistant_prefix():
    user_id = uuid4()

    class RecordingClient(StubChatCompleter):
        async def chat_stream(self, api_key, model, system, user, usage,
                              reasoning="", extra_headers=None,
                              assistant_prefix=""):
            self.prefix = assistant_prefix
            async for tok in super().chat_stream(
                    api_key, model, system, user, usage, reasoning,
                    extra_headers, assistant_prefix):
                yield tok

    chat = RecordingClient(text="ok")
    g = _gate("sk-managed", chat=chat)
    usage = {}
    toks = [t async for t in g.stream(
        user_id, _managed(), "sys", "hi", usage,
        assistant_prefix="partial-")]
    assert toks == ["ok"] and chat.prefix == "partial-"


def _ai_svc(gate, ops, usage, apps):
    svc = AIService(FakeDB(), gate)
    svc.ops = ops
    svc.usage = usage
    svc.applications = apps
    return svc


async def test_generate_creates_operation_and_usage():
    user_id, app_id = uuid4(), uuid4()
    ops, usage = StubOperationStore(), StubAiUsageStore()
    chat = StubChatCompleter(text="generated", in_tokens=10, out_tokens=20)
    gate = _gate(managed_key="sk", chat=chat)
    gate.usage = usage
    app = ent.Application(id=app_id, user_id=user_id, job_id=uuid4(),
                          company="c", title="t", created_at=_now(),
                          updated_at=_now())
    svc = _ai_svc(gate, ops, usage, StubApplicationStore(app=app))
    op = await svc.generate(user_id, _managed(), "write", app_id, [])
    assert op.type == ent.OP_AI_GENERATE and op.status == ent.OP_SUCCEEDED
    assert len(usage.items) == 1
    u = usage.items[0]
    assert (u.input_tokens == 10 and u.output_tokens == 20 and u.managed
            and u.provider == "OPENAI" and u.status == ent.USAGE_SETTLED)
    assert u.operation_id == op.id


async def test_generate_bad_application():
    svc = _ai_svc(AIGate(FakeDB(), "", None), StubOperationStore(),
                  StubAiUsageStore(), StubApplicationStore())
    with pytest.raises(DomainError) as e:
        await svc.generate(uuid4(), _managed(), "x", uuid4(), [])
    assert e.value.code == "NOT_FOUND"

