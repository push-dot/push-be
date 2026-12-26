from __future__ import annotations

import re
from typing import Any

from app.domain.entities import Block

_PREFIXES = ("이름:", "한 줄:", "연차:", "소개:", "기술:", "경력:")
_HEADING_LEVEL = 2
_MAX_DESCRIPTION_CHARS = 500
_YEAR_MONTH = re.compile(r"^(\d{4})[.-](\d{1,2})$")
_YEAR_MONTH_DAY = re.compile(r"^(\d{4})[.-](\d{1,2})[.-](\d{1,2})$")


def parse_profile_draft(text: str) -> dict[str, Any]:
    draft: dict[str, Any] = {
        "displayName": "",
        "headline": "",
        "tenureYears": None,
        "intro": "",
        "careers": [],
        "projects": [],
        "skills": [],
    }
    if not text or not text.strip():
        return draft
    in_careers = False
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        label, value = _label(line)
        if label == "경력":
            in_careers = True
            career = _career(value)
            if career is not None:
                draft["careers"].append(career)
            continue
        if label == "이름":
            in_careers = False
            draft["displayName"] = value
            continue
        if label == "한 줄":
            in_careers = False
            draft["headline"] = value
            continue
        if label == "소개":
            in_careers = False
            draft["intro"] = value
            continue
        if label == "연차":
            in_careers = False
            draft["tenureYears"] = _tenure(value)
            continue
        if label == "기술":
            in_careers = False
            draft["skills"] = _skills(value)
            continue
        if in_careers:
            career = _career(line)
            if career is not None:
                draft["careers"].append(career)
    return draft


def _label(line: str) -> tuple[str | None, str]:
    for prefix in _PREFIXES:
        if line.startswith(prefix):
            return prefix[:-1], line[len(prefix):].strip()
    return None, ""


def _tenure(value: str) -> int | None:
    text = value.strip()
    if text.endswith("년"):
        text = text[:-1].strip()
    if text.isdigit():
        return int(text)
    return None


def _skills(value: str) -> list[str]:
    return [item.strip() for item in value.split(",") if item.strip()]


def _career(line: str) -> dict[str, str] | None:
    if line.count("|") != 3:
        return None
    company, title, start, end = (part.strip() for part in line.split("|"))
    return {"company": company, "title": title, "start": start, "end": end}


def _text(value: Any) -> str:
    if value is None:
        return ""
    return str(value).strip()


def _period(value: Any) -> str:
    text = _text(value)
    if text == "현재":
        return ""
    day = _YEAR_MONTH_DAY.match(text)
    if day is not None:
        return f"{day.group(1)}-{int(day.group(2)):02d}-{int(day.group(3)):02d}"
    month = _YEAR_MONTH.match(text)
    if month is not None:
        return f"{month.group(1)}-{int(month.group(2)):02d}-01"
    return text


def _paragraphs(text: str) -> list[str]:
    return [line.strip() for line in text.splitlines() if line.strip()]


def _career_line(career: dict[str, Any]) -> str:
    company = _text(career.get("company"))
    title = _text(career.get("title"))
    start = _period(career.get("start"))
    end = _period(career.get("end"))
    description = _text(career.get("description"))[:_MAX_DESCRIPTION_CHARS]
    if not any((company, title, start, end, description)):
        return ""
    parts = [company, title, start, end]
    if description:
        parts.append(description)
    return " | ".join(parts)


def _project_line(project: dict[str, Any]) -> str:
    name = _text(project.get("name"))
    description = _text(project.get("description"))
    if not name:
        return description
    if not description:
        return name
    return f"{name} — {description}"


def draft_to_document(draft: dict[str, Any], raw_text: str) -> tuple[dict[str, Any], list[Block]]:
    nodes: list[dict[str, Any]] = []
    blocks: list[Block] = []

    def add(kind: str, text: str, level: int | None = None) -> None:
        block_id = f"block-{len(blocks) + 1}"
        attrs: dict[str, Any] = {"blockId": block_id}
        if level is not None:
            attrs["level"] = level
        nodes.append({"type": kind, "attrs": attrs,
                      "content": [{"type": "text", "text": text}]})
        blocks.append(Block(id=block_id, text=text, claim_status="UNSUPPORTED"))

    def section(title: str, lines: list[str]) -> None:
        if not lines:
            return
        add("heading", title, _HEADING_LEVEL)
        for line in lines:
            add("paragraph", line)

    headline = _text(draft.get("headline"))
    intro = _text(draft.get("intro"))
    careers = [_career_line(item) for item in draft.get("careers") or []
               if isinstance(item, dict)]
    projects = [_project_line(item) for item in draft.get("projects") or []
                if isinstance(item, dict)]
    skills = [_text(item) for item in draft.get("skills") or []]
    careers = [line for line in careers if line]
    projects = [line for line in projects if line]
    skills = [skill for skill in skills if skill]

    if not any((headline, intro, careers, projects, skills)):
        section("소개", _paragraphs(raw_text))
    else:
        section("한 줄", _paragraphs(headline))
        section("소개", _paragraphs(intro))
        section("경력", careers)
        section("프로젝트", projects)
        section("기술", [", ".join(skills)] if skills else [])
    return {"type": "doc", "content": nodes}, blocks
