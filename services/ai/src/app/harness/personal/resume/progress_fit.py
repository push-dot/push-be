"""Progress of the fit score: the card, the summary and the boost rounds."""

from __future__ import annotations

import re
from typing import Any

from app.domain.posting_fit import FIT_DIMENSIONS, fit_view
from app.harness.personal.resume.progress import _FIT, _dict, _josa, _line

_STRONG = 7.0
_WEAK = 6.0
_PROJECTED_FLOOR = 8.0
_FIT_TARGET = "5개 항목을 가중치로 계산"


def fit_line(score: float) -> dict[str, Any]:
    return _line("fit_score", _FIT[1], target=_FIT_TARGET, resultLine=f"{score:.1f}점")


def fit_failed_line() -> dict[str, Any]:
    return _line("fit_score", _FIT[1], "err", target=_FIT_TARGET)


def fit_band(score: float) -> str:
    if score >= 8.0:
        return "높고, 잘 맞아요."
    if score >= _WEAK:
        return "보통이고, 고칠 여지가 있어요."
    return "낮고, 고칠 곳이 많아요."


def fit_summary(parts: dict[str, Any]) -> str:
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


_SMALL = frozenset({
    "of", "with", "in", "and", "the", "a", "an", "experience", "using", "plus", "or", "more",
    "at", "least", "work", "working", "이상", "경험", "경력", "실무", "및", "의",
})
_WORD_YEARS = {
    "one": 1, "two": 2, "three": 3, "four": 4, "five": 5,
    "six": 6, "seven": 7, "eight": 8, "nine": 9, "ten": 10,
}
_NUMBERS = "one|two|three|four|five|six|seven|eight|nine|ten"
_YEARS = re.compile(
    rf"(?<!\d)(?:(?<![a-z])({_NUMBERS})(?![a-z])|(\d{{1,2}}))\s*\+?\s*(?:years?|yrs?|년)"
)
_TOKENS = re.compile(r"[a-z0-9+#.]+|[가-힣]+")
_OR = re.compile(r"\bor\b|또는")
_LATIN = frozenset("abcdefghijklmnopqrstuvwxyz0123456789+#.")


def _years(text: str) -> list[int]:
    found = []
    for match in _YEARS.finditer(text):
        word, digits = match.group(1), match.group(2)
        found.append(_WORD_YEARS[word] if word else int(digits or 0))
    return found


def _whole(phrase: str, resume: str) -> bool:
    start = 0
    while True:
        at = resume.find(phrase, start)
        if at < 0:
            return False
        end = at + len(phrase)
        before = resume[at - 1] if at else ""
        after = resume[end] if end < len(resume) else ""
        left = before in _LATIN and phrase[0] in _LATIN
        right = after in _LATIN and phrase[-1] in _LATIN
        if not left and not right:
            return True
        start = at + 1


def _word_in(word: str, resume: str) -> bool:
    if "가" <= word[:1] <= "힣":
        return word in resume
    return re.search(rf"(?<![a-z0-9+#.]){re.escape(word)}(?![a-z0-9+#.])", resume) is not None


def _in_text(phrase: str, resume: str) -> bool:
    """The phrase itself, or the same years plus every content word, as its own word."""
    phrase, resume = phrase.casefold(), resume.casefold()
    if phrase and _whole(phrase, resume):
        return True
    if _OR.search(phrase):
        return False
    asked = _years(phrase)
    named = _years(resume)
    if not asked or not named or max(asked) > max(named):
        return False
    words = [word for word in _TOKENS.findall(_YEARS.sub(" ", phrase)) if word not in _SMALL]
    return bool(words) and all(_word_in(word, resume) for word in words)


def _keywords(terms: list[Any], resume_text: str) -> list[dict[str, Any]]:
    folded = resume_text.casefold()
    seen: list[str] = []
    for term in terms:
        text = str(term).strip()
        if text and text not in seen:
            seen.append(text)
    return [{"label": text, "ok": _in_text(text, folded)} for text in seen[:5]]


def added_keywords(terms: list[Any], before: str, after: str) -> list[str]:
    """The posting keywords the new text carries and the old one did not."""
    had = {k["label"] for k in _keywords(terms, before) if k["ok"]}
    return [k["label"] for k in _keywords(terms, after) if k["ok"] and k["label"] not in had]


def _projected(parts: dict[str, Any], plan: str, score: float, bullets: list[Any]) -> dict[str, Any] | None:
    raised = {key: max(float(value), _PROJECTED_FLOOR) for key, value in parts.items()}
    target = fit_view(raised, plan)["fitScore"] if raised else score
    if target <= score:
        return None
    return {
        "score": target,
        "label": f"{int(target)}점대",
        "bullets": [str(item) for item in bullets][:3],
    }


def fit_card(view: dict[str, Any], terms: list[Any], resume_text: str, bullets: list[Any]) -> dict[str, Any]:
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


def _raised_part(before: object, after: object) -> tuple[str, str] | None:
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
    parts_before: object = None,
    parts_after: object = None,
    *,
    added: list[str] | None = None,
    company: str = "",
) -> dict[str, Any]:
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


def boost_fit(first: float, after: float, rounds: list[dict[str, Any]] | None = None) -> dict[str, Any]:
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


def boost_rounds(saved: object, job: str, line: dict[str, Any]) -> dict[str, Any]:
    """The rounds of this job's boost lines so far, kept in state as {job, items}. A gate answer
    starts a new job, and the next fit card lists only that job's rounds."""
    kept = saved if isinstance(saved, dict) else {}
    items = list(kept.get("items") or []) if kept.get("job") == job else []
    if line.get("target") and line.get("resultLine"):
        items.append({"label": line["target"], "line": line["resultLine"]})
    return {"job": job, "items": items}
