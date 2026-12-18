from __future__ import annotations

from langchain_core.messages import HumanMessage, SystemMessage
from langgraph.checkpoint.memory import MemorySaver
from pydantic import BaseModel

from app.framework.untrusted import DATA_RULE
from app.harness.graph import astream_harness, build_harness_graph
from app.harness.personal.prompt import (
    capability_block,
    fixed_system_message,
    identity_prompt,
)
from app.harness.policy import Tier
from app.harness.registry import REGISTRY
from app.harness.tools import HarnessSpec, ToolContext, ToolSpec
from tests.fakes import ScriptedChat


class _DB:
    def q(self):
        return self

    async def fetch(self, *args):
        return []

    async def fetchrow(self, *args):
        return None

    async def fetchval(self, *args):
        return None

    async def execute(self, *args):
        return "OK"


async def _seen(monkeypatch, *, bot=None, summary="", quick=None):
    from app.harness.personal import conversation_memory

    async def no_recall(_db, _state):
        return []

    monkeypatch.setattr(conversation_memory, "recall_lines", no_recall)
    chat = ScriptedChat([{"content": "확인했어요"}])
    graph = build_harness_graph(
        REGISTRY["personal"], MemorySaver(), model=chat, db=_DB(), core=object()
    )
    payload = {
        "messages": [HumanMessage(content="안녕", id="h1")],
        "user_id": "11111111-1111-4111-8111-111111111111",
        "conversation_id": "22222222-2222-4222-8222-222222222222",
        "job_id": "33333333-3333-4333-8333-333333333333",
        "access_mode": "AUTO",
        "bot": bot,
        "summary": summary,
        "quick_start": quick,
    }
    async for _event in astream_harness(
        graph, payload, {"configurable": {"thread_id": "thread-1"}}
    ):
        pass
    return chat.seen[0]


def _texts(messages) -> list[str]:
    return [str(message.content) for message in messages if isinstance(message, SystemMessage)]


async def test_messages_zero_is_byte_identical_across_users_and_bots(monkeypatch):
    web = await _seen(monkeypatch)
    bot = await _seen(
        monkeypatch,
        bot={
            "kind": "company",
            "name": "모아페이",
            "company": "모아페이",
            "postingId": "p1",
            "postingTitle": "백엔드",
        },
        summary="지난 대화를 접었어요",
        quick={"instruction": "빠른 시작 지시", "inputs": {"x": 1}},
    )

    assert web[0].content == bot[0].content
    assert isinstance(web[0].content, str)
    assert DATA_RULE in web[0].content
    assert "에이전트" not in web[0].content
    assert "요금제" not in web[0].content
    assert "지난 대화를 접었어요" not in web[0].content
    assert any("지난 대화를 접었어요" in text for text in _texts(bot))
    assert any("모아페이 Bot" in text for text in _texts(bot))
    assert any("빠른 시작 지시" in text for text in _texts(bot))


def test_fixed_prompt_has_cache_control_block_only_when_asked():
    plain = fixed_system_message("고정", cache=False)
    cached = fixed_system_message("고정", cache=True)
    assert plain.content == "고정"
    assert cached.content == [
        {"type": "text", "text": "고정", "cache_control": {"type": "ephemeral"}}
    ]


def test_identity_block_uses_bot_words_not_the_fixed_prompt():
    web = identity_prompt(None)
    app = identity_prompt({"kind": "push"})
    assert web.startswith("당신은 Push에서 구직자의 커리어를 돕는 에이전트예요.")
    assert "요금제" in web
    assert app.startswith('당신은 Push에서 구직자의 커리어를 돕는 "Push Bot"이에요.')
    assert "요금제" not in app and "플랜" in app


def test_capability_block_reflects_gmail_flag(monkeypatch):
    monkeypatch.delenv("GOOGLE_GMAIL_BETA_ENABLED", raising=False)
    assert "Gmail과 외부 메일은 읽을 수 없어요" in capability_block()
    monkeypatch.setenv("GOOGLE_GMAIL_BETA_ENABLED", "true")
    assert "Gmail은 읽기만 돼요" in capability_block()


async def test_write_with_a_placeholder_never_runs(monkeypatch):
    from app.harness.personal import conversation_memory

    async def no_recall(_db, _state):
        return []

    monkeypatch.setattr(conversation_memory, "recall_lines", no_recall)
    runs: list[str] = []

    class WriteArgs(BaseModel):
        body: str

    async def write(_ctx: ToolContext, args: WriteArgs) -> dict:
        runs.append(args.body)
        return {"ok": True}

    spec = HarnessSpec(
        id="personal",
        prompt="help",
        tools=[ToolSpec("write_doc", Tier.SAFE_WRITE, WriteArgs, write, lambda _args: "쓰기")],
    )
    chat = ScriptedChat(
        [{"tool_calls": [{
            "name": "write_doc",
            "args": {"body": "[회사명]에 지원해요"},
            "id": "c1",
            "type": "tool_call",
        }]}]
    )
    graph = build_harness_graph(spec, MemorySaver(), model=chat, db=_DB(), core=object())
    payload = {
        "messages": [HumanMessage(content="써 줘")],
        "user_id": "11111111-1111-4111-8111-111111111111",
        "conversation_id": "22222222-2222-4222-8222-222222222222",
        "job_id": "33333333-3333-4333-8333-333333333333",
        "access_mode": "AUTO",
    }
    events = []
    async for event in astream_harness(
        graph, payload, {"configurable": {"thread_id": "thread-1"}}
    ):
        events.append(event)
    assert runs == []
    assert any(
        event.get("type") == "tool"
        and event.get("state") == "err"
        and event.get("result", {}).get("error") == "PLACEHOLDER_ARGS"
        for event in events
    )
