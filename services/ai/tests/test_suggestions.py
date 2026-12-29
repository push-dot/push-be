from __future__ import annotations

from datetime import UTC, datetime
from types import SimpleNamespace

import pytest

from app.harness.personal import suggestions
from app.harness.personal.suggestions import (
    create_suggestion,
    normalize_suggestion_key,
    offer_check,
)
from app.harness.reply_lang import turn_lang


class FakeDB:
    def __init__(self, *, hidden=False, duplicate=False):
        self.hidden = hidden
        self.duplicate = duplicate
        self.inserts: list[tuple[str, tuple]] = []
        self.executions: list[tuple[str, tuple]] = []

    def q(self):
        return self

    async def fetchrow(self, sql, *args):
        if "FROM check_feedback" in sql:
            return {"hit": 1} if self.hidden else None
        if "INSERT INTO bot_suggestions" in sql:
            self.inserts.append((sql, args))
            return None if self.duplicate else {"id": args[0]}
        return None

    async def execute(self, sql, *args):
        self.executions.append((sql, args))
        return "INSERT 1"


def ctx(db):
    return SimpleNamespace(
        db=db,
        user_id="11111111-1111-4111-8111-111111111111",
        bot_id="b0b0b0b0-b0b0-4b0b-8b0b-b0b0b0b0b0b0",
        conversation_id="c0c0c0c0-c0c0-4c0c-8c0c-c0c0c0c0c0c0",
    )


def test_suggestion_keys_are_normalized_and_shared_with_feedback():
    assert normalize_suggestion_key("  Remote   Work!! ") == "suggestion:remote-work"
    assert normalize_suggestion_key("suggestion:Remote-Work") == "suggestion:remote-work"
    assert normalize_suggestion_key("마감 임박") == "suggestion:마감-임박"


async def test_suggest_inserts_once_and_reports_duplicates():
    db = FakeDB()
    result = await create_suggestion(
        ctx(db), item_key="Remote Work", title="원격 공고", body="확인해 보세요",
        source_kind="posting", source_id="p1",
    )
    assert result["status"] == "suggested"
    assert result["itemKey"] == "suggestion:remote-work"
    assert len(db.inserts) == 1
    assert db.inserts[0][1][3] == "suggestion:remote-work"

    duplicate = FakeDB(duplicate=True)
    again = await create_suggestion(ctx(duplicate), item_key="remote work", title="원격 공고")
    assert again == {"status": "duplicate", "itemKey": "suggestion:remote-work"}


async def test_suggest_respects_feedback_suppression():
    db = FakeDB(hidden=True)
    result = await create_suggestion(ctx(db), item_key="remote work", title="원격 공고")
    assert result == {"status": "suppressed", "itemKey": "suggestion:remote-work"}
    assert db.inserts == []


async def test_offer_check_writes_only_a_choice_card():
    db = FakeDB()
    result = await offer_check(ctx(db), title="면접 일정", question="캘린더에서 확인해 볼까요?")
    assert result["offered"] is True
    assert len(db.executions) == 1
    sql, args = db.executions[0]
    assert "INSERT INTO approvals" in sql
    assert args[2] == "CHECK_OFFER"
    assert args[6] == "면접 일정"


class AfterMidnightInSeoul(datetime):
    @classmethod
    def now(cls, tz=None):
        return datetime(2026, 12, 31, 15, 30, tzinfo=UTC).astimezone(tz)


@pytest.mark.parametrize("words", [
    "오늘 마감이에요", "오늘까지 내요", "내일 면접", "모레 면접", "글피 마감", "마감 3일 남았어요",
    "하루 남았어요", "3일 뒤 면접", "3일 후 면접", "D-3 마감", "d-1", "Due Today", "tomorrow at 10",
    "tonight", "in 3 days", "In 1 day", "2 days left", "a day from now", "5 days from now",
    "today's list", "(내일) 면접", "면접은 내일이에요",
])
async def test_suggest_refuses_a_day_word(monkeypatch, words):
    monkeypatch.setattr(suggestions, "datetime", AfterMidnightInSeoul)
    for title, body in ((words, ""), ("면접", words)):
        db = FakeDB()
        result = await create_suggestion(ctx(db), item_key="k", title=title, body=body)
        assert result == {
            "error": "RELATIVE_DAY",
            "note": "[시스템] 제안은 며칠 동안 목록에 남아요. "
            "오늘은 1월 1일, 내일은 1월 2일이에요. "
            "날짜로 바꿔서 다시 불러요.",
        }
        assert db.inserts == []


async def test_suggest_names_the_day_in_english(monkeypatch):
    monkeypatch.setattr(suggestions, "datetime", AfterMidnightInSeoul)
    token = turn_lang.set("en")
    try:
        result = await create_suggestion(ctx(FakeDB()), item_key="k", title="내일 면접")
    finally:
        turn_lang.reset(token)
    assert "January" in result["note"]
    assert "월" not in result["note"]


@pytest.mark.parametrize("words", [
    "오늘의집 공고", "매일 확인해요", "3일 동안 열려요", "2026-12-24 면접",
    "12월 24일 오전 10시 면접", "12월 24일 후속 연락", "BD-3 팀", "Todayful 채용",
    "within 3 days of work", "국내일자리 추천", "사내일정 확인", "안내일 확인",
    "내일배움카드 신청", "내일채움공제 안내",
])
async def test_suggest_keeps_words_that_stay_true(words):
    db = FakeDB()
    result = await create_suggestion(ctx(db), item_key="k", title=words, body=words)
    assert result["status"] == "suggested"
