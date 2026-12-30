"""Checks an output must pass before it is shown: nothing in it is made up. Code checks numbers and
evidence ids; a light fact-check subagent flags sentences and never rewrites. One retry, then
what is left is listed. What to stress is the user's call and never checked here."""
from __future__ import annotations

import logging
import re
from collections.abc import Awaitable, Callable
from typing import Any

from app.harness.evidence_loop.ledger import Notes, quoted_in, squash, verified
from app.harness.evidence_loop.subagent import Emit, line, single_call

# A number and its unit, if any. A Hangul unit must touch the number ("14 배포" is not 14배);
# % and ms may keep one space.
_NUMBER = re.compile(r"(?<![\d.])(\d+(?:\.\d+)?)([배초명건만억]| ?%| ?ms)?")
_GROUPED = re.compile(r"(?<=\d),(?=\d{3}(?!\d))")
# Dates are not metrics: 2024.03, 2024-03-15, 3/15.
_DATE = re.compile(r"(?<!\d)(?:(?:19|20)\d{2}[.\-/]\d{1,2}(?:[.\-/]\d{1,2})?|\d{1,2}/\d{1,2})(?![\d])")
_YEAR = re.compile(r"(?:19|20)\d{2}")

_FACT_SYSTEM = """너는 완성된 {noun}{obj} 검사하는 하위 에이전트다. 고치지 않고, 문제만 찾는다.
{noun}의 각 문장을 brief.sources(사용자 서류 원문과 확인된 근거)와 대조해서, 근거에 없는 사실(경력·역할·기간·기술·성과)을
주장하는 문장만 골라 JSON 하나로 답한다: {{"mismatches": [{{"sentence": {noun} 원문 그대로, "claim": 근거가 없는 그 문장의 말 그대로, "problem": 무엇이 근거와 다른지 한 줄}}]}}.
같은 사실을 다른 말이나 다른 언어로 적은 것은 근거가 있다. 적힌 사실에서 바로 따라 나오는 것도 근거가 있다. 회사에서 Java와 Spring을 쓴 것은 백엔드 일이다. 적힌 날짜에서 센 기간의 길이도 근거가 있다. 제목, 이름, 지원 직무와 회사, 대괄호로 비워 둔 자리는 주장이 아니다. 애매하면 그 문장은 빼라.
문제가 없으면 빈 배열."""

_CONFIRM_SYSTEM = """너는 문장이 근거에 있는지 다시 확인하는 하위 에이전트다. 고치지 않는다.
brief.sentences의 각 문장을 brief.sources와 대조해서, 근거가 있는 문장만 JSON 하나로 답한다: {"supported": [{"sentence": 문장 그대로, "quote": 근거 원문의 말 그대로}]}.
같은 사실을 다른 말이나 다른 언어로 적은 것은 근거가 있다. 적힌 사실에서 바로 따라 나오는 것도 근거가 있다. 회사에서 Java와 Spring을 쓴 것은 백엔드 일이다. 적힌 날짜에서 센 기간의 길이도 근거가 있다. 제목, 이름, 지원 직무와 회사, 대괄호로 비워 둔 자리는 주장이 아니다. 애매하면 그 문장은 빼라.
근거가 없으면 빈 배열."""

_HEADING = re.compile(r"^#{1,6} ")
_PLACE = re.compile(r"\[[^\]]*\]")
_LETTER = re.compile(r"[A-Za-z\uac00-\ud7a3]")


def _obj(noun: str) -> str:
    """을 after a final consonant, 를 after a vowel (or non-Hangul)."""
    last = noun[-1:] or "가"
    return "을" if "가" <= last <= "힣" and (ord(last) - 0xAC00) % 28 else "를"


def finding(level: str, rule: str, detail: str) -> dict[str, str]:
    return {"level": level, "rule": rule, "detail": detail}


def label_only(sentence: str) -> bool:
    """A heading, or a label whose only leftovers are empty places in square brackets."""
    text = str(sentence or "").strip()
    if _HEADING.match(text):
        return True
    bare = _PLACE.sub("", text)
    cut = max(bare.rfind(":"), bare.rfind("-"))
    if cut < 0:
        return False
    return _LETTER.search(bare[cut + 1:]) is None


def _numbers(text: str) -> list[tuple[str, str]]:
    """(number, unit) pairs, unit "" for a bare number. Group commas dropped, dates blanked."""
    text = _DATE.sub(" ", _GROUPED.sub("", " ".join(str(text or "").split())))
    return [(num, unit.strip()) for num, unit in _NUMBER.findall(text)]


def unsupported_numbers(text: str, *sources: str) -> list[str]:
    """Metric numbers (12%, 3배, 40명 …) in `text` that no source backs. A source number backs a
    metric when its value is the same (1,200 = 1200, 40.0 = 40) and its unit is the same or it has
    none (so "3~5명" backs 3명). A year-like number passes only as 2024초 ("early 2024").
    Not handled: a unit glued to the next word ("Python 3초보") still reads as 3초 when no
    source holds a 3."""
    known: dict[float, set[str]] = {}
    for source in sources:
        for num, unit in _numbers(source):
            known.setdefault(float(num), set()).add(unit)
    metrics = dict.fromkeys((num, unit) for num, unit in _numbers(text) if unit)
    return [f"{num}{unit}" for num, unit in metrics
            if not known.get(float(num), set()) & {"", unit}
            and not (unit == "초" and _YEAR.fullmatch(num))]


def unknown_ids(used: list[str], notes: Notes) -> list[str]:
    ledger = verified(notes)
    return [item for item in dict.fromkeys(str(item) for item in used) if item not in ledger]


async def fact_check(model: Any, draft: str, sources: str, emit: Emit, *, noun: str = "서류") -> list[dict[str, Any]]:
    """Sentences of the draft that claim more than the sources say: [{sentence, problem}]. Raises
    when the check could not run or its answer is unreadable."""
    if not draft.strip():
        return []
    summary = f"{noun}{_obj(noun)} 근거와 대조해요"
    emit(line("fact_check", "run", summary, ""))
    try:
        out = await single_call(model, _FACT_SYSTEM.format(noun=noun, obj=_obj(noun)),
                                {"draft": draft, "sources": sources}, dated=True)
        if not isinstance(out.get("mismatches"), list):
            raise ValueError("fact check answer unreadable")
    except BaseException:
        # A check that could not run is not "nothing found": the caller lists it as not checked.
        emit(line("fact_check", "err", summary, "", "대조하지 못했어요"))
        raise
    flat = squash(draft)
    source_flat = squash(sources).casefold()
    found: list[dict[str, Any]] = []
    for item in out.get("mismatches") or []:
        if not isinstance(item, dict):
            continue
        sentence = str(item.get("sentence") or "")
        # A mismatch the checker made up is dropped. One without a claim is judged as before.
        if not sentence or squash(sentence) not in flat:
            continue
        claim = str(item.get("claim") or "").strip()
        if claim and (squash(claim) not in squash(sentence) or squash(claim).casefold() in source_flat):
            continue
        found.append({"sentence": sentence, "problem": str(item.get("problem") or "")})
    emit(line("fact_check", "ok", summary, "", f"맞지 않는 문장 {len(found)}개"))
    return found


async def confirm_mismatches(model: Any, found: list[str], sources: str) -> list[str]:
    """Sentences a second look can quote from the sources. A failed or unreadable look changes nothing."""
    if not found:
        return list(found)
    try:
        out = await single_call(model, _CONFIRM_SYSTEM, {"sentences": list(found), "sources": sources}, dated=True)
        supported = out.get("supported") if isinstance(out, dict) else None
        if not isinstance(supported, list):
            raise ValueError("confirm answer unreadable")
    except Exception:
        logging.getLogger(__name__).warning("confirm mismatches failed", exc_info=True)
        return list(found)
    clear: set[str] = set()
    for item in supported:
        if not isinstance(item, dict):
            continue
        sentence = item.get("sentence")
        quote = item.get("quote")
        if isinstance(sentence, str) and isinstance(quote, str) and sentence in found and quoted_in(quote, sources):
            clear.add(sentence)
    return [sentence for sentence in found if sentence not in clear]


async def fix_once(output: dict[str, Any], check: Callable[[dict[str, Any]], Awaitable[list[dict[str, Any]]]],
                   redo: Callable[[list[dict[str, Any]]], Awaitable[dict[str, Any]]],
                   usable: Callable[[dict[str, Any]], bool]) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Check; on any P0, redo once with the findings and keep the redo only when it is usable.
    Returns the output and the findings left."""
    findings = await check(output)
    if any(item.get("level") == "P0" for item in findings):
        retried = await redo(findings)
        if usable(retried):
            output, findings = retried, await check(retried)
    return output, findings
