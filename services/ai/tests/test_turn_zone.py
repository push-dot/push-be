"""A turn in New York counts New York time. Korean time stays what it is today."""

from __future__ import annotations

from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest

from app.harness.card_rows import due_text, local_times, when_rows
from app.harness.personal.google_tools import calendar_window, free_slots, now_note
from app.harness.personal.upcoming import days_left
from app.harness.reply_lang import turn_lang
from app.harness.turn_zone import SEOUL, turn_zone

NY = ZoneInfo("America/New_York")
NOW = datetime(2027, 1, 10, 20, 0, tzinfo=UTC)
SEOUL_NOTE = (
    "지금은 2027년 1월 11일 월요일 05:00, 한국 시간(Asia/Seoul)이에요. "
    "오늘·이번 주·내일 같은 말은 이 날짜로 계산해요. "
    "이번 주는 2027-01-11(월)부터예요. "
    '답에 날짜를 쓸 때는 "내일까지", "12월 26일까지"처럼 말하듯 쓰고, '
    "사용자가 말하지 않은 시각과 KST 같은 표기는 쓰지 않아요. "
    "도구 결과에 due_text가 있으면 그 말을 써요."
)


@pytest.fixture
def new_york():
    token = turn_zone.set(NY)
    try:
        yield
    finally:
        turn_zone.reset(token)


def test_now_note_names_new_york_and_the_clock_change(new_york):
    text = now_note(NOW)
    assert "15:00" in text
    assert "America/New_York" in text
    assert "UTC-05:00" in text
    assert "2027년 3월 14일부터는 -04:00" in text


def test_now_note_in_seoul_is_the_text_of_today():
    assert now_note(NOW) == SEOUL_NOTE


def test_an_unknown_zone_in_english_says_korean_time():
    token = turn_lang.set("en")
    try:
        text = now_note(NOW)
    finally:
        turn_lang.reset(token)
    assert text.startswith("지금은 2027년 1월 11일 월요일 05:00, 한국 시간(Asia/Seoul)이에요. ")
    assert "사용자의 시간대는 몰라요." in text
    assert "2:42 AM Korean time" in text
    assert "사용자가 말하지 않은 시각과 KST 같은 표기는 쓰지 않아요." not in text
    assert "December 26" in text
    assert "January 11" in text
    assert "12월 26일" not in text


def test_new_york_in_english_keeps_the_kst_sentence(new_york):
    token = turn_lang.set("en")
    try:
        text = now_note(NOW)
    finally:
        turn_lang.reset(token)
    assert "사용자가 말하지 않은 시각과 KST 같은 표기는 쓰지 않아요." in text
    assert "Korean time" not in text
    assert "December 26" in text
    assert "January 10" in text
    assert "12월 26일" not in text


def test_calendar_window_is_new_york(new_york):
    start, _end = calendar_window("2027-01-11T09:00:00", None, NOW)
    assert "-05:00" in start
    assert start == "2027-01-11T09:00:00-05:00"
    monday, _end = calendar_window(None, None, NOW)
    parsed = datetime.fromisoformat(monday)
    assert parsed.weekday() == 0
    assert (parsed.hour, parsed.minute) == (0, 0)
    assert parsed.utcoffset() == timedelta(hours=-5)
    assert monday == "2027-01-04T00:00:00-05:00"


def test_free_slots_of_a_monday_begin_at_nine(new_york):
    start = datetime(2027, 1, 11, 0, 0, tzinfo=NY)
    slots = free_slots([], start, start.replace(hour=18))
    assert slots[0]["startsAt"] == "2027-01-11T09:00:00-05:00"


def test_local_times_is_the_new_york_clock(new_york):
    assert local_times("2027-01-10T20:00:00Z") == "2027-01-10T15:00:00-05:00"


def test_a_card_says_the_new_york_clock(new_york):
    token = turn_lang.set("en")
    try:
        same = when_rows("2027-07-01T15:00:00-04:00", "2027-07-01T16:00:00-04:00")
        shifted = when_rows("2027-07-01T15:00:00-05:00", "2027-07-01T16:00:00-05:00")
    finally:
        turn_lang.reset(token)
    assert same[1]["value"] == "3:00 PM – 4:00 PM (EDT, UTC-4)"
    assert "4:00 PM" in shifted[1]["value"]


def test_seoul_keeps_a_korean_offset():
    rows = when_rows("2026-12-29T23:00:00+09:00", "2026-12-29T23:15:00+09:00")
    assert rows[1]["value"] == "오후 11:00 ~ 오후 11:15 (한국 시간, UTC+9)"
    assert turn_zone.get() is SEOUL


def test_due_today_is_eleven_fifty_nine_in_new_york(new_york):
    token = turn_lang.set("en")
    try:
        assert due_text("2027-01-11T04:59:00Z", NOW) == "by today"
    finally:
        turn_lang.reset(token)


def test_days_left_stays_the_korean_day(new_york):
    deadline = date(2027, 1, 12)
    assert days_left(deadline, NOW) == days_left_in_seoul(deadline) == 1


def days_left_in_seoul(deadline: date) -> int | None:
    token = turn_zone.set(SEOUL)
    try:
        return days_left(deadline, NOW)
    finally:
        turn_zone.reset(token)
