from app.ingest.text_quality import (
    MAX_CONTROL_RATIO,
    MAX_REPLACEMENT_RATIO,
    MIN_TEXT_CHARS,
    READABLE,
    UNREADABLE,
    assess_text_quality,
    normalize,
)


def test_thresholds_are_the_approved_values():
    assert MIN_TEXT_CHARS == 20
    assert MAX_CONTROL_RATIO == 0.05
    assert MAX_REPLACEMENT_RATIO == 0.01


def test_nineteen_non_whitespace_chars_are_unreadable_twenty_are_readable():
    assert assess_text_quality("가" * 19) == UNREADABLE
    assert assess_text_quality("가" * 20) == READABLE


def test_whitespace_does_not_count_toward_the_minimum():
    assert normalize(" 가\t\n" * 20) == "가" * 20
    assert assess_text_quality("가 " * 19) == UNREADABLE
    assert assess_text_quality("가 " * 20) == READABLE


def test_control_ratio_at_five_percent_is_readable_just_over_is_unreadable():
    assert assess_text_quality("가" * 19 + "\x00") == READABLE
    assert assess_text_quality("가" * 18 + "\x00\x01") == UNREADABLE


def test_control_ratio_counts_unicode_format_categories_not_whitespace():
    assert assess_text_quality("가" * 19 + "‍") == READABLE
    assert assess_text_quality("가" * 18 + "‍⁠") == UNREADABLE


def test_replacement_ratio_at_one_percent_is_readable_just_over_is_unreadable():
    assert assess_text_quality("가" * 99 + "�") == READABLE
    assert assess_text_quality("가" * 98 + "��") == UNREADABLE


def test_empty_text_is_unreadable():
    assert assess_text_quality("") == UNREADABLE
    assert assess_text_quality(" \n\t") == UNREADABLE
