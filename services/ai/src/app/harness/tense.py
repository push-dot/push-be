"""Past tense for the summary of a finished tool event."""

_SKIP = "에예세"  # 이에요, 예요, 하세요 are not plain verb endings
_PAST_FINAL = 20  # index of the final consonant ㅆ in a Hangul syllable block


def finished_summary(summary: str) -> str:
    """서류 내용을 봐요" -> "서류 내용을 봤어요". Text that is not a plain -요 verb stays."""
    if len(summary) < 2 or not summary.endswith("요") or summary[-2] in _SKIP:
        return summary
    offset = ord(summary[-2]) - 0xAC00
    if not 0 <= offset < 11172 or offset % 28 != 0:  # not a syllable without a final consonant
        return summary
    return summary[:-2] + chr(0xAC00 + offset + _PAST_FINAL) + "어요"
