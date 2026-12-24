"""Joins the texts of the calls that write one answer, for the stream and the saved text alike."""
from __future__ import annotations

import re

# The dot of "8. " is a list number, not a sentence end.
_SENTENCE = r"""[^\d\s][.!?。…]+["'”’)\]*_`]*"""
_END = re.compile(rf"{_SENTENCE}(?=\s)")
_FINAL_END = re.compile(rf"{_SENTENCE}(?=\s|$)")
_FENCE = re.compile(r"(\s*)(`{3,}|~{3,})")


def _fence_after(line: str, fence: str) -> str:
    """The open code block's fence (with its indent) after `line`, or "" outside a block."""
    found = _FENCE.match(line)
    if not found:
        return fence
    if not fence:
        return found[1] + found[2]
    closes = found[2].startswith(fence.strip()) and not line[found.end():].strip()
    return "" if closes else fence


def open_fence(text: str) -> str:
    fence = ""
    for line in text.split("\n"):
        fence = _fence_after(line, fence)
    return fence


def complete_part(text: str, *, fence: str = "", final: bool = False) -> int:
    """How many characters of `text` reach to the end of its last complete line or sentence.

    fence: the code block that is open where `text` starts; inside a block or a table row only a line end counts."""
    end = start = 0
    *lines, rest = text.split("\n")
    for line in lines:
        if line.strip():
            end = start + len(line.rstrip())
        fence = _fence_after(line, fence)
        start += len(line) + 1
    if not fence and not rest.lstrip().startswith("|"):
        for match in (_FINAL_END if final else _END).finditer(rest):
            end = start + match.end()
    return end


def repeated(before: str, after: str) -> int:
    """How many characters at the start of `after` say the end of `before` again."""
    body = after.lstrip()
    lead = len(after) - len(body)
    for size in range(min(len(before), len(body)), 0, -1):
        if not before.endswith(body[:size]) or not any(char.isalpha() for char in body[:size]):
            continue
        start = len(before) - size
        # A short match inside a word can be the word itself; a match from the start of a word is that word begun again.
        if size >= 4 or start == 0 or before[start - 1].isspace():
            return lead + size
    return 0


class AnswerPart:
    """The text one call adds after `before`. feed and finish return what may be shown now.

    sentences: hold back an unfinished sentence or line, because the call can still end by length."""

    def __init__(self, before: str = "", *, sentences: bool = False):
        self._before = before
        self._sentences = sentences
        self._raw = ""
        self._skip: int | None = None if before else 0
        self._taken = 0
        self._closing = ""
        # The line `before` stops in, and the code block that is open where that line starts.
        lines, newline, self._line = before.rpartition("\n")
        self._fence = open_fence(lines) if newline else ""

    @property
    def text(self) -> str:
        """What feed and finish have returned so far."""
        skip = self._skip or 0
        return self._raw[skip:skip + self._taken] + self._closing

    def feed(self, piece: str) -> str:
        self._raw += piece
        if self._skip is None:
            if self._raw.lstrip() in self._before:
                return ""  # it can still turn out to be a repetition
            self._skip = repeated(self._before, self._raw)
        new = self._raw[self._skip:]
        return self._take(new, self._complete(new) if self._sentences else len(new))

    def finish(self, *, cut: bool = False) -> str:
        """The held rest. cut: only up to the last complete sentence or line, and an open code block is closed."""
        if self._skip is None:
            again = self._before.startswith(self._raw)
            self._skip = len(self._raw) if again else repeated(self._before, self._raw)
        new = self._raw[self._skip:]
        if not cut:
            return self._take(new, len(new))
        piece = self._take(new, self._complete(new, final=True))
        fence = open_fence(self._before + self.text)
        self._closing = f"\n{fence}" if fence else ""
        return piece + self._closing

    def _complete(self, new: str, *, final: bool = False) -> int:
        end = complete_part(self._line + new, fence=self._fence, final=final)
        return max(0, end - len(self._line))

    def _take(self, new: str, end: int) -> str:
        piece = new[self._taken:end]
        self._taken = max(self._taken, end)
        return piece
