"""One answer written by two calls: the joint, the end, and shown text equal to saved text."""

from __future__ import annotations

import asyncio
from typing import ClassVar

import pytest
from langchain_core.messages import AIMessage, AIMessageChunk, HumanMessage

from app.framework.models import chat_model
from app.framework.permit import AiPermit
from app.harness import graph as graph_module
from app.harness.answer_text import AnswerPart
from app.harness.graph import _complete
from app.harness.turn_notes import CONTINUATION_NOTE, LENGTH_NOTICE
from tests.harness_fakes import USER

_STALL = None
_CALL = [{"name": "get_posting", "args": "{}", "id": "c1", "index": 0}]


def _part(before: str, pieces: list[str], *, cut: bool = False) -> str:
    part = AnswerPart(before, sentences=cut)
    shown = "".join([*(part.feed(piece) for piece in pieces), part.finish(cut=cut)])
    assert shown == part.text
    return shown


@pytest.mark.parametrize(
    ("before", "pieces", "added"),
    [
        ("비용이 크면 비관", ["적", " 락으로 가요."], "적 락으로 가요."),
        ("비용이 크면 비관", ["비", "관적", " 락."], "적 락."),
        ("비용이 크면 비관", ["\n\n비관", "적 락."], "적 락."),
        ("첫 문장이에요. 둘째 문장을 쓰", ["둘째 ", "문장을 ", "쓰고 있어요."], "고 있어요."),
        ("값은 100", ["00원", "이에요."], "00원이에요."),
        ("안녕하세요", ["안녕", "하세요", " 반가워요"], " 반가워요"),
        ("안녕하세요", ["안녕"], ""),
        ("다 썼어요.", [" 이제 ", "끝이에요."], " 이제 끝이에요."),
    ],
)
def test_a_repeated_start_is_dropped_and_anything_else_is_kept(before, pieces, added):
    assert _part(before, pieces) == added


@pytest.mark.parametrize(
    ("before", "pieces", "added"),
    [
        (
            "가 나",
            [" 좋아요. 8", ". 데드락이 생겨", "요. 준비한 티가 나지"],
            " 좋아요. 8. 데드락이 생겨요.",
        ),
        ("가 나", [" 좋아요.\n\n8", ". "], " 좋아요."),
        ("가 나", ["중간에 끊긴"], ""),
        ("표\n| a |", [" b |\n| c. d ", "| e |\n| f. g"], " b |\n| c. d | e |"),
        ("목록\n- 하", ["나\n- 둘\n- 셋째는"], "나\n- 둘"),
        ("예시\n```py\nx = 1\ny =", [" 2\nprint(a. b", " c"], " 2\n```"),
        ("예시\n```py\nx = 1", ["\n```\n끝났어요. 다음"], "\n```\n끝났어요."),
        ("예시\n", ["  ```js\n  a()\n  b("], "  ```js\n  a()\n  ```"),
        ("```\nfoo(ba", ["r"], "\n```"),
    ],
)
def test_a_cut_end_stops_at_the_last_complete_sentence_or_line(before, pieces, added):
    assert _part(before, pieces, cut=True) == added


def test_a_line_end_shows_the_line_without_waiting_for_a_sentence():
    part = AnswerPart("시작", sentences=True)
    assert part.feed(" 줄\n| a | b |\n| c") == " 줄\n| a | b |"


class _Chat:
    """Scripted calls of (text, finish reason or tool chunks); a None text never answers."""

    job_id = "job"
    scripts: ClassVar[list] = []
    asked: ClassVar[list] = []

    def __init__(self, thinking: str = "full"):
        self.thinking = thinking

    def continuing(self):
        return type(self)("least")

    async def astream(self, messages, **kwargs):
        _Chat.asked.append((self.thinking, messages))
        for text, end in _Chat.scripts.pop(0):
            if text is _STALL:
                await asyncio.Event().wait()
            if isinstance(end, list):
                yield AIMessageChunk(content=text, tool_call_chunks=end)
            else:
                yield AIMessageChunk(
                    content=text, response_metadata={"finish_reason": end} if end else {}
                )


@pytest.fixture
def said(monkeypatch):
    events: list[dict] = []
    monkeypatch.setattr(graph_module, "emit", events.append)
    return events


async def _answer(scripts, **options):
    _Chat.scripts, _Chat.asked = scripts, []
    return await _complete(
        _Chat(),
        [HumanMessage("질문")],
        first_chunk_timeout=0.05,
        idle_chunk_timeout=0.05,
        **options,
    )


def _shown(events) -> str:
    return "".join(event.get("token", "") for event in events)


async def test_a_break_inside_a_word_is_joined_and_only_the_second_call_thinks_least(said):
    reply = await _answer([[("비용이 크면 비관", "length")], [("비관", None), ("적 락.", "stop")]])
    assert reply.content == _shown(said) == "비용이 크면 비관적 락."
    assert [thinking for thinking, _messages in _Chat.asked] == ["full", "least"]
    before, note = _Chat.asked[1][1][-2:]
    assert (before.content, note.content) == ("비용이 크면 비관", CONTINUATION_NOTE)


async def test_a_second_length_end_is_cut_to_the_last_sentence(said):
    reply = await _answer(
        [[("하나예요. 둘", "length")], [("이에요. 준비한 ", None), ("티가 나지", "length")]]
    )
    assert _shown(said) == "하나예요. 둘이에요."
    assert reply.content == f"하나예요. 둘이에요.\n\n{LENGTH_NOTICE}"
    assert said[-1] == {"type": "notice", "text": LENGTH_NOTICE}


async def test_a_tool_call_in_the_continuation_keeps_the_text_before_it(said):
    reply = await _answer(
        [[("공고를 찾", "length")], [("아볼게", None), ("", _CALL), ("", "tool_calls")]]
    )
    assert reply.content == _shown(said) == "공고를 찾아볼게"
    assert [call["name"] for call in reply.tool_calls] == ["get_posting"]


async def test_a_stall_with_text_goes_on_without_the_repetition_and_with_the_least_thinking(said):
    reply = await _answer(
        [[("비용이 크면 비관", None), (_STALL, None)], [("비관적", None), (" 락.", "stop")]]
    )
    assert reply.content == _shown(said) == "비용이 크면 비관적 락."
    assert [thinking for thinking, _messages in _Chat.asked] == ["full", "least"]


async def test_a_stall_before_the_first_word_asks_the_same_again_with_its_thinking(said):
    reply = await _answer([[(_STALL, None)], [("안녕하세요.", "stop")]])
    assert reply.content == _shown(said) == "안녕하세요."
    assert [thinking for thinking, _messages in _Chat.asked] == ["full", "full"]


async def test_a_stall_in_the_continuation_goes_on_after_what_was_shown(said):
    reply = await _answer(
        [
            [("하나예요. 둘", "length")],
            [("이에요. 셋", None), (" ", None), (_STALL, None)],
            [("셋이에요. 넷", "length")],
        ]
    )
    assert _shown(said) == "하나예요. 둘이에요.셋이에요."
    assert reply.content == f"{_shown(said)}\n\n{LENGTH_NOTICE}"
    assert [m.content for m in _Chat.asked[2][1] if isinstance(m, AIMessage)] == [
        "하나예요. 둘",
        "이에요.",
    ]


async def test_text_only_answers_are_joined_the_same_way(said):
    reply = await _answer(
        [[("하나예요. 둘", "length")], [("둘이에요. 셋", "length")]], text_only=True
    )
    assert _shown(said) == "하나예요. 둘이에요."
    assert reply.content == f"하나예요. 둘이에요.\n\n{LENGTH_NOTICE}"


@pytest.mark.parametrize("blank", ["", "\n\n"])
async def test_a_first_call_that_only_thought_is_asked_the_same_again_with_the_least_thinking(
    said, blank
):
    reply = await _answer([[("", None), (blank, "length")], [("안녕하세요.", "stop")]])
    assert reply.content.strip() == _shown(said).strip() == "안녕하세요."
    assert [thinking for thinking, _messages in _Chat.asked] == ["full", "least"]
    assert _Chat.asked[1][1] == _Chat.asked[0][1]


async def test_a_call_that_thinks_longer_than_the_first_chunk_limit_is_not_stalled(said):
    class _Thinks(_Chat):
        async def astream(self, messages, **kwargs):
            for _ in range(8):
                await asyncio.sleep(0.02)
                yield AIMessageChunk(content="")
            yield AIMessageChunk(content="안녕하세요.", response_metadata={"finish_reason": "stop"})

    reply = await _complete(
        _Thinks(), [HumanMessage("질문")], first_chunk_timeout=0.1, idle_chunk_timeout=0.1
    )
    assert reply.content == _shown(said) == "안녕하세요."


def test_a_thinking_chunk_of_the_provider_reaches_the_stall_watch():
    # The shape Opus sends through OpenRouter while it thinks (read 2026-12-24): empty content, the thought beside it.
    chunk = {
        "id": "g",
        "object": "chat.completion.chunk",
        "created": 1,
        "model": "anthropic/claude-opus-5.5",
        "choices": [
            {
                "index": 0,
                "finish_reason": None,
                "delta": {
                    "content": "",
                    "role": "assistant",
                    "reasoning": "I'm planning",
                    "reasoning_details": [
                        {"type": "reasoning.text", "text": "I'm planning", "index": 0}
                    ],
                },
            }
        ],
    }
    model = chat_model(
        permit=AiPermit(None, USER),
        api_key="k",
        model="anthropic/claude-opus-5-5",
        base_url="http://ai.test",
    )
    made = model._convert_chunk_to_generation_chunk(chunk, AIMessageChunk, None)
    assert made is not None and made.message.content == ""
