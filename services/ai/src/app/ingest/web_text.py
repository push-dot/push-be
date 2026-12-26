"""The text of a page, and the links in a text."""

from __future__ import annotations

import re
from html.parser import HTMLParser

_MAX_TEXT = 8000
_URL_RE = re.compile(r"https?://[^\s<>\"'\)\]]+")
# A Korean particle typed straight after a URL ("…/jobs/1을 요약해 줘") is not part of it. Only a
# real particle right after a letter or digit ends the URL: "?q=react개발자" and "/2024년" are
# values, so they stay. A Hangul segment or value ("/채용/1", "?q=개발") stays too.
# shortcut: a particle after a Hangul segment ("/채용을") stays, since a Korean word can end in that
# syllable, so such a link still asks; match by prefix in user_supplied if it bites.
_PARTICLES = ("에서", "에게", "으로", "까지", "부터", "처럼", "보다", "이랑", "한테", "이에요", "입니다",
              "은", "는", "이", "가", "을", "를", "의", "에", "로", "와", "과", "도", "만", "랑", "요",
              "을(를", "이(가", "은(는")
_COPULA = ("이고", "이라서", "이라", "이나", "인데", "인가")
# A chain is one particle or copula form, then more of them or a plain connective: "에서는", "으로만",
# "이고", "인데", "이라서". Only a chain right after a letter or digit ends the URL.
_PARTICLE_RE = re.compile(
    rf"(?<=[A-Za-z0-9])(?:{'|'.join(map(re.escape, _PARTICLES + _COPULA))})"
    rf"(?:{'|'.join(map(re.escape, _PARTICLES + _COPULA + ('고', '나', '서', '라서')))})*$")
_WS_RE = re.compile(r"\s+")


def find_urls(text: str) -> list[str]:
    seen, out = set(), []
    for u in _URL_RE.findall(text or ""):
        u = _PARTICLE_RE.sub("", u.rstrip(".,;:!?"))
        if u not in seen:
            seen.add(u)
            out.append(u)
    return out


class _TextExtractor(HTMLParser):
    _SKIP = frozenset({"script", "style", "noscript", "svg"})

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self.size = 0
        self._skipping = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in self._SKIP:
            self._skipping += 1

    def handle_endtag(self, tag: str) -> None:
        if tag in self._SKIP and self._skipping:
            self._skipping -= 1

    def handle_data(self, data: str) -> None:
        if not self._skipping and (words := " ".join(data.split())):
            self.parts.append(words)
            self.size += len(words) + 1


def _html_to_text(html: str, chunk: int = 65536) -> str:
    # A linear parser: the old regex strip was quadratic on unclosed tags.
    parser = _TextExtractor()
    for start in range(0, len(html), chunk):
        parser.feed(html[start:start + chunk])
        if parser.size > _MAX_TEXT:
            break
    return " ".join(parser.parts)[:_MAX_TEXT]
