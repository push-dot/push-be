"""Names and types of files."""
from __future__ import annotations

from collections.abc import Mapping
from typing import Any

_RESUME_EXT = (".pdf", ".docx", ".doc")


def _file_label(value: object) -> str:
    return value.strip() if isinstance(value, str) else ""


def _is_resume_file(name: str) -> bool:
    return name.lower().endswith(_RESUME_EXT)


def resume_source(state: Mapping[str, Any]) -> str:
    inputs: Any = state.get("inputs") if isinstance(state.get("inputs"), dict) else {}
    if inputs.get("source") == "external":
        return "external"
    for item in inputs.get("attachments") or []:
        if isinstance(item, dict):
            mime = str(item.get("mimeType") or item.get("mime_type") or item.get("mime") or "")
            name = _file_label(item.get("fileName") or item.get("file_name") or item.get("name"))
            lowered = mime.lower()
            file_mime = "pdf" in lowered or "word" in lowered or "officedocument" in lowered
            if file_mime or _is_resume_file(name):
                return "external"
        elif _is_resume_file(_file_label(item)):
            return "external"
    if _is_resume_file(_file_label(inputs.get("fileName") or inputs.get("file_name"))):
        return "external"
    return "profile"


_ROLE_ENUM = {"dev", "data", "design", "plan", "marketing", "sales", "hr", "ops"}
_ROLE_WORDS = (
    "프론트엔드",
    "백엔드",
    "풀스택",
    "데이터",
    "디자인",
    "기획",
    "마케팅",
    "머신러닝",
    "devops",
    "ios",
    "android",
    "qa",
)
_NAME_CAP = 80
_UNSAFE = set('/\\:*?"<>|')


def _file_part(value: str) -> str:
    kept = [ch for ch in value if ch not in _UNSAFE and ord(ch) >= 32 and not ch.isspace()]
    return "".join(kept).strip("._")


def _resume_word() -> str:
    from app.harness.reply_lang import turn_lang

    return "Resume" if turn_lang.get() == "en" else "이력서"


def _cap_stem(stem: str) -> str:
    stem = stem.strip("._")
    if len(stem) > _NAME_CAP:
        stem = stem[:_NAME_CAP].rstrip("._")
    return stem or _resume_word()


def _role_word(text: str) -> str:
    lowered = text.lower()
    for word in _ROLE_WORDS:
        if word.lower() in lowered:
            return word
    return ""


def _target_role(state: dict[str, Any]) -> str:
    posting = _target_posting(state)
    if not posting:
        return ""
    labeled = []
    for key in ("role", "job_category", "jobCategory", "category"):
        value = posting.get(key)
        if isinstance(value, str) and value.strip():
            labeled.append(value.strip())
    title = posting.get("title")
    title = title.strip() if isinstance(title, str) else ""
    for field in labeled:
        if field.lower() in _ROLE_ENUM:
            continue
        hit = _role_word(field)
        if hit:
            return hit
        if len(field) <= 20 and not any(ch.isspace() for ch in field):
            return _file_part(field)
    return _role_word(title)


def _original_stem(state: dict[str, Any]) -> str:
    inputs: Any = state.get("inputs") if isinstance(state.get("inputs"), dict) else {}
    raw = ""
    for item in inputs.get("attachments") or []:
        if isinstance(item, dict):
            raw = _file_label(item.get("fileName") or item.get("file_name") or item.get("name"))
        elif _is_resume_file(_file_label(item)):
            raw = _file_label(item)
        if raw:
            break
    if not raw:
        raw = _file_label(inputs.get("fileName") or inputs.get("file_name")) or _resume_word() + ".pdf"
    return raw.rsplit(".", 1)[0] if "." in raw else raw


def edited_pdf_name(state: dict[str, Any], display_name: str) -> str:
    company = _file_part(_target_company(state))
    if company:
        parts = [_file_part(display_name), company, _file_part(_target_role(state))]
        return _cap_stem("_".join(part for part in parts if part)) + ".pdf"
    from app.harness.reply_lang import turn_lang

    english = turn_lang.get() == "en"
    stem = _file_part(_original_stem(state)) or _resume_word()
    suffix = "_edited" if english else "_수정본"
    room = _NAME_CAP - len(suffix)
    if len(stem) > room:
        stem = stem[:room].rstrip("._") or _resume_word()
    return _cap_stem(f"{stem}{suffix}") + ".pdf"


def _target_posting(state: dict[str, Any]) -> dict[str, Any] | None:
    inputs: Any = state.get("inputs") if isinstance(state.get("inputs"), dict) else {}
    posting = inputs.get("posting")
    if isinstance(posting, dict):
        return posting
    analysis: Any = state.get("analysis") if isinstance(state.get("analysis"), dict) else {}
    jobs = analysis.get("jobs")
    if isinstance(jobs, dict):
        return jobs
    if isinstance(jobs, list):
        for item in jobs:
            if isinstance(item, dict):
                return item
    return None


def _target_company(state: dict[str, Any]) -> str:
    posting = _target_posting(state)
    if not posting:
        return ""
    company = posting.get("company")
    return company.strip() if isinstance(company, str) else ""
