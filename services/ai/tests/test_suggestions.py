from __future__ import annotations

from types import SimpleNamespace

from app.harness.personal.suggestions import (
    create_suggestion,
    normalize_suggestion_key,
    offer_check,
)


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