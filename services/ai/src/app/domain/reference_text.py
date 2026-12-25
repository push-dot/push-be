from __future__ import annotations

import re
from typing import Any

# Every repeat is bounded: evidence text reaches 100k characters, and an
# unbounded `X+` before a suffix rescans the whole run from each start (O(n^2)).
_W = r"[0-9A-Za-z가-힣.&+-]{1,64}"
_EMAIL = re.compile(r"\S{1,64}@\S{1,255}")
_PHONE = re.compile(r"(?<!\d)(?:\+?\d[\d\-\s().]{7,24}\d)(?!\d)")
_QUOTED = re.compile(r"[\"“「『][^\"”」』]{1,500}[\"”」』]")
_COMPANY = re.compile(
    rf"(?:주식회사|㈜|\(주\))\s*{_W}"
    rf"|{_W}\s*(?:주식회사|회사)"
    rf"|{_W}(?:\s+Co\.,)?\s*(?:Corporation|Corp|Inc|Ltd|Company)(?![A-Za-z])"
    rf"|{_W}\s*프로젝트"
    rf"|프로젝트\s*{_W}",
    re.IGNORECASE,
)
_METRIC = re.compile(
    r"\d{1,32}(?:\.\d{1,32})?\s*(?:%|퍼센트|배|건|명|원|만|억|개|시간|초|ms|회)")
_LATIN = re.compile(r"[A-Za-z][A-Za-z0-9+#.]{3,}")
# Only searched, so the shortest witness of each shape is enough (`go1`, `5G`, `C++`, `Node.js`).
_TECH = re.compile(r"[A-Za-z]\d|\d[A-Za-z]|[A-Za-z][+#]|[A-Za-z]\.[A-Za-z]")
_LINK = re.compile(
    r"통해|기반|활용|적용|경험|담당|수행|개선|해결|연결|개발|구현|운영|설계|도입|구축"
    r"|올렸|줄였|맡아|led|built|implemented|using",
    re.IGNORECASE,
)


def _scrub(text: str) -> str:
    masked = _PHONE.sub(" ", _EMAIL.sub(" ", text or ""))
    masked = _QUOTED.sub(" ", masked)
    return _COMPANY.sub(" ", masked)


def features_of(text: str) -> dict[str, Any]:
    scrubbed = _scrub(text)
    count = len(_METRIC.findall(scrubbed))
    depth = "concrete" if (
        _TECH.search(scrubbed) or len(_LATIN.findall(scrubbed)) >= 2
    ) else "shallow"
    return {
        "metric_count": count,
        "has_metric": count > 0,
        "tech_depth": depth,
        "links_experience": _LINK.search(text or "") is not None,
    }


def score_band(score: int) -> int:
    return score // 10 * 10


def link_count(text: str) -> int:
    return len(_LINK.findall(text or ""))


def _tenure_span(window: str) -> int | None:
    if window == "same":
        return 0
    if window == "plus1":
        return 1
    if window == "plus2":
        return 2
    return None


def _in_tenure(value: Any, anchor: Any, window: str) -> bool:
    if window == "all":
        return True
    span = _tenure_span(window)
    if span is None or value is None or anchor is None:
        return False
    return abs(int(value) - int(anchor)) <= span


def _in_score(band: Any, score: Any, window: str) -> bool:
    if window == "all":
        return True
    if score is None or band is None:
        return False
    anchor = score_band(int(score))
    band = int(band)
    if window == "same":
        return band == anchor
    if window == "up1":
        return band == anchor or band == anchor + 10
    if window == "top":
        return anchor <= band <= 100
    return False


def prompt_samples(samples: list[dict[str, Any]], category: str | None, tenure: int | None, score: int | None, tenure_window: str, score_window: str) -> list[dict[str, Any]]:
    if category is None or tenure is None:
        return []
    if score is None and score_window != "all":
        return []
    kept = []
    for sample in samples:
        if sample.get("job_category") != category:
            continue
        if not _in_tenure(sample.get("tenure_years"), tenure, tenure_window):
            continue
        if not _in_score(sample.get("score_band"), score, score_window):
            continue
        kept.append(sample)
    return eligible(kept)


def _bucket(sample: dict[str, Any]) -> tuple[Any, Any, Any] | None:
    category = sample.get("job_category")
    tenure = sample.get("tenure_years")
    band = sample.get("score_band")
    if category is None or tenure is None or band is None:
        return None
    return (category, tenure, band)


def eligible(samples: list[dict[str, Any]], minimum: int = 30) -> list[dict[str, Any]]:
    """The samples of every bucket that at least `minimum` different people are in."""
    people: dict[Any, set[Any]] = {}
    for sample in samples:
        key = _bucket(sample)
        if key is not None:
            people.setdefault(key, set()).add(sample.get("source_user_id"))
    return [sample for sample in samples if len(people.get(_bucket(sample), ())) >= minimum]


def prompt_lines(samples: list[dict[str, Any]]) -> list[str]:
    groups: dict[Any, Any] = {}
    order: list[Any] = []
    for sample in eligible(samples):
        key = _bucket(sample)
        if key not in groups:
            groups[key] = []
            order.append(key)
        groups[key].append(sample)
    lines = []
    for key in order:
        group = groups[key]
        features = [sample.get("features") or {} for sample in group]
        metrics = sum(1 for item in features if item.get("has_metric"))
        concrete = sum(1 for item in features if item.get("tech_depth") == "concrete")
        linked = sum(1 for item in features if item.get("links_experience"))
        category, tenure, band = key
        lines.append(
            f"{category} {tenure}년 {band}점대 {len(group)}건 "
            f"수치 {metrics} 구체 {concrete} 연결 {linked}"
        )
    return lines
