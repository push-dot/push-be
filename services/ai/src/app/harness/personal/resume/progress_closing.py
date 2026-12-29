"""What closes a step: drafts, checks, strategy, project plans and feedback."""

from __future__ import annotations

import re
from collections.abc import Mapping
from typing import Any

from app.harness.personal.resume.progress import _line, _to, cut_words, marked_text

_LEDGER = re.compile(r"\s*[\[(]E\d+(?:\s*,\s*E\d+)*[\])]")
_LEDGER_START = re.compile(r"^E\d+:\s*")


def without_ids(text: str) -> str:
    """Drop a ledger id in its own brackets, or one that opens the text. Nothing else."""
    return _LEDGER.sub("", _LEDGER_START.sub("", text))


# A code the Bot wrote, plus the words that only name it. A visa or a product code stays.
_PLAIN_WORD = (
    r"[Tt]he posting|[Tt]he resume|[Yy]our resume|[Tt]he evidence|[Ee]vidence|"
    r"[Ss]ources|[Ss]ource|공고|이력서|근거"
)
_PLAIN_CODE = re.compile(
    r"(?<![A-Za-z0-9])"
    rf"(?:(?:{_PLAIN_WORD}) )?"
    r"(E\d{1,3}(?:(?:\s*,\s*and\s+|\s*,\s*|\s+and\s+|\s*및\s*|\s*·\s*|\s*와\s*|\s*과\s*)E\d{1,3})*)"
    r"(?![A-Za-z0-9])(?! visa)(?! 비자)"
    r"(으로|은|이(?![라에])|을|과)?"
)
_PLAIN_PARTICLE = {"으로": "로", "은": "는", "이": "가", "을": "를", "과": "와"}
# English, then Korean. Every Korean name ends in a vowel, so 와 stays.
_SOURCE_NAME = {
    "posting": ("the posting", "공고"),
    "resume": ("your resume", "이력서"),
    "company": ("the company research", "회사 자료"),
    "repo": ("your GitHub code", "GitHub 코드"),
    "repo_team": ("your team's GitHub code", "팀 GitHub 코드"),
}


def evidence_kinds(notes: Mapping[str, Any]) -> dict[str, str]:
    """id -> kind from the ledger. A missing or odd entry is skipped."""
    found = notes.get("evidence")
    if not isinstance(found, list):
        return {}
    kinds: dict[str, str] = {}
    for item in found:
        if not isinstance(item, dict):
            continue
        code, kind = item.get("id"), item.get("kind")
        if isinstance(code, str) and code and isinstance(kind, str) and kind:
            kinds[code] = kind
    return kinds


def _source_phrase(codes: list[str], kinds: Mapping[str, str] | None, korean: bool) -> str:
    names: list[str] = []
    table = kinds or {}
    for code in codes:
        pair = _SOURCE_NAME.get(table.get(code, ""))
        name = (pair[1] if korean else pair[0]) if pair else ("올려 주신 자료" if korean else "your material")
        if name not in names:
            names.append(name)
    if len(names) < 2:
        return names[0]
    link = "와 " if korean else " and "
    return ", ".join(names[:-1]) + link + names[-1]


def plain_ids(text: str, kinds: Mapping[str, str] | None = None) -> str:
    """A ledger code in a sentence the Bot wrote becomes the source it stands for."""
    text = without_ids(text)
    korean = any("\uac00" <= char <= "\ud7a3" for char in text)

    def replace(match: re.Match[str]) -> str:
        phrase = _source_phrase(re.findall(r"E\d{1,3}", match.group(1)), kinds, korean)
        particle = _PLAIN_PARTICLE.get(match.group(2) or "", "")
        if not korean:
            before = text[: match.start()].rstrip(" \t")
            if not before or before[-1] in ".!?\n":
                phrase = phrase[:1].upper() + phrase[1:]
        return phrase + particle

    return _PLAIN_CODE.sub(replace, text)


def done_summary(
    source: str, fit_from: float | None, fit_to: float | None, bullets: list[Any],
    kinds: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    lines = [plain_ids(str(item), kinds) for item in bullets][:3]
    if fit_from is not None and fit_to is not None and float(fit_to) > float(fit_from):
        start, end = f"{float(fit_from):.1f}", f"{float(fit_to):.1f}"
        return {
            "summary": f"다 됐어요! 적합도를 {start} → {_to(end)} 올렸어요.",
            "fitFrom": float(fit_from),
            "fitTo": float(fit_to),
            "bullets": lines,
        }
    what = "이력서를" if source == "external" else "프로필을"
    return {"summary": f"다 됐어요! {what} 고쳤어요.", "bullets": lines}


def _verify_item(finding: dict[str, Any]) -> str:
    rule = finding.get("rule")
    detail = re.sub(r"^\s*#{1,6}\s+", "", without_ids(str(finding.get("detail") or "")))
    if rule == "unknown_evidence":
        return "올려 주신 자료에서 근거를 찾지 못한 내용이 있어요."
    if rule == "fact_mismatch":
        return f"서류·근거와 맞지 않는 문장이 있어요: {detail}"
    if rule == "unsupported_number":
        return f"출처를 찾지 못한 숫자가 있어요: {detail}"
    return detail


def verify_items(findings: list[dict[str, Any]]) -> list[str]:
    """What the retry left, worded for the user, P0 first."""
    ordered = sorted(findings, key=lambda item: item.get("level") != "P0")
    return [text for text in map(_verify_item, ordered) if text]


def verify_text(findings: list[dict[str, object]], more: list[str] | None = None) -> str:
    """The "확인이 필요한 점" block for what the retry left; "" when nothing is left."""
    items = [*verify_items(findings), *(more or [])]
    return marked_text("확인할 게 있어요.", items) if items else ""


def quality_text(labels: list[str]) -> str:
    return marked_text("품질 검사를 마치고 추천한 곳까지 고쳤어요.", labels) + "\n"


def draft_link(document_id: str, label: str) -> str:
    return f"[{label}](/docs/push/{document_id})"


def craft_text(
    version: int, changes: list[str], document_id: str = "", kind: str = "이력서",
    kinds: Mapping[str, str] | None = None,
) -> str | None:
    if not changes:
        return None
    head = f"초안(v{version})을 다시 만들었어요."
    if version == 1:
        head = "첫 번째 초안(v1)을 만들었어요."
    text = marked_text(head, [plain_ids(item, kinds) for item in changes[:4]])
    if document_id:
        text += "\n" + draft_link(document_id, f"{kind} 초안 v{version}") + " · 미리보기"
    return text


_ACTION_TAG = {
    "expand": "강화",
    "modify": "수정",
    "add": "추가",
    "condense": "축소",
    "remove": "축소",
}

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
_KO_NAMES: tuple[str, ...] = tuple(sorted({row[1] for row in _SECTION_ROWS}, key=len, reverse=True))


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


def _mixed_korean(folded: str) -> bool:
    """A Korean display name plus other words, such as 경력 요약. An exact name is not mixed."""
    for name in _KO_NAMES:
        if folded == name or not (
            folded.startswith(name + " ") or folded.endswith(" " + name) or f" {name} " in f" {folded} "
        ):
            continue
        return True
    return False


def section_name(label: str, lang: str) -> str:
    """The name a person reads. A field id such as experience_acme becomes 경력 · Acme."""
    raw = str(label or "").strip()
    if not raw:
        return raw
    folded = _section_key(raw)
    for key, ko, en in _SECTION_KEYS:
        if folded == key:
            return en if lang == "en" else ko
    if lang != "en" and _mixed_korean(folded):
        return raw.replace("_", " ")
    for key, ko, en in _SECTION_KEYS:
        if not folded.startswith(key + " "):
            continue
        name = en if lang == "en" else ko
        rest = _section_tail(raw, key)
        if rest.islower():
            rest = rest[:1].upper() + rest[1:]
        return f"{name} · {rest}" if rest else name
    return raw.replace("_", " ")


def strategy_plan(output: Any, kinds: Mapping[str, str] | None = None, lang: str = "ko") -> dict[str, Any] | None:
    if not isinstance(output, dict):
        return None
    sections = output.get("sections")
    if not isinstance(sections, list):
        return None
    rows: list[dict[str, Any]] = []
    keywords: list[str] = []
    seen: set[str] = set()
    for item in sections:
        if len(rows) >= 6:
            break
        if not isinstance(item, dict):
            continue
        tag = _ACTION_TAG.get(str(item.get("action") or "").strip().lower())
        if tag is None:
            continue
        label = section_name(plain_ids(str(item.get("section") or "").strip(), kinds), lang)
        if not label:
            continue
        reason = item.get("reason")
        if not isinstance(reason, str) or not reason.strip():
            focus = item.get("suggested_focus")
            reason = focus if isinstance(focus, str) else ""
        note = cut_words(plain_ids(str(reason).strip(), kinds), 60, 120)
        rows.append({"tag": tag, "label": label, "note": note})
        words = item.get("suggested_keywords")
        if isinstance(words, str):
            words = [words]
        if not isinstance(words, list):
            continue
        for word in words:
            text = str(word).strip()
            key = text.casefold()
            if text and key not in seen and len(keywords) < 6:
                seen.add(key)
                keywords.append(text)
    if not rows:
        return None
    plan = {
        "type": "plan",
        "id": "strategy",
        "title": "수정 전략",
        "meta": f"섹션 {len(rows)}개",
        "rows": rows,
    }
    if keywords:
        plan["keywords"] = keywords
    return plan


_BLUEPRINT_CAP = 6
_CONDITIONAL = ("conditional", "조건부", "⚠")
_FAILED = ("fail", "failed", "탈락", "❌")


def titled_projects(projects: object) -> list[dict[str, Any]]:
    items = projects if isinstance(projects, list) else []
    return [p for p in items if isinstance(p, dict) and str(p.get("title") or p.get("name") or "").strip()]


def blueprints_text(output: dict[str, Any]) -> str | None:
    count = len(titled_projects(output.get("projects") if isinstance(output, dict) else None))
    return f"프로젝트 기획서 {count}개를 만들었어요." if count else None


def _verdict_of(project: dict[str, Any], verdicts: dict[str, Any]) -> str:
    key = str(project.get("id") or "")
    raw = str(verdicts.get(key) or "").strip().lower() if key else ""
    if any(word in raw for word in _FAILED):
        return "fail"
    return "conditional" if any(word in raw for word in _CONDITIONAL) else "pass"


def blueprints_plan(
    projects: object, checked: dict[str, Any], kinds: Mapping[str, str] | None = None,
) -> tuple[list[dict[str, Any]], dict[str, Any] | None]:
    """Plans that passed the check, plus the card listing them. `checked.projects` is [{id, verdict}]."""
    found = checked.get("projects") if isinstance(checked, dict) else None
    verdicts = {
        str(item.get("id") or ""): item.get("verdict")
        for item in (found if isinstance(found, list) else [])
        if isinstance(item, dict)
    }
    kept: list[dict[str, Any]] = []
    rows: list[dict[str, Any]] = []
    for project in titled_projects(projects):
        verdict = _verdict_of(project, verdicts)
        if verdict == "fail":
            continue
        kept.append(project)
        stack = project.get("stack")
        stack = ", ".join(str(item).strip() for item in stack if str(item).strip()) if isinstance(stack, list) else str(stack or "").strip()
        note = " · ".join(part for part in (str(project.get("category") or "").strip(), stack) if part)
        rows.append({
            "tag": "조건부" if verdict == "conditional" else "통과",
            "label": str(project.get("title") or project.get("name")).strip(),
            "note": cut_words(plain_ids(note, kinds), 60, 120),
        })
    if not rows:
        return kept, None
    rows = rows[:_BLUEPRINT_CAP]
    return kept, {
        "type": "plan",
        "id": "blueprints",
        "title": "프로젝트 기획서",
        "meta": f"{len(rows)}개",
        "rows": rows,
    }


def strategy_line(plan: dict[str, Any]) -> dict[str, Any]:
    rows = plan.get("rows") if isinstance(plan, dict) else None
    words = plan.get("keywords") if isinstance(plan, dict) else None
    count = len(rows) if isinstance(rows, list) else 0
    keywords = len(words) if isinstance(words, list) else 0
    result = f"섹션 {count}개"
    if keywords:
        result = f"{result} · 추가할 키워드 {keywords}개"
    return _line("strategy", "전략 세우기", target="공고 요건 ↔ 내 경력", resultLine=result)


_PAPER_KIND = {
    "resume": "이력서",
    "portfolio": "포트폴리오",
    "cover_letter": "자기소개서",
}


def paper_kind(target: str) -> str:
    return _PAPER_KIND.get(target, target)


def _strip_md(text: str) -> str:
    return text.replace("#", "").replace("*", "").replace("_", "").replace("`", "")


def _md_heading(line: str) -> str | None:
    if line.startswith("# "):
        return line[2:].strip()
    if line.startswith("## "):
        return line[3:].strip()
    return None


def _body_line(line: str) -> str:
    text = line.strip()
    if text.startswith("- "):
        text = "• " + text[2:]
    return _strip_md(text).strip()


def paper_event(
    target: str, version: int, markdown: str, fallback_heading: str = ""
) -> dict[str, Any] | None:
    if not isinstance(markdown, str) or not markdown.strip():
        return None
    heading = ""
    lines: list[str] = []
    for raw in markdown.splitlines():
        stripped = raw.strip()
        if not stripped:
            continue
        found = _md_heading(stripped)
        if found is not None and not heading:
            heading = _strip_md(found).strip()
            continue
        cleaned = _body_line(stripped)
        if cleaned:
            lines.append(cut_words(cleaned, 120, 200))
    kind = paper_kind(target)
    number = int(version)
    return {
        "type": "paper",
        "id": f"draft-{target}-v{number}",
        "label": f"{kind} 초안 v{number}",
        "heading": heading or fallback_heading or "",
        "lines": lines[:6],
    }


def quality_line(auto_fixes: object, recommendations: object) -> dict[str, Any]:
    fixes = auto_fixes if isinstance(auto_fixes, list) else []
    recs = recommendations if isinstance(recommendations, list) else []
    fixed, offered = len(fixes), len(recs)
    if fixed and offered:
        result = f"바로 고친 것 {fixed}개 · 추천 {offered}개"
    elif fixed:
        result = f"바로 고친 것 {fixed}개"
    elif offered:
        result = f"추천 {offered}개"
    else:
        result = "고칠 곳이 없어요"
    return _line(
        "quality_check",
        "품질 검사",
        target="오타 · 문법 · 말투 · ATS",
        resultLine=result,
    )


def quality_diff(auto_fixes: object) -> dict[str, Any] | None:
    hunks = []
    for fix in auto_fixes if isinstance(auto_fixes, list) else []:
        if not isinstance(fix, dict):
            continue
        line = fix.get("line") if isinstance(fix.get("line"), int) else None
        hunks.append({"line": line, "sign": "-", "text": str(fix.get("before") or "")})
        hunks.append({"line": line, "sign": "+", "text": str(fix.get("after") or "")})
    if not hunks:
        return None
    return {"type": "diff", "documentId": "", "revisionId": "", "hunks": hunks}


def apply_recommendations_line(labels: list[str]) -> dict[str, Any] | None:
    picked = [str(item) for item in labels if str(item).strip()]
    if not picked:
        return None
    return {
        "type": "tool",
        "name": "apply_recommendations",
        "state": "ok",
        "tier": "SAFE_WRITE",
        "summary": "추천한 곳 고치기",
        "target": f"{len(picked)}개",
        "resultLine": " · ".join(picked),
    }


def feedback_line(count: int) -> dict[str, Any]:
    return _line(
        "feedback",
        "피드백 정리",
        target="공고 요건 ↔ 내 이력서",
        resultLine=f"고칠 점 {count}개",
    )


def feedback_plan(
    analysis: dict[str, Any], kinds: Mapping[str, str] | None = None,
) -> dict[str, Any] | None:
    raw = analysis.get("feedback") if isinstance(analysis, dict) else None
    if not isinstance(raw, list):
        return None
    rows: list[Any] = []
    for item in raw:
        if len(rows) >= 5:
            break
        if not isinstance(item, dict):
            continue
        label = plain_ids(str(item.get("problem") or "").strip(), kinds)
        if not label:
            continue
        note = cut_words(plain_ids(str(item.get("fix") or "").strip(), kinds), 60, 120)
        rows.append({"tag": str(item.get("tag") or "").strip(), "label": label, "note": note})
    if not rows:
        return None
    return {
        "type": "plan",
        "id": "feedback",
        "title": "고칠 점",
        "meta": f"{len(rows)}개",
        "rows": rows,
    }
