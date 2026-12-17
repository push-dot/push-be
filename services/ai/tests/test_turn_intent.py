from __future__ import annotations

import asyncio

import pytest
from langchain_core.messages import AIMessage

from app.harness.personal.resume import turn_intent
from app.harness.personal.resume.turn_intent import about_flow, obvious_flow_reply

_LABELS = ["원래 말투로", "짧게", "기술 중심으로", "협업 중심으로"]


@pytest.mark.parametrize(
    "text",
    [
        "짧게",
        "짧게 해 주세요",
        "기술 중심으로 부탁해",
        "협업 중심으로 바꿔 줘",
        "그만",
        "취소할래",
        "닫기",
    ],
)
def test_obvious_flow_reply_matches_labels_and_answer_words(text):
    assert obvious_flow_reply(text, _LABELS)


@pytest.mark.parametrize(
    "text",
    [
        "사람인 로그인 정보를 저장해 줘",
        "오늘 날씨 알려 줘",
        "짧",
    ],
)
def test_obvious_flow_reply_rejects_other_requests(text):
    assert not obvious_flow_reply(text, _LABELS)


def test_obvious_flow_reply_ignores_blank_labels():
    assert not obvious_flow_reply("아무 말이나 해요", ["", "  "])


class _LLM:
    def __init__(self, answer=None, error=None, delay=0):
        self.answer = answer
        self.error = error
        self.delay = delay
        self.calls: list = []

    async def ainvoke(self, messages, **kwargs):
        self.calls.append(messages)
        if self.delay:
            await asyncio.sleep(self.delay)
        if self.error is not None:
            raise self.error
        return AIMessage(content=self.answer or "")


async def test_about_flow_is_false_only_on_a_clear_other():
    assert not await about_flow(
        _LLM("OTHER"), "어떤 말투로 쓸까요?", _LABELS, "로그인 정보 저장해 줘"
    )
    assert not await about_flow(
        _LLM(" other. "), "어떤 말투로 쓸까요?", _LABELS, "로그인 정보 저장해 줘"
    )
    assert await about_flow(_LLM("FLOW"), "어떤 말투로 쓸까요?", _LABELS, "담백하게 써 줘")
    assert await about_flow(_LLM("OTHER: 다른 요청"), "어떤 말투로 쓸까요?", _LABELS, "다른 요청")
    assert await about_flow(_LLM("모르겠어요"), "어떤 말투로 쓸까요?", _LABELS, "다른 요청")


async def test_about_flow_errors_keep_the_flow():
    assert await about_flow(_LLM(error=RuntimeError("boom")), "질문", _LABELS, "다른 요청")
    assert await about_flow(None, "질문", _LABELS, "다른 요청")


async def test_about_flow_times_out_to_the_flow(monkeypatch):
    monkeypatch.setattr(turn_intent, "_FLOW_TIMEOUT_S", 0.01)
    assert await about_flow(_LLM("OTHER", delay=1), "질문", _LABELS, "다른 요청")
