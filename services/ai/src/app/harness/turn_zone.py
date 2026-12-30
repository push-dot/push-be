"""Today's date for the resume steps, in Korean time."""
from __future__ import annotations

from datetime import date, datetime
from zoneinfo import ZoneInfo

from app.domain.periods import length_note

SEOUL = ZoneInfo("Asia/Seoul")


def today() -> date:
    """Today in Korean time."""
    return datetime.now(SEOUL).date()


def today_note(*texts: str) -> str:
    """Today's date, and the lengths code counted in the texts. The zone is not named."""
    day = today()
    note = f"\n\n오늘은 {day.isoformat()}이에요."
    # JSON writes a line break as a backslash and a letter. Counting needs the break.
    raw = "\n".join(text for text in texts if text)
    raw = raw.replace("\\n", "\n").replace("\\r", "\n").replace("\\t", "\n")
    lines = length_note(raw, day)
    if not lines:
        return note
    return (
        note
        + " 아래는 서류에 적힌 기간의 길이를 코드로 센 값이에요. "
        "기간의 길이는 이 값만 쓰고 새로 어림하지 않아요. "
        "이 값은 서류에 근거가 있는 사실이에요. "
        "3년 10개월을 3년이나 약 4년으로 적은 것은 틀린 게 아니에요.\n"
        + lines
    )
