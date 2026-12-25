from __future__ import annotations

import re

from app.domain.app_screens import SCREENS
from app.domain.posting_fit import FIT_DIMENSIONS, fit_view
from app.harness.personal.resume.subject import github_links

_RESUME = ("resume", "이력서 읽기")
_GITHUB = ("github", "GitHub 살펴보기")
_COMPANY = ("company", "회사 조사")
_POSTING = ("posting", "공고 분석")
_FIT = ("fit", "적합도 계산")
_EXTRA_CAP = 10
_REQUIREMENT_CAP = 15
_STRONG = 7.0
_WEAK = 6.0
_PROJECTED_FLOOR = 8.0
_DIGIT_FINAL = {"0": 21, "1": 8, "3": 16, "6": 1, "7": 8, "8": 8}
_RIEUL = 8


def todo_event(list_id: str, steps: list[tuple[str, str]], cursor: int, added=frozenset()) -> dict:
    items = []
    for index, (key, text) in enumerate(steps):
        if index < cursor:
            state = "done"
        elif index == cursor:
            state = "now"
        else:
            state = "todo"
        item = {"id": key, "text": text, "state": state}
        if key in added:
            item["added"] = True
        items.append(item)
    return {"type": "todo", "id": list_id, "items": items}


def _github_page(url: str) -> bool:
    return "github.com" in url.lower()


def analyze_steps(
    inputs: dict, analysis: dict | None = None, *, company: bool = False
) -> tuple[list, set]:
    """`company` adds the 회사 조사 step before the posting; off until the graph reports it."""
    pages = inputs.get("pages") if isinstance(inputs.get("pages"), dict) else {}
    github_in = bool(inputs.get("github")) or any(_github_page(str(url)) for url in pages)
    posting_in = any(inputs.get(key) for key in ("posting", "postingId", "requirements")) or any(
        not _github_page(str(url)) for url in pages
    )
    found = analysis if isinstance(analysis, dict) else {}
    # The model returns empty shells ({"read_error": ...}, {"username": None}); those add no step.
    repo = _dict(found.get("github"))
    scanned = repo.get("repos_scanned")
    github = github_in or bool(
        repo.get("username") or repo.get("url") or repo.get("matched_repos")
        or (isinstance(scanned, int) and scanned > 0)
    )
    job = _posting(found)
    posting = (
        posting_in
        or any(job.get(key) for key in ("company", "title", "position", "role"))
        or any(
            isinstance(job.get(key), list) and job[key]
            for key in ("required", "requirements", "preferred", "keywords")
        )
    )
    steps = [_RESUME]
    if github:
        steps.append(_GITHUB)
    researched = company and posting
    if researched:
        steps.append(_COMPANY)
    if posting:
        steps.extend((_POSTING, _FIT))
    added = set()
    if github and not github_in:
        added.add(_GITHUB[0])
    if posting and not posting_in:
        added.update((_POSTING[0], _FIT[0]))
        if researched:
            added.add(_COMPANY[0])
    return steps, added


def _line(name: str, summary: str, state: str = "ok", **fields) -> dict:
    event = {"type": "tool", "name": name, "state": state, "summary": summary, "tier": "READ"}
    event.update({key: value for key, value in fields.items() if value})
    return event


def company_line(sources: list) -> dict:
    urls = list(dict.fromkeys(str(item).strip() for item in sources if str(item).strip()))
    result = f"출처 {len(urls)}개" if urls else "출처를 찾지 못했어요"
    return _line("research_company", _COMPANY[1], resultLine=result, extra=urls[:_EXTRA_CAP])


def _dict(value) -> dict:
    return value if isinstance(value, dict) else {}


def _count(value) -> int | None:
    return len(value) if isinstance(value, list) else None


def _all_names(items) -> list[str]:
    names = []
    for item in items if isinstance(items, list) else []:
        name = item.get("name") if isinstance(item, dict) else item
        if isinstance(name, str) and name.strip():
            names.append(name.strip())
    return names


def _names(items, cap: int = _EXTRA_CAP) -> list[str]:
    return _all_names(items)[:cap]


def _capped_names(items, cap: int) -> list[str]:
    """The names, plus a visible marker when the cap leaves some out."""
    names = _all_names(items)
    kept = names[:cap]
    if len(names) > cap:
        kept.append(f"외 {len(names) - cap}개 생략")
    return kept


def _file_name(inputs: dict) -> str:
    name = inputs.get("fileName") or inputs.get("file_name")
    if isinstance(name, str) and name.strip():
        return name.strip()
    for item in inputs.get("attachments") or []:
        if isinstance(item, dict):
            label = item.get("fileName") or item.get("file_name") or item.get("name")
            if isinstance(label, str) and label.strip():
                return label.strip()
    return ""


def resume_line(inputs: dict, analysis: dict) -> dict:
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


def github_line(analysis: dict) -> dict:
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


def _posting(analysis: dict) -> dict:
    jobs = analysis.get("jobs")
    if isinstance(jobs, list):
        jobs = next((item for item in jobs if isinstance(item, dict)), {})
    return _dict(jobs)


_REASON_END = re.compile(r"(이에요|예요|입니다|이다|이라서|라서)\.?$")


def read_failed_text(reason) -> str:
    """`reason` is a noun phrase ("로그인이 필요한 영역"); a sentence ending is stripped so it joins cleanly."""
    text = _REASON_END.sub("", reason.strip()).strip(" .") if isinstance(reason, str) else ""
    if not text:
        return "“자격 요건”을 읽지 못했어요."
    return f"“자격 요건”은 {_josa(text, '이라', '라')} 읽지 못했어요."


def posting_line(analysis: dict, *, failed: bool = False) -> dict:
    job = _posting(analysis)
    required = (
        job.get("required") if isinstance(job.get("required"), list) else job.get("requirements")
    )
    preferred = job.get("preferred")
    title = job.get("title") or job.get("position") or job.get("role")
    target = " · ".join(str(part).strip() for part in (job.get("company"), title) if part)
    if failed:
        return _line(
            "analyze_posting",
            "공고 읽기",
            "err",
            target=target or "회사 채용 페이지",
            resultLine=read_failed_text(job.get("read_error")),
        )
    counts = (_count(required), _count(preferred))
    result = f"필수 {counts[0]}개 · 우대 {counts[1] or 0}개" if counts[0] else ""
    return _line(
        "analyze_posting",
        "공고 읽기",
        target=target,
        resultLine=result,
        extra=_capped_names(required, _REQUIREMENT_CAP)
        + _capped_names(preferred, _REQUIREMENT_CAP),
    )


_FIT_TARGET = "5개 항목을 가중치로 계산"


def fit_line(score: float) -> dict:
    return _line("fit_score", _FIT[1], target=_FIT_TARGET, resultLine=f"{score:.1f}점")


def fit_failed_line() -> dict:
    return _line("fit_score", _FIT[1], "err", target=_FIT_TARGET)


def _final(word: str) -> int | None:
    last = word.rstrip()[-1:]
    if "가" <= last <= "힣":
        return (ord(last) - ord("가")) % 28
    if last.isdigit():
        return _DIGIT_FINAL.get(last, 0)
    return None


def _josa(word: str, after_final: str, after_vowel: str) -> str:
    final = _final(word)
    return word + (after_final if final else after_vowel)


def _to(word: str) -> str:
    final = _final(word)
    return word + ("으로" if final and final != _RIEUL else "로")


def fit_band(score: float) -> str:
    if score >= 8.0:
        return "높고, 잘 맞아요."
    if score >= _WEAK:
        return "보통이고, 고칠 여지가 있어요."
    return "낮고, 고칠 곳이 많아요."


def fit_summary(parts: dict) -> str:
    scored = [(float(parts[key]), label) for key, label, _weight in FIT_DIMENSIONS if key in parts]
    if not scored:
        return ""
    sentences = []
    best, best_label = max(scored, key=lambda item: item[0])
    if best >= _STRONG:
        sentences.append(_josa(best_label, "은", "는") + " 잘 맞아요.")
    weak = [label for value, label in sorted(scored, key=lambda item: item[0]) if value < _WEAK][:2]
    if len(weak) == 2:
        sentences.append(_josa(weak[0], "과", "와") + " " + _josa(weak[1], "이", "가") + " 약해요.")
    elif weak:
        sentences.append(_josa(weak[0], "이", "가") + " 약해요.")
    return " ".join(sentences)


def _keywords(terms: list, resume_text: str) -> list[dict]:
    folded = resume_text.casefold()
    seen: list[str] = []
    for term in terms:
        text = str(term).strip()
        if text and text not in seen:
            seen.append(text)
    return [{"label": text, "ok": text.casefold() in folded} for text in seen[:5]]


def added_keywords(terms: list, before: str, after: str) -> list[str]:
    """The posting keywords the new text carries and the old one did not."""
    had = {k["label"] for k in _keywords(terms, before) if k["ok"]}
    return [k["label"] for k in _keywords(terms, after) if k["ok"] and k["label"] not in had]


def _projected(parts: dict, plan: str, score: float, bullets: list) -> dict | None:
    raised = {key: max(float(value), _PROJECTED_FLOOR) for key, value in parts.items()}
    target = fit_view(raised, plan)["fitScore"] if raised else score
    if target <= score:
        return None
    return {
        "score": target,
        "label": f"{int(target)}점대",
        "bullets": [str(item) for item in bullets][:3],
    }


def fit_card(view: dict, terms: list, resume_text: str, bullets: list) -> dict:
    score = float(view["fitScore"])
    parts = _dict(view.get("parts"))
    card = {
        "type": "fit",
        "score": score,
        "parts": parts,
        "topGap": view.get("topGap") or "",
        "plan": view.get("plan") or "FREE",
        "band": fit_band(score),
    }
    summary = fit_summary(parts)
    if summary:
        card["summary"] = summary
    card["keywords"] = _keywords(terms, resume_text)
    if card["plan"] == "ULTRA":
        projected = _projected(parts, card["plan"], score, bullets)
        if projected is not None:
            card["projected"] = projected
    return card


def done_summary(source: str, fit_from, fit_to, bullets: list) -> dict:
    lines = [str(item) for item in bullets][:3]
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


def _raised_part(before, after) -> tuple[str, str] | None:
    """The fit dimension this round raised most, as (key, label)."""
    before, after = _dict(before), _dict(after)
    rises = [
        (float(after[key]) - float(before[key]), key, label)
        for key, label, _weight in FIT_DIMENSIONS
        if key in before and key in after and float(after[key]) > float(before[key])
    ]
    if not rises:
        return None
    _gain, key, label = max(rises, key=lambda item: item[0])
    return key, label


_CAREER_KEYS = ("experienceLink", "careerLevel")
_BOOST_CHANGED = {
    "techStack": "공고 기술 스택을 앞으로 옮겼어요",
    "experienceLink": "성과를 숫자로 보여 줬어요",
    "careerLevel": "성과를 숫자로 보여 줬어요",
    "keyword": "키워드를 경력 문장에 넣었어요",
    "domain": "공고 도메인에 맞춰 고쳤어요",
}


def boost_line(
    cycle: int,
    before: float,
    after: float,
    parts_before=None,
    parts_after=None,
    *,
    added: list[str] | None = None,
    company: str = "",
) -> dict:
    """One step per round, named boostN. The app reads target and resultLine for its grey line:
    the round's target and "a → b · what changed" (ChatPh3Boost)."""
    result = f"{before:.1f} → {after:.1f}"
    raised = _raised_part(parts_before, parts_after)
    target = None
    if raised is not None:
        key, label = raised
        target = f"경력 · {company}" if key in _CAREER_KEYS and company else label
        if key == "keyword" and added:
            changed = _josa(", ".join(added[:2]), "을", "를") + " 경력 문장에 넣었어요"
        else:
            changed = _BOOST_CHANGED[key]
        result = f"{result} · {changed}"
    return _line(f"boost{cycle}", f"점수 올리기 {cycle}회", target=target, resultLine=result)


def marked_text(head: str, items: list[str]) -> str:
    """A bot line with the "• " list the boards draw under it."""
    return "\n".join([head, *(f"• {item}" for item in items)])


def _verify_item(finding: dict) -> str:
    rule, detail = finding.get("rule"), str(finding.get("detail") or "")
    if rule == "unknown_evidence":
        return f"근거 목록에 없는 {_josa(detail, '을', '를')} 인용했어요."
    if rule == "fact_mismatch":
        return f"서류·근거와 맞지 않는 문장이 있어요: {detail}"
    if rule == "unsupported_number":
        return f"출처를 찾지 못한 숫자가 있어요: {detail}"
    return detail


def verify_items(findings: list[dict]) -> list[str]:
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
    version: int, changes: list[str], document_id: str = "", kind: str = "이력서"
) -> str | None:
    if not changes:
        return None
    head = f"초안(v{version})을 다시 만들었어요."
    if version == 1:
        head = "첫 번째 초안(v1)을 만들었어요."
    text = marked_text(head, changes[:4])
    if document_id:
        text += "\n" + draft_link(document_id, f"{kind} 초안 v{version}") + " · 미리보기"
    return text


def think_event(phase: str, seconds: float) -> dict:
    return {"type": "think", "seconds": max(1, round(seconds)), "phase": phase}


_ACTION_TAG = {
    "expand": "강화",
    "modify": "수정",
    "add": "추가",
    "condense": "축소",
    "remove": "축소",
}


def strategy_plan(output: dict) -> dict | None:
    if not isinstance(output, dict):
        return None
    sections = output.get("sections")
    if not isinstance(sections, list):
        return None
    rows: list[dict] = []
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
        label = str(item.get("section") or "").strip()
        if not label:
            continue
        reason = item.get("reason")
        if not isinstance(reason, str) or not reason.strip():
            focus = item.get("suggested_focus")
            reason = focus if isinstance(focus, str) else ""
        rows.append({"tag": tag, "label": label, "note": str(reason).strip()[:60]})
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


def titled_projects(projects) -> list[dict]:
    items = projects if isinstance(projects, list) else []
    return [p for p in items if isinstance(p, dict) and str(p.get("title") or p.get("name") or "").strip()]


def blueprints_text(output: dict) -> str | None:
    count = len(titled_projects(output.get("projects") if isinstance(output, dict) else None))
    return f"프로젝트 기획서 {count}개를 만들었어요." if count else None


def _verdict_of(project: dict, verdicts: dict) -> str:
    key = str(project.get("id") or "")
    raw = str(verdicts.get(key) or "").strip().lower() if key else ""
    if any(word in raw for word in _FAILED):
        return "fail"
    return "conditional" if any(word in raw for word in _CONDITIONAL) else "pass"


def blueprints_plan(projects, checked: dict) -> tuple[list[dict], dict | None]:
    """Plans that passed the check, plus the card listing them. `checked.projects` is [{id, verdict}]."""
    found = checked.get("projects") if isinstance(checked, dict) else None
    verdicts = {
        str(item.get("id") or ""): item.get("verdict")
        for item in (found if isinstance(found, list) else [])
        if isinstance(item, dict)
    }
    kept: list[dict] = []
    rows: list[dict] = []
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
            "note": note[:60],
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


def strategy_line(plan: dict) -> dict:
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
) -> dict | None:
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
            lines.append(cleaned[:120])
    kind = paper_kind(target)
    number = int(version)
    return {
        "type": "paper",
        "id": f"draft-{target}-v{number}",
        "label": f"{kind} 초안 v{number}",
        "heading": heading or fallback_heading or "",
        "lines": lines[:6],
    }


_TONE_OPTIONS = (
    {"id": "preserve", "label": "원래 말투로"},
    {"id": "professional", "label": "전문적으로"},
    {"id": "confident", "label": "자신 있게"},
    {"id": "concise", "label": "짧게"},
    {"id": "technical", "label": "기술 중심으로"},
    {"id": "collaborative", "label": "협업 중심으로"},
)


def _github_found_label(analysis: dict) -> str:
    found = analysis.get("github") if isinstance(analysis.get("github"), dict) else {}
    url = str(found.get("url") or "").strip()
    if url:
        return url
    username = str(found.get("username") or "").strip()
    if not username:
        return ""
    if "github.com" in username.lower():
        return username
    return f"github.com/{username}"


def _material_rows(inputs: dict, analysis: dict) -> list[dict]:
    rows: list[dict] = []
    file_name = _file_name(inputs)
    if file_name:
        sub = SCREENS["documents"].ko if inputs.get("documentId") else "올린 파일"
        rows.append({"id": "m_file", "label": file_name, "sub": sub, "action": "change"})
    posting = inputs.get("posting") if isinstance(inputs.get("posting"), dict) else {}
    company = str(posting.get("company") or "").strip()
    title = str(posting.get("title") or "").strip()
    if company or title:
        row = {
            "id": "m_posting",
            "label": title or company,
            "sub": "홈 › 북마크 공고" if inputs.get("postingId") else "붙여넣은 링크",  # noqa: RUF001  the sign the screen shows
            "action": "change",
        }
        if company:
            row["badge"] = company[:1]
        rows.append(row)
    links = github_links(inputs.get("github"))
    provided = ", ".join(links)
    page = ""
    pages = inputs.get("pages") if isinstance(inputs.get("pages"), dict) else {}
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


def without_materials(inputs: dict, skipped: list[str]) -> dict:
    kept = dict(inputs)
    for material in skipped:
        for key in _MATERIAL_KEYS.get(material, ()):
            kept.pop(key, None)
    if "m_github" in skipped and "pages" in kept:
        kept["pages"] = {
            url: page for url, page in (kept.get("pages") or {}).items() if not _github_page(str(url))
        }
    return kept


def intake_panel(inputs: dict | None, analysis: dict | None = None) -> list[dict]:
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


def quality_line(auto_fixes, recommendations) -> dict:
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


def quality_diff(auto_fixes) -> dict | None:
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


def apply_recommendations_line(labels: list[str]) -> dict | None:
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


def feedback_line(count: int) -> dict:
    return _line(
        "feedback",
        "피드백 정리",
        target="공고 요건 ↔ 내 이력서",
        resultLine=f"고칠 점 {count}개",
    )


def feedback_plan(analysis: dict) -> dict | None:
    raw = analysis.get("feedback") if isinstance(analysis, dict) else None
    if not isinstance(raw, list):
        return None
    rows = []
    for item in raw:
        if len(rows) >= 5:
            break
        if not isinstance(item, dict):
            continue
        label = str(item.get("problem") or "").strip()
        if not label:
            continue
        note = str(item.get("fix") or "").strip()[:60]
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


def boost_fit(first: float, after: float, rounds: list[dict] | None = None) -> dict:
    """rounds: what each boost round of this job changed, {label, line} from its boost line."""
    gain = round(after - first, 1)
    signed = f"+{gain:.1f}" if gain >= 0 else f"{gain:.1f}"
    card = {
        "type": "fit",
        "score": after,
        "from": first,
        "delta": signed,
        "note": f"적합도 {first:.1f} → {after:.1f} ({signed})",
        "band": fit_band(after),
    }
    if rounds:
        card["rounds"] = rounds
    return card


def boost_rounds(saved, job: str, line: dict) -> dict:
    """The rounds of this job's boost lines so far, kept in state as {job, items}. A gate answer
    starts a new job, and the next fit card lists only that job's rounds."""
    kept = saved if isinstance(saved, dict) else {}
    items = list(kept.get("items") or []) if kept.get("job") == job else []
    if line.get("target") and line.get("resultLine"):
        items.append({"label": line["target"], "line": line["resultLine"]})
    return {"job": job, "items": items}
