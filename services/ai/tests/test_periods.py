from datetime import date

import pytest

from app.domain.periods import length_note, right_lengths, right_lengths_in

DAY = date(2026, 12, 30)
ONGOING = "- 2023-03 ~ 오늘: 46개월 (3년 10개월 / 3 years 10 months)"
ENDED = "- 2020-01 ~ 2021-06: 18개월 (1년 6개월 / 1 year 6 months)"
ALONE = "- 2023-03부터 오늘까지 이어진다면: 46개월 (3년 10개월 / 3 years 10 months)"
EN_ON = "March 2023 to today (about 2 years)"
KO_ON = "2023.03 ~ 현재 (약 2년)"
EN_END = "January 2020 to June 2021 (3 years)"
KO_END = "2020년 1월 ~ 2021년 6월 (4년)"


def test_a_job_that_goes_on_in_english_and_korean():
    assert length_note("Acme, March 2023 to present", DAY) == ONGOING
    assert length_note("Acme, 2023년 3월 ~ 현재", DAY) == ONGOING


def test_a_job_that_ended_in_english_and_korean():
    assert length_note("Globex, January 2020 to June 2021", DAY) == ENDED
    assert length_note("Globex, 2020년 1월부터 2021년 6월", DAY) == ENDED


def test_a_start_alone_in_english_and_korean():
    assert length_note("since March 2023", DAY) == ALONE
    assert length_note("2023년 3월부터", DAY) == ALONE


def test_two_jobs_in_english_and_korean():
    both = f"{ONGOING}\n{ENDED}"
    assert length_note("Acme, March 2023 to present; Globex, January 2020 to June 2021", DAY) == both
    assert length_note("Acme, 2023년 3월 ~ 현재; Globex, 2020.01 ~ 2021.06", DAY) == both


@pytest.mark.parametrize("text", [
    "2023.03 ~ 현재",
    "2023-03 - present",
    "2023/3 to present",
    "2023년 3월 ~ 현재까지",
    "Mar 2023 to present",
    "March 2023 to present",
    "March, 2023 to present",
    "03/2023 ~ 현재",
    "2023-03-15 to today",
    "2023년 3월 15일부터 오늘",
    "March 15, 2023 until now",
    "2023.03 ~ 재직 중",
])
def test_month_forms_count_the_same_ongoing_job(text: str):
    assert length_note(text, DAY) == ONGOING


def test_the_same_period_is_one_line_and_the_list_stops_at_twenty():
    assert length_note("March 2023 to present. March 2023 ~ 현재", DAY) == ONGOING
    text = "; ".join(f"{1990 + index}.01 ~ {1990 + index}.06" for index in range(21))
    assert len(length_note(text, DAY).splitlines()) == 20


def test_no_period_for_a_reversed_range_a_future_start_or_years_without_months():
    assert length_note("June 2021 to January 2020", DAY) == ""
    assert length_note("2021년 6월 ~ 2020년 1월", DAY) == ""
    assert length_note("January 2027 to June 2027", DAY) == ""
    assert length_note("since January 2027", DAY) == ""
    assert length_note("2020-2023", DAY) == ""
    assert length_note("2020년부터 2023년", DAY) == ""


def test_a_wrong_ongoing_length_becomes_the_counted_one():
    assert right_lengths(EN_ON, DAY) == "March 2023 to today (3 years 10 months)"
    assert right_lengths(KO_ON, DAY) == "2023.03 ~ 현재 (3년 10개월)"
    assert right_lengths("March 2023 to today (two years)", DAY) == "March 2023 to today (3 years 10 months)"
    assert right_lengths("2023.03 ~ 현재 (27개월)", DAY) == "2023.03 ~ 현재 (46개월)"
    assert right_lengths("March 2023 to today (27 months)", DAY) == "March 2023 to today (46 months)"
    assert right_lengths("2023.03 ~ 현재, (약 2년)", DAY) == "2023.03 ~ 현재, (3년 10개월)"
    assert right_lengths("2023.03 ~ 현재 · (약 2년)", DAY) == "2023.03 ~ 현재 · (3년 10개월)"


def test_a_close_length_stays_and_a_year_grade_is_not_a_length():
    for text in (
        "March 2023 to today (3년)",
        "March 2023 to today (4 years)",
        "March 2023 to today (3년 9개월)",
        "2023.03 ~ 현재 (3년)",
        "2023.03 ~ 현재 (4 years)",
        "2023.03 ~ 현재 (3년 9개월)",
        "2023.03 ~ 현재 (3년차)",
        "경력 3년차",
    ):
        assert right_lengths(text, DAY) == text


def test_a_wrong_finished_length_is_replaced_unless_the_person_said_it():
    assert right_lengths(EN_END, DAY) == "January 2020 to June 2021 (1 year 6 months)"
    assert right_lengths(KO_END, DAY) == "2020년 1월 ~ 2021년 6월 (1년 6개월)"
    assert right_lengths(EN_END, DAY, said=EN_END) == EN_END
    assert right_lengths(KO_END, DAY, said=KO_END) == KO_END
    assert right_lengths(EN_ON, DAY, said=EN_ON) == "March 2023 to today (3 years 10 months)"


def test_a_start_alone_a_dateless_length_and_a_posting_stay():
    alone = "since March 2023 (about 2 years)"
    korean = "2023년 3월부터 (약 2년)"
    years = "2020-2023 (2 years)"
    posting = "3+ years of Python required"
    assert right_lengths(alone, DAY) == alone
    assert right_lengths(korean, DAY) == korean
    assert right_lengths(years, DAY) == years
    assert right_lengths(posting, DAY) == posting
    assert length_note(posting, DAY) == ""


def test_a_length_without_brackets_is_corrected_when_it_ends_there():
    assert right_lengths("March 2023 to today, about 2 years", DAY) == "March 2023 to today, 3 years 10 months"
    assert right_lengths("2023.03 ~ 현재, 약 2년", DAY) == "2023.03 ~ 현재, 3년 10개월"
    assert right_lengths("March 2023 to today · about 2 years", DAY) == "March 2023 to today · 3 years 10 months"
    assert right_lengths("2023.03 ~ 현재 · 2년", DAY) == "2023.03 ~ 현재 · 3년 10개월"
    assert right_lengths("March 2023 to today | about 2 years", DAY) == "March 2023 to today | 3 years 10 months"
    assert right_lengths("(March 2023 to today, about 2 years)", DAY) == "(March 2023 to today, 3 years 10 months)"
    assert right_lengths("(2023.03 ~ 현재, 약 2년)", DAY) == "(2023.03 ~ 현재, 3년 10개월)"
    assert right_lengths("January 2020 to June 2021, 3 years", DAY) == "January 2020 to June 2021, 1 year 6 months"
    assert right_lengths("2020.01 ~ 2021.06 · 4년", DAY) == "2020.01 ~ 2021.06 · 1년 6개월"
    assert right_lengths("March 2023 to today, 4 years", DAY) == "March 2023 to today, 4 years"
    assert right_lengths("2023.03 ~ 현재 · 3년 10개월", DAY) == "2023.03 ~ 현재 · 3년 10개월"


def test_a_length_with_words_after_it_stays():
    assert right_lengths("March 2023 to present, 2 years of Java", DAY) == "March 2023 to present, 2 years of Java"
    assert right_lengths("2023.03 ~ 현재, 2년간 결제", DAY) == "2023.03 ~ 현재, 2년간 결제"
    assert right_lengths("January 2020 to June 2021, 3 years of Java", DAY) == "January 2020 to June 2021, 3 years of Java"
    assert right_lengths("2020.01 ~ 2021.06, 4년간 결제", DAY) == "2020.01 ~ 2021.06, 4년간 결제"


def test_a_length_before_the_period_is_corrected():
    assert right_lengths("about 2 years (March 2023 to today)", DAY) == "3 years 10 months (March 2023 to today)"
    assert right_lengths("약 2년(2023.03 ~ 현재)", DAY) == "3년 10개월(2023.03 ~ 현재)"
    assert right_lengths("Acme, 27 months (March 2023 to present)", DAY) == "Acme, 46 months (March 2023 to present)"
    assert right_lengths("12 years (March 2023 to today)", DAY) == "3 years 10 months (March 2023 to today)"
    assert right_lengths("12년(2023.03 ~ 현재)", DAY) == "3년 10개월(2023.03 ~ 현재)"
    assert right_lengths("2년차 (2023.03 ~ 현재)", DAY) == "2년차 (2023.03 ~ 현재)"
    assert right_lengths("2년차(March 2023 to today)", DAY) == "2년차(March 2023 to today)"
    assert right_lengths("3 years (January 2020 to June 2021)", DAY) == "1 year 6 months (January 2020 to June 2021)"
    assert right_lengths("4년(2020년 1월 ~ 2021년 6월)", DAY) == "1년 6개월(2020년 1월 ~ 2021년 6월)"
    assert right_lengths("3 years 10 months (March 2023 to today)", DAY) == "3 years 10 months (March 2023 to today)"
    assert right_lengths("1년 6개월(2020년 1월 ~ 2021년 6월)", DAY) == "1년 6개월(2020년 1월 ~ 2021년 6월)"


def test_the_same_rules_hold_without_brackets():
    ended = "January 2020 to June 2021, 3 years"
    korean = "4년(2020년 1월 ~ 2021년 6월)"
    assert right_lengths(ended, DAY, said=ended) == ended
    assert right_lengths(ended, DAY, said="3 years") == "January 2020 to June 2021, 1 year 6 months"
    assert right_lengths(korean, DAY, said=korean) == korean
    ongoing = "March 2023 to today, about 2 years"
    assert right_lengths(ongoing, DAY, said=ongoing) == "March 2023 to today, 3 years 10 months"
    assert right_lengths("since March 2023, about 2 years", DAY) == "since March 2023, about 2 years"
    assert right_lengths("약 2년(2023년 3월부터)", DAY) == "약 2년(2023년 3월부터)"
    both = "about 2 years (March 2023 to today, about 2 years)"
    assert right_lengths(both, DAY) == "3 years 10 months (March 2023 to today, 3 years 10 months)"


def test_a_quote_stays_byte_for_byte():
    raw = "March 2023 to today (about 2 years)"
    value = {"quote": raw, "items": [{"sentence": raw, "note": raw}], "source": {"path": raw}}
    fixed = right_lengths_in(value, DAY)
    assert fixed["quote"] == raw
    assert fixed["items"][0]["sentence"] == raw
    assert fixed["source"] == {"path": raw}
    assert fixed["items"][0]["note"] == "March 2023 to today (3 years 10 months)"
