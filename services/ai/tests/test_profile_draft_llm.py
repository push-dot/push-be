from __future__ import annotations

import asyncio
from typing import ClassVar

from langchain_core.messages import AIMessage

from app.config import Config
from app.domain.plan_levers import levers_for
from app.domain.profile_draft import parse_profile_draft
from app.framework import profile_draft_llm
from app.framework.profile_draft_llm import parse_profile_draft_llm
from tests.permits import PERMIT

LABELED = (
    "이름: 김서준\n"
    "한 줄: 백엔드\n"
    "연차: 5\n"
    "소개: 서버를 만듭니다\n"
    "경력:\n"
    "푸시 | 백엔드 | 2020-01 | 2024-03\n"
    "기술: Kotlin, Spring\n"
)

LABEL_DRAFT = {
    "displayName": "김서준",
    "headline": "백엔드",
    "tenureYears": 5,
    "intro": "서버를 만듭니다",
    "careers": [
        {
            "company": "푸시",
            "title": "백엔드",
            "start": "2020-01",
            "end": "2024-03",
        }
    ],
    "projects": [],
    "skills": ["Kotlin", "Spring"],
}

BLANK = {
    "displayName": "",
    "headline": "",
    "tenureYears": None,
    "intro": "",
    "careers": [],
    "projects": [],
    "skills": [],
}


class _FakeLLM:
    args: ClassVar[dict] = {}
    text: ClassVar[str] = ""
    tool: ClassVar[bool] = True
    last: ClassVar[dict] = {}

    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.schema = None
        self.tool_choice = None

    def bind_tools(self, tools, **kwargs):
        self.schema = tools[0]
        self.tool_choice = kwargs.get("tool_choice")
        return self

    async def ainvoke(self, messages, config=None, **kwargs):
        type(self).last = {
            "messages": messages,
            "config": config,
            "model": self.kwargs.get("model"),
            "schema": self.schema,
            "tool_choice": self.tool_choice,
            "temperature": self.kwargs.get("temperature"),
            "extra_body": self.kwargs.get("extra_body"),
        }
        calls = []
        if self.tool:
            calls = [
                {
                    "name": self.schema.__name__,
                    "id": "call-1",
                    "args": self.args,
                }
            ]
        return AIMessage(content=self.text, tool_calls=calls)


async def test_llm_success_normalizes_fields_and_drops_unknown_keys():
    class _Fake(_FakeLLM):
        args: ClassVar[dict] = {
            "name": "  한서윤  ",
            "headline": " 풀스택 개발자 ",
            "tenureYears": "3년 차",
            "intro": "가" * 3000,
            "careers": [
                {
                    "company": " 모노랩 ",
                    "title": "풀스택 개발자",
                    "start": "2023.03",
                    "end": "현재",
                    "description": "  결제 시스템을 만들었어요.  ",
                    "extra": "drop",
                },
                {"company": "", "title": "", "start": "", "end": "", "description": "  "},
            ],
            "projects": [
                {
                    "name": "카트메이트",
                    "description": "장보기 추천",
                    "start": "2025",
                    "end": "2025",
                    "link": "drop",
                }
            ],
            "skills": [" TypeScript ", "", "TypeScript", "  "],
            "unknown": "drop",
        }

    config = Config()
    draft = await parse_profile_draft_llm("이력서 본문", permit=PERMIT, plan="PRO", config=config, cls=_Fake)

    assert draft == {
        "displayName": "한서윤",
        "headline": "풀스택 개발자",
        "tenureYears": 3,
        "intro": "가" * 2000,
        "careers": [
            {
                "company": "모노랩",
                "title": "풀스택 개발자",
                "start": "2023.03",
                "end": "현재",
                "description": "결제 시스템을 만들었어요.",
            }
        ],
        "projects": [
            {
                "name": "카트메이트",
                "description": "장보기 추천",
                "start": "2025",
                "end": "2025",
            }
        ],
        "skills": ["TypeScript"],
    }
    assert _Fake.last["model"] == levers_for("PERSONAL", "PRO", config).model
    assert _Fake.last["tool_choice"] == "auto"
    assert _Fake.last["temperature"] == 0
    assert "reasoning" not in _Fake.last["extra_body"]
    assert set(_Fake.last["schema"].model_fields) == {
        "displayName",
        "headline",
        "tenureYears",
        "intro",
        "careers",
        "projects",
        "skills",
    }
    system = _Fake.last["messages"][0].content
    assert "지어내지 않아요" in system
    assert "`ProfileDraftExtraction` 도구를 한 번 호출" in system
    assert '<data source="resume">' in _Fake.last["messages"][1].content


async def test_career_description_is_capped_and_omitted_when_blank():
    class _Fake(_FakeLLM):
        args: ClassVar[dict] = {
            "careers": [
                {"company": "가", "title": "나", "description": "가" * 600},
                {"company": "다", "title": "라", "description": "   "},
            ]
        }

    draft = await parse_profile_draft_llm("이력서 본문", permit=PERMIT, config=Config(), cls=_Fake)
    assert draft["careers"] == [
        {
            "company": "가",
            "title": "나",
            "start": "",
            "end": "",
            "description": "가" * 500,
        },
        {"company": "다", "title": "라", "start": "", "end": ""},
    ]


async def test_llm_empty_fields_return_a_blank_draft():
    class _Fake(_FakeLLM):
        args: ClassVar[dict] = {}

    draft = await parse_profile_draft_llm("이력서 본문", permit=PERMIT, config=Config(), cls=_Fake)
    assert draft == BLANK


async def test_llm_timeout_falls_back_to_the_label_parser(monkeypatch):
    class _Slow(_FakeLLM):
        async def ainvoke(self, messages, config=None, **kwargs):
            await asyncio.sleep(1)
            raise AssertionError("unreachable")

    monkeypatch.setattr(profile_draft_llm, "PROFILE_DRAFT_LLM_TIMEOUT_S", 0.01)
    draft = await parse_profile_draft_llm(LABELED, permit=PERMIT, config=Config(), cls=_Slow)
    assert draft == LABEL_DRAFT


async def test_llm_invalid_json_falls_back_to_the_label_parser():
    class _Fake(_FakeLLM):
        tool = False
        text = "JSON을 만들 수 없어요."

    draft = await parse_profile_draft_llm(LABELED, permit=PERMIT, config=Config(), cls=_Fake)
    assert draft == LABEL_DRAFT


async def test_llm_error_falls_back_to_the_label_parser():
    class _Boom(_FakeLLM):
        async def ainvoke(self, messages, config=None, **kwargs):
            raise RuntimeError("provider down")

    draft = await parse_profile_draft_llm(LABELED, permit=PERMIT, config=Config(), cls=_Boom)
    assert draft == LABEL_DRAFT


async def test_no_config_uses_the_label_parser_without_calling_the_llm():
    class _Boom(_FakeLLM):
        def __init__(self, **kwargs):
            raise AssertionError("LLM must not be built without config")

    draft = await parse_profile_draft_llm(LABELED, permit=PERMIT, cls=_Boom)
    assert draft == LABEL_DRAFT
    assert parse_profile_draft("") == BLANK
