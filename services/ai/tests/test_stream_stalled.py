from __future__ import annotations

import asyncio
import json
import logging
from typing import ClassVar

import pytest
from langchain_core.messages import AIMessageChunk

from app.harness import graph as graph_module
from app.harness.graph import StreamStalled
from app.harness.runtime import HarnessRuntime
from app.harness.turn_notes import STALL_NOTICE
from tests.harness_fakes import CONV, managed_ai, run, service


class StallStream:
    """Each script is one model call; a None text stalls until the watchdog cancels it."""

    scripts: ClassVar[list[list[tuple[str | None, str | None]]]] = []
    calls: ClassVar[int] = 0

    def __init__(self, **kwargs):
        pass

    def bind_tools(self, tools, **kwargs):
        return self

    async def astream(self, messages, **kwargs):
        script = type(self).scripts[min(type(self).calls, len(type(self).scripts) - 1)]
        type(self).calls += 1
        for text, finish in script:
            if text is None:
                await asyncio.Event().wait()
                return
            yield AIMessageChunk(
                content=text,
                response_metadata={"finish_reason": finish} if finish else {},
            )


def _payload(text: str = "안녕", **extra) -> dict:
    return {
        "text": text,
        "user_id": "88888888-8888-4888-8888-888888888888",
        "conversation_id": CONV,
        "job_id": "99999999-9999-4999-8999-999999999999",
        "access_mode": "AUTO",
        "ai": managed_ai(),
        "context": {},
        **extra,
    }


def _tokens(items) -> list[str]:
    return [chunk["token"] for mode, chunk in items if mode == "custom" and "token" in chunk]


def _notices(items) -> list[dict]:
    return [chunk for mode, chunk in items if mode == "custom" and chunk.get("type") == "notice"]


def _stall_events(caplog) -> list[dict]:
    events = []
    for record in caplog.records:
        if record.name != "app.events":
            continue
        payload = json.loads(record.getMessage())
        if payload["event"] == "stream.stalled":
            events.append(payload)
    return events


async def test_mid_stream_stall_retries_once_without_duplicate_tokens(monkeypatch, caplog):
    monkeypatch.setattr(graph_module, "FIRST_CHUNK_TIMEOUT_S", 0.05)
    monkeypatch.setattr(graph_module, "CHUNK_IDLE_TIMEOUT_S", 0.05)
    StallStream.scripts = [
        [("안녕", None), ("하세요", None), (" ", None), (None, None)],
        [("반가워요", "stop")],
    ]
    StallStream.calls = 0
    svc = service()
    with caplog.at_level(logging.INFO, logger="app.events"):
        items = await run(HarnessRuntime(svc, model_cls=StallStream), _payload())
    assert StallStream.calls == 2
    assert _tokens(items) == ["안녕", "하세요", " ", "반가워요"]
    assert "".join(_tokens(items)) == "안녕하세요 반가워요"
    assert _notices(items) == []
    assert svc.messages[-1].text == "안녕하세요 반가워요"
    events = _stall_events(caplog)
    assert len(events) == 1
    assert events[0]["phase"] == "mid_stream"
    assert events[0]["attempt"] == 1
    assert events[0]["emitted_chars"] == len("안녕하세요 ")


async def test_retry_that_repeats_the_emitted_prefix_does_not_duplicate_it(monkeypatch):
    monkeypatch.setattr(graph_module, "FIRST_CHUNK_TIMEOUT_S", 0.05)
    monkeypatch.setattr(graph_module, "CHUNK_IDLE_TIMEOUT_S", 0.05)
    StallStream.scripts = [
        [("안녕", None), ("하세요", None), (None, None)],
        [("안녕", None), ("하세요", None), (" 반가워요", "stop")],
    ]
    StallStream.calls = 0
    svc = service()
    items = await run(HarnessRuntime(svc, model_cls=StallStream), _payload())
    assert StallStream.calls == 2
    assert _tokens(items) == ["안녕", "하세요", " 반가워요"]
    assert "".join(_tokens(items)) == "안녕하세요 반가워요"
    assert svc.messages[-1].text == "안녕하세요 반가워요"


async def test_second_stall_emits_notice_and_settles_the_failed_turn(monkeypatch, caplog):
    monkeypatch.setattr(graph_module, "FIRST_CHUNK_TIMEOUT_S", 0.05)
    monkeypatch.setattr(graph_module, "CHUNK_IDLE_TIMEOUT_S", 0.05)
    StallStream.scripts = [[(None, None)], [(None, None)]]
    StallStream.calls = 0
    svc = service()
    items = []
    with caplog.at_level(logging.INFO, logger="app.events"), pytest.raises(StreamStalled):
        async for item in HarnessRuntime(svc, model_cls=StallStream).astream(
            _payload(), {"configurable": {"thread_id": str(CONV)}}
        ):
            items.append(item)
    assert StallStream.calls == 2
    assert _notices(items) == [{"type": "notice", "text": STALL_NOTICE}]
    assert svc.ai.released, "the failed turn releases its credit reservation"
    events = _stall_events(caplog)
    assert [event["attempt"] for event in events] == [1, 2]
    assert [event["phase"] for event in events] == ["first_chunk", "first_chunk"]


async def test_first_chunk_timeout_retries_and_recovers(monkeypatch):
    monkeypatch.setattr(graph_module, "FIRST_CHUNK_TIMEOUT_S", 0.05)
    monkeypatch.setattr(graph_module, "CHUNK_IDLE_TIMEOUT_S", 0.05)
    StallStream.scripts = [[(None, None)], [("안녕", "stop")]]
    StallStream.calls = 0
    svc = service()
    items = await run(HarnessRuntime(svc, model_cls=StallStream), _payload())
    assert StallStream.calls == 2
    assert _tokens(items) == ["안녕"]
    assert _notices(items) == []
    assert svc.messages[-1].text == "안녕"
