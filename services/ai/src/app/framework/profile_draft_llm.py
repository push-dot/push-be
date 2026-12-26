from __future__ import annotations

import asyncio
import logging
import re
from dataclasses import replace
from typing import TYPE_CHECKING, Annotated, Any

from pydantic import AliasChoices, BaseModel, BeforeValidator, ConfigDict, Field

from app.domain.errors import DomainError
from app.domain.profile_draft import parse_profile_draft

if TYPE_CHECKING:
    from langchain_core.language_models import BaseChatModel

    from app.config import Config
    from app.framework.permit import AiPermit

logger = logging.getLogger(__name__)

PROFILE_DRAFT_LLM_TIMEOUT_S = 20.0
MAX_CAREERS = 20
MAX_PROJECTS = 20
MAX_SKILLS = 100
MAX_SKILL_CHARS = 100
MAX_NAME_CHARS = 100
MAX_HEADLINE_CHARS = 200
MAX_INTRO_CHARS = 2000
MAX_CAREER_FIELD_CHARS = 200
MAX_CAREER_DESCRIPTION_CHARS = 500
MAX_PROJECT_NAME_CHARS = 200
MAX_PROJECT_DESCRIPTION_CHARS = 2000
MAX_PROJECT_PERIOD_CHARS = 50

_SYSTEM = (
    "이력서에서 프로필 초안을 뽑아요. 이력서에 적힌 사실만 옮겨요. "
    "추측하거나 지어내지 않아요. 없는 값은 빈 문자열, null, 빈 목록으로 둬요.\n"
    "displayName: 사람의 이름만. 괄호 안 부연 설명이나 직함은 빼요.\n"
    "headline: 이력서에 있는 직무나 한 줄 소개. 없으면 빈 문자열이에요.\n"
    "tenureYears: '3년 차'처럼 경력 연수가 명시된 경우만 정수로. 없으면 null이에요.\n"
    "intro: 소개/요약에 적힌 글을 옮겨요. 없으면 빈 문자열이에요.\n"
    "careers: 경력마다 company, title, start, end, description을 이력서 표기 그대로 채워요. "
    "재직 중이면 end는 '현재'예요. description은 이력서에 적힌 주요 업무나 성과예요. "
    "없으면 빈 문자열이에요.\n"
    "projects: 프로젝트마다 name, description, start, end를 채워요. "
    "description은 이력서에 적힌 내용을 옮겨요.\n"
    "skills: 이력서에 나열된 기술만 담아요."
)


def _text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return str(value)
    return ""


def _dicts(value: Any) -> list[dict[str, Any]]:
    if not isinstance(value, list):
        return []
    return [item for item in value if isinstance(item, dict)]


def _skill_values(value: Any) -> list[Any]:
    if isinstance(value, str):
        return value.split(",")
    return value if isinstance(value, list) else []


def _tenure(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        years = int(value)
    else:
        match = re.fullmatch(r"(\d{1,2})(?:\s*년(?:\s*차)?)?", str(value).strip())
        if match is None:
            return None
        years = int(match.group(1))
    return years if 0 <= years <= 60 else None


Text = Annotated[str, BeforeValidator(_text)]


class _Career(BaseModel):
    model_config = ConfigDict(extra="ignore")

    company: Text = ""
    title: Text = ""
    start: Text = ""
    end: Text = ""
    description: Text = ""


class _Project(BaseModel):
    model_config = ConfigDict(extra="ignore")

    name: Text = ""
    description: Text = ""
    start: Text = ""
    end: Text = ""


class ProfileDraftExtraction(BaseModel):
    model_config = ConfigDict(extra="ignore")

    displayName: Text = Field(default="", validation_alias=AliasChoices("displayName", "name"))
    headline: Text = ""
    tenureYears: Annotated[int | None, BeforeValidator(_tenure)] = None
    intro: Text = ""
    careers: Annotated[list[_Career], BeforeValidator(_dicts)] = Field(default_factory=list)
    projects: Annotated[list[_Project], BeforeValidator(_dicts)] = Field(default_factory=list)
    skills: Annotated[list[Text], BeforeValidator(_skill_values)] = Field(default_factory=list)


def _clip(value: str, limit: int) -> str:
    return value.strip()[:limit]


def _normalize(parsed: ProfileDraftExtraction) -> dict[str, Any]:
    careers = []
    item: Any
    for item in parsed.careers[:MAX_CAREERS]:
        career = {
            "company": _clip(item.company, MAX_CAREER_FIELD_CHARS),
            "title": _clip(item.title, MAX_CAREER_FIELD_CHARS),
            "start": _clip(item.start, MAX_CAREER_FIELD_CHARS),
            "end": _clip(item.end, MAX_CAREER_FIELD_CHARS),
        }
        description = _clip(item.description, MAX_CAREER_DESCRIPTION_CHARS)
        if description:
            career["description"] = description
        if any(career.values()):
            careers.append(career)
    projects = []
    for item in parsed.projects[:MAX_PROJECTS]:
        project = {
            "name": _clip(item.name, MAX_PROJECT_NAME_CHARS),
            "description": _clip(item.description, MAX_PROJECT_DESCRIPTION_CHARS),
            "start": _clip(item.start, MAX_PROJECT_PERIOD_CHARS),
            "end": _clip(item.end, MAX_PROJECT_PERIOD_CHARS),
        }
        if any(project.values()):
            projects.append(project)
    skills = []
    seen = set()
    for item in parsed.skills:
        skill = _clip(item, MAX_SKILL_CHARS)
        if skill and skill not in seen:
            seen.add(skill)
            skills.append(skill)
        if len(skills) == MAX_SKILLS:
            break
    return {
        "displayName": _clip(parsed.displayName, MAX_NAME_CHARS),
        "headline": _clip(parsed.headline, MAX_HEADLINE_CHARS),
        "tenureYears": parsed.tenureYears,
        "intro": _clip(parsed.intro, MAX_INTRO_CHARS),
        "careers": careers,
        "projects": projects,
        "skills": skills,
    }


async def _extract(text: str, *, permit: AiPermit, plan: str, config: Config, cls: type[BaseChatModel] | None) -> dict[str, Any]:
    from langchain_core.messages import HumanMessage, SystemMessage

    from app.domain.plan_levers import levers_for
    from app.framework.llm import astructured_reply, chat_model_for
    from app.framework.untrusted import DATA_RULE, as_data

    levers = levers_for("PERSONAL", plan, config)
    model = chat_model_for(
        replace(levers, effort=""), permit=permit, streaming=False, config=config, cls=cls, temperature=0
    )
    messages = [
        SystemMessage(content=_SYSTEM + "\n\n" + DATA_RULE),
        HumanMessage(content=as_data(text, "resume")),
    ]
    _raw, parsed = await astructured_reply(model, ProfileDraftExtraction, messages)
    if parsed is None:
        raise ValueError("profile draft LLM returned no usable JSON")
    return _normalize(parsed)


async def parse_profile_draft_llm(text: str, *, permit: AiPermit, plan: str = "FREE", config: Config | None = None, cls: type[BaseChatModel] | None = None) -> dict[str, Any]:
    """LLM profile draft, falling back to the label parser on any failure or without the user's AI agreement."""
    fallback = parse_profile_draft(text)
    if config is None or not text or not text.strip():
        return fallback
    try:
        return await asyncio.wait_for(
            _extract(text, permit=permit, plan=plan, config=config, cls=cls), PROFILE_DRAFT_LLM_TIMEOUT_S
        )
    except DomainError as err:
        logger.info("profile draft made by the label parser code=%s", err.code)
        return fallback
    except Exception:
        logger.warning("profile draft LLM parse failed; using label parser", exc_info=True)
        return fallback
