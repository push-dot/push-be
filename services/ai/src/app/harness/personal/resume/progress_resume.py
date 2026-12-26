"""Progress of reading the resume and GitHub, and the materials the intake panel offers."""

from __future__ import annotations

from typing import Any

from app.domain.app_screens import SCREENS
from app.harness.personal.resume.progress import (
    _GITHUB,
    _RESUME,
    _count,
    _dict,
    _github_page,
    _line,
    _names,
)
from app.harness.personal.resume.subject import github_links


def _file_name(inputs: dict[str, Any]) -> str:
    name = inputs.get("fileName") or inputs.get("file_name")
    if isinstance(name, str) and name.strip():
        return name.strip()
    for item in inputs.get("attachments") or []:
        if isinstance(item, dict):
            label = item.get("fileName") or item.get("file_name") or item.get("name")
            if isinstance(label, str) and label.strip():
                return label.strip()
    return ""


def resume_line(inputs: dict[str, Any], analysis: dict[str, Any]) -> dict[str, Any]:
    parsed = _dict(analysis.get("resume")) or _dict(analysis.get("parsed_resume")) or analysis
    links = _dict(parsed.get("personal_info")).get("links", parsed.get("links"))
    counts = [
        f"{label} {count}{unit}"
        for label, count, unit in (
            ("경력", _count(parsed.get("experience")), "건"),
            ("프로젝트", _count(parsed.get("projects")), "건"),
            ("링크", _count(links), "개"),
        )
        if count
    ]
    pages = parsed.get("pages") or parsed.get("page_count")
    head = f"{pages}쪽 · " if isinstance(pages, int) and pages > 0 else ""
    result = head + ", ".join(counts) if counts else head.removesuffix(" · ")
    return _line("read_resume", _RESUME[1], target=_file_name(inputs), resultLine=result)


def github_line(analysis: dict[str, Any]) -> dict[str, Any]:
    found = _dict(analysis.get("github"))
    scanned, matched = found.get("repos_scanned"), found.get("repos_matched")
    result = (
        f"저장소 {scanned}개 중 공고 관련 {matched}개"
        if isinstance(scanned, int) and isinstance(matched, int)
        else ""
    )
    return _line(
        "explore_github",
        _GITHUB[1],
        target=str(found.get("username") or ""),
        resultLine=result,
        extra=_names(found.get("matched_repos")),
    )


_TONE_OPTIONS = (
    {"id": "preserve", "label": "원래 말투로"},
    {"id": "professional", "label": "전문적으로"},
    {"id": "confident", "label": "자신 있게"},
    {"id": "concise", "label": "짧게"},
    {"id": "technical", "label": "기술 중심으로"},
    {"id": "collaborative", "label": "협업 중심으로"},
)


def _github_found_label(analysis: dict[str, Any]) -> str:
    found: Any = analysis.get("github") if isinstance(analysis.get("github"), dict) else {}
    url = str(found.get("url") or "").strip()
    if url:
        return url
    username = str(found.get("username") or "").strip()
    if not username:
        return ""
    if "github.com" in username.lower():
        return username
    return f"github.com/{username}"


def _material_rows(inputs: dict[str, Any], analysis: dict[str, Any]) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    file_name = _file_name(inputs)
    if file_name:
        sub = SCREENS["documents"].ko if inputs.get("documentId") else "올린 파일"
        rows.append({"id": "m_file", "label": file_name, "sub": sub, "action": "change"})
    posting: Any = inputs.get("posting") if isinstance(inputs.get("posting"), dict) else {}
    company = str(posting.get("company") or "").strip()
    title = str(posting.get("title") or "").strip()
    if company or title:
        row = {
            "id": "m_posting",
            "label": title or company,
            "sub": "홈 › 북마크 공고" if inputs.get("postingId") else "붙여넣은 링크",
            "action": "change",
        }
        if company:
            row["badge"] = company[:1]
        rows.append(row)
    links = github_links(inputs.get("github"))
    provided = ", ".join(links)
    page = ""
    pages: Any = inputs.get("pages") if isinstance(inputs.get("pages"), dict) else {}
    for url in pages:
        if _github_page(str(url)):
            page = str(url)
            break
    found = _github_found_label(analysis)
    if provided:
        rows.append({"id": "m_github", "label": provided, "sub": "내 링크", "action": "change"})
    elif page:
        rows.append({"id": "m_github", "label": page, "sub": "내 링크", "action": "change"})
    elif found:
        rows.append(
            {"id": "m_github", "label": found, "sub": "이력서에서 찾았어요", "action": "change"}
        )
    return rows


_MATERIAL_KEYS = {
    "m_file": ("fileName", "file_name", "attachments", "documentId"),
    "m_posting": ("posting", "postingId"),
    "m_github": ("github",),
}


def without_materials(inputs: dict[str, Any], skipped: list[str]) -> dict[str, Any]:
    kept = dict(inputs)
    for material in skipped:
        for key in _MATERIAL_KEYS.get(material, ()):
            kept.pop(key, None)
    if "m_github" in skipped and "pages" in kept:
        kept["pages"] = {
            url: page for url, page in (kept.get("pages") or {}).items() if not _github_page(str(url))
        }
    return kept


def intake_panel(inputs: dict[str, Any] | None, analysis: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    bag = inputs if isinstance(inputs, dict) else {}
    found = analysis if isinstance(analysis, dict) else {}
    sections = [
        {
            "id": "targets",
            "kind": "chips",
            "title": "무엇을 만들까요?",
            "multiple": True,
            "options": [
                {"id": "resume", "label": "이력서"},
                {"id": "portfolio", "label": "포트폴리오"},
                {"id": "cover_letter", "label": "자기소개서"},
            ],
            "selected": ["resume"],
        }
    ]
    rows = _material_rows(bag, found)
    if rows:
        sections.append(
            {
                "id": "materials",
                "kind": "toggle",
                "title": "가져올 자료를 골라 주세요",
                "options": [{key: row[key] for key in ("id", "label", "sub", "badge") if key in row} for row in rows],
                "selected": [row["id"] for row in rows],
            }
        )
    sections.append(
        {
            "id": "tone",
            "kind": "chips",
            "title": "어떤 말투로 쓸까요?",
            "options": [dict(item) for item in _TONE_OPTIONS],
            "selected": ["preserve"],
        }
    )
    return sections
