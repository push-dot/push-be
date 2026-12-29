"""Readable names for resume sections."""

from __future__ import annotations

import re

# Lookup key, Korean name, English name. Longer keys win, so "work experience" beats "experience".
_SECTION_ROWS: tuple[tuple[tuple[str, ...], str, str], ...] = (
    (("summary", "profile", "about", "intro", "요약", "소개"), "요약", "Summary"),
    (("technical skills", "tech stack", "skills", "skill", "기술 스택", "기술"), "기술", "Skills"),
    (("work experience", "experience", "career", "employment", "경력"), "경력", "Experience"),
    (("projects", "project", "프로젝트"), "프로젝트", "Projects"),
    (("education", "학력"), "학력", "Education"),
    (("certifications", "certification", "certificates", "certificate", "자격증"), "자격증", "Certifications"),
    (("awards", "award", "수상"), "수상", "Awards"),
    (("languages", "language", "english", "어학"), "어학", "Languages"),
    (("result metrics", "achievements", "achievement", "metrics", "results", "성과"), "성과", "Impact"),
    (("contact info", "contact", "links", "연락처"), "연락처", "Contact"),
    (("cover letter", "자기소개서"), "자기소개서", "Cover letter"),
    (("portfolio", "포트폴리오"), "포트폴리오", "Portfolio"),
)
_SECTION_KEYS: list[tuple[str, str, str]] = sorted(
    ((key, ko, en) for keys, ko, en in _SECTION_ROWS for key in keys),
    key=lambda item: len(item[0]),
    reverse=True,
)
_EXACT_KEYS = {key for key, _ko, _en in _SECTION_KEYS}
_HANGUL = re.compile(r"[\uac00-\ud7a3]")


def _section_key(label: str) -> str:
    return " ".join(label.casefold().replace("_", " ").replace("-", " ").split())


def _section_tail(raw: str, key: str) -> str:
    """The part of `raw` after `key`, with "_" and "-" read as spaces while matching."""
    folded = raw.casefold()
    index = 0
    cursor = 0
    while cursor < len(key) and index < len(raw):
        char = " " if raw[index] in "_-" else folded[index]
        if key[cursor] == " ":
            if char != " ":
                break
            while index < len(raw) and raw[index] in " _-":
                index += 1
            while cursor < len(key) and key[cursor] == " ":
                cursor += 1
            continue
        if char != key[cursor]:
            break
        index += 1
        cursor += 1
    while index < len(raw) and raw[index] in " _-":
        index += 1
    return raw[index:].strip()


def section_name(label: str, lang: str) -> str:
    """The name a person reads. A field id such as experience_acme becomes 경력 · Acme.
    A name the person wrote, such as Skills list, stays."""
    raw = str(label or "").strip()
    if not raw:
        return raw
    folded = _section_key(raw)
    for key, ko, en in _SECTION_KEYS:
        if folded == key:
            return en if lang == "en" else ko
    # Only a field id is taken apart: one with "_", or a Korean answer that is still Latin.
    if "_" in raw or (lang == "ko" and _HANGUL.search(raw) is None):
        for key, ko, en in _SECTION_KEYS:
            if not folded.startswith(key + " "):
                continue
            name = en if lang == "en" else ko
            rest = _section_tail(raw, key)
            if _section_key(rest) in _EXACT_KEYS:
                return name
            if rest.islower():
                rest = rest[:1].upper() + rest[1:]
            return f"{name} · {rest}" if rest else name
    return raw.replace("_", " ")
