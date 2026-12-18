from __future__ import annotations

import json
import logging
from typing import ClassVar

from langchain_core.messages import AIMessageChunk

from app.harness.runtime import HarnessRuntime
from tests.harness_fakes import CONV, USER, managed_ai, run, service


class FinishStream:
    """One scripted astream per model call; each item is (token text, finish_reason)."""

    scripts: ClassVar[list[list[tuple[str, str | None]]]] = []
    calls: ClassVar[int] = 0

    def __init__(self, **kwargs):
        pass

    def bind_tools(self, tools, **kwargs):
        return self

    async def astream(self, messages, **kwargs):
        script = type(self).scripts[min(type(self).calls, len(type(self).scripts) - 1)]
        type(self).calls += 1
        for text, finish in script:
            yield AIMessageChunk(
                content=text,
                response_metadata={"finish_reason": finish} if finish else {},
            )


def _payload(text: str = "안녕", **extra) -> dict:
    return {
        "text": text,
        "user_id": USER,
        "conversation_id": CONV,
        "job_id": "99999999-9999-4999-8999-999999999999",
        "access_mode": "AUTO",
        "ai": managed_ai(),
        "context": {},
        **extra,
    }


def _notices(items) -> list[dict]:
    return [chunk for mode, chunk in items if mode == "custom" and chunk.get("type") == "notice"]


def _tokens(items) -> list[str]:
    return [chunk["token"] for mode, chunk in items if mode == "custom" and "token" in chunk]


async def test_content_filter_emits_one_notice_and_never_retries(caplog):
    FinishStream.scripts = [[("안녕", None), ("하세요", "content_filter")]]
    FinishStream.calls = 0
    svc = service()
    with caplog.at_level(logging.INFO, logger="app.events"):
        items = await run(HarnessRuntime(svc, model_cls=FinishStream), _payload())
    assert FinishStream.calls == 1
    assert _notices(items) == [{"type": "notice", "text": "이 요청은 AI 제공사가 답하지 않았어요"}]
    assert _tokens(items) == ["안녕", "하세요"]
    assert svc.messages[-1].text == "안녕하세요\n\n이 요청은 AI 제공사가 답하지 않았어요"
    events = [
        json.loads(record.getMessage()) for record in caplog.records if record.name == "app.events"
    ]
    assert any(
        event["event"] == "model.refused" and event.get("reason") == "content_filter"
        for event in events
    )


async def test_length_twice_continues_once_and_warns():
    FinishStream.scripts = [
        [("부분1", None), ("부분2", "length")],
        [("이어1", None), ("이어2", "length")],
    ]
    FinishStream.calls = 0
    svc = service()
    items = await run(HarnessRuntime(svc, model_cls=FinishStream), _payload())
    assert FinishStream.calls == 2
    assert _tokens(items) == ["부분1", "부분2", "이어1", "이어2"]
    assert _notices(items) == [{"type": "notice", "text": "답변이 길어 일부가 잘렸어요."}]
    assert svc.messages[-1].text == "부분1부분2이어1이어2\n\n답변이 길어 일부가 잘렸어요."


async def test_length_then_stop_joins_the_continuation_without_a_notice():
    FinishStream.scripts = [
        [("가", "length")],
        [("나", "stop")],
    ]
    FinishStream.calls = 0
    svc = service()
    items = await run(HarnessRuntime(svc, model_cls=FinishStream), _payload())
    assert FinishStream.calls == 2
    assert _tokens(items) == ["가", "나"]
    assert _notices(items) == []
    assert svc.messages[-1].text == "가나"
