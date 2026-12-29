from __future__ import annotations

from collections.abc import Collection
from typing import Any

_RESUME = ("resume", "이력서 읽기")
_GITHUB = ("github", "GitHub 살펴보기")
_COMPANY = ("company", "회사 조사")
_POSTING = ("posting", "공고 분석")
_FIT = ("fit", "적합도 계산")
_EXTRA_CAP = 10
_DIGIT_FINAL = {"0": 21, "1": 8, "3": 16, "6": 1, "7": 8, "8": 8}
_RIEUL = 8


def todo_event(list_id: str, steps: list[tuple[str, str]], cursor: int, added: Collection[str] = frozenset()) -> dict[str, Any]:
    items = []
    for index, (key, text) in enumerate(steps):
        if index < cursor:
            state = "done"
        elif index == cursor:
            state = "now"
        else:
            state = "todo"
        item: dict[str, Any] = {"id": key, "text": text, "state": state}
        if key in added:
            item["added"] = True
        items.append(item)
    return {"type": "todo", "id": list_id, "items": items}


def _github_page(url: str) -> bool:
    return "github.com" in url.lower()


def analyze_steps(
    inputs: dict[str, Any], analysis: dict[str, Any] | None = None, *, company: bool = False
) -> tuple[list[Any], set[Any]]:
    """`company` adds the 회사 조사 step before the posting; off until the graph reports it."""
    pages: Any = inputs.get("pages") if isinstance(inputs.get("pages"), dict) else {}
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
    posting = posting_in or any(
        isinstance(job.get(key), list) and job[key]
        for key in ("required", "requirements", "preferred")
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


def _line(name: str, summary: str, state: str = "ok", **fields: Any) -> dict[str, Any]:
    event = {"type": "tool", "name": name, "state": state, "summary": summary, "tier": "READ"}
    event.update({key: value for key, value in fields.items() if value})
    return event


def _dict(value: object) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _count(value: object) -> int | None:
    return len(value) if isinstance(value, list) else None


def _all_names(items: object) -> list[str]:
    names = []
    for item in items if isinstance(items, list) else []:
        name = item.get("name") if isinstance(item, dict) else item
        if isinstance(name, str) and name.strip():
            names.append(name.strip())
    return names


def _names(items: object, cap: int = _EXTRA_CAP) -> list[str]:
    return _all_names(items)[:cap]


def _capped_names(items: object, cap: int) -> list[str]:
    """The names, plus a visible marker when the cap leaves some out."""
    names = _all_names(items)
    kept = names[:cap]
    if len(names) > cap:
        kept.append(f"외 {len(names) - cap}개 생략")
    return kept


def _posting(analysis: dict[str, Any]) -> dict[str, Any]:
    jobs = analysis.get("jobs")
    if isinstance(jobs, list):
        jobs = next((item for item in jobs if isinstance(item, dict)), {})
    return _dict(jobs)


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


def marked_text(head: str, items: list[str]) -> str:
    """A bot line with the "• " list the boards draw under it."""
    return "\n".join([head, *(f"• {item}" for item in items)])


def think_event(phase: str, seconds: float) -> dict[str, Any]:
    return {"type": "think", "seconds": max(1, round(seconds)), "phase": phase}


def cut_words(text: str, korean: int, latin: int) -> str:
    """Stop on a word, then an ellipsis. Hangul uses the korean limit, Latin the latin one."""
    limit = korean if any("\uac00" <= char <= "\ud7a3" for char in text) else latin
    if len(text) <= limit:
        return text
    at = text[:limit].rfind(" ")
    if at <= 0:
        return text[:limit] + "…"
    return text[:at].rstrip(" ,.;:-") + "…"
