"""Progress of the company research and the posting."""

from __future__ import annotations

import re
from typing import Any

from app.harness.personal.resume.progress import (
    _COMPANY,
    _EXTRA_CAP,
    _capped_names,
    _count,
    _josa,
    _line,
    _posting,
)

_REQUIREMENT_CAP = 15


def company_line(sources: list[Any]) -> dict[str, Any]:
    urls = list(dict.fromkeys(str(item).strip() for item in sources if str(item).strip()))
    result = f"출처 {len(urls)}개" if urls else "출처를 찾지 못했어요"
    return _line("research_company", _COMPANY[1], resultLine=result, extra=urls[:_EXTRA_CAP])


_REASON_END = re.compile(r"(이에요|예요|입니다|이다|이라서|라서)\.?$")


def read_failed_text(reason: object) -> str:
    """`reason` is a noun phrase ("로그인이 필요한 영역"); a sentence ending is stripped so it joins cleanly."""
    text = _REASON_END.sub("", reason.strip()).strip(" .") if isinstance(reason, str) else ""
    if not text:
        return "“자격 요건”을 읽지 못했어요."
    return f"“자격 요건”은 {_josa(text, '이라', '라')} 읽지 못했어요."


def posting_line(analysis: dict[str, Any], *, failed: bool = False) -> dict[str, Any]:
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
