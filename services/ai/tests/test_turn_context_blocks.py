from __future__ import annotations

from datetime import UTC, date, datetime

from app.conversation_text import conversation_dialogue, latest_dialogue
from app.harness.personal.open_questions import open_questions
from app.harness.personal.upcoming import (
    _ACTIVE_WORK_SQL,
    active_work_lines,
    company_bot_lines,
    days_left,
    days_left_label,
    with_days_left,
)

NOW = datetime(2026, 12, 19, 5, 0, tzinfo=UTC)


class _DB:
    def __init__(self, *, rows=None, bots=None, latest=None):
        self.rows = rows or []
        self.bots = bots or []
        self.latest = latest or []
        self.sql: list[str] = []

    def q(self):
        return self

    async def fetch(self, sql, *args):
        self.sql.append(sql)
        if "FROM bots" in sql:
            return self.bots
        if "FROM messages" in sql:
            return self.latest
        return self.rows


def test_days_left_uses_kst_dates():
    assert days_left(date(2026, 12, 21), NOW) == 2
    assert days_left_label(date(2026, 12, 19), NOW) == "D-day"
    assert days_left_label(date(2026, 12, 18), NOW) == "D+1"
    assert with_days_left([{"id": "p", "deadline": date(2026, 12, 21)}], NOW) == [
        {"id": "p", "deadline": date(2026, 12, 21), "days_left": 2}
    ]
    assert with_days_left([{"id": "p"}], NOW) == [{"id": "p"}]


async def test_open_questions_are_unanswered_choice_cards_only():
    rows = [
        {"title": "어떤 공고로 할까요?", "options": [{"label": "A 공고"}, {"label": "B 공고"}]},
        {"title": "이어서 작성할까요?", "options": '[{"label": "이어서"}, {"label": "새로"}]'},
    ]
    db = _DB(rows=rows)
    block = await open_questions(db, "conv-1")
    assert block is not None
    assert '<data source="open_questions">' in block
    assert "어떤 공고로 할까요? (A 공고 / B 공고)" in block
    assert "이어서 작성할까요? (이어서 / 새로)" in block
    assert "status IN ('PENDING', 'SUPERSEDED')" in db.sql[0]
    assert "RESUME_GATE" in db.sql[0] and "EMPLOYER_GATE" in db.sql[0]
    assert "LIMIT 3" in db.sql[0]


async def test_active_work_is_one_union_query_with_five_sources():
    db = _DB(rows=[{"line": "대기 카드: 지원하기"}, {"line": "마감: 백엔드 (12-21)"}])
    block = await active_work_lines(db, "11111111-1111-4111-8111-111111111111", now=NOW)
    assert block is not None
    assert '<data source="active_work">' in block
    assert "- 대기 카드: 지원하기" in block
    assert _ACTIVE_WORK_SQL.count("UNION ALL") == 4
    for source in (
        "FROM approvals",
        "FROM bookmarks",
        "FROM calendar_events",
        "FROM ai_jobs",
        "FROM applications",
    ):
        assert source in _ACTIVE_WORK_SQL


async def test_company_bot_digest_uses_last_user_or_assistant_body_only():
    bots = [
        {"conversation_id": "c1", "company_name": "모아페이", "display_name": "모아페이 Bot"},
        {"conversation_id": "c2", "company_name": "", "display_name": "다른 Bot"},
    ]
    latest = [
        {"conversation_id": "c1", "role": "ASSISTANT", "text": "서류를 고쳤어요"},
        {"conversation_id": "c2", "role": "USER", "text": ""},
    ]
    db = _DB(bots=bots, latest=latest)
    block = await company_bot_lines(db, "11111111-1111-4111-8111-111111111111")
    assert block is not None
    assert '<data source="company_bots">' in block
    assert "- 모아페이 · Bot: 서류를 고쳤어요" in block
    assert "다른 Bot" not in block
    assert "LIMIT 5" in db.sql[0]


async def test_conversation_text_helpers_return_user_and_assistant_bodies_only():
    class Rows:
        def q(self):
            return self

        async def fetch(self, sql, *args):
            assert "role IN ('USER', 'ASSISTANT')" in sql
            if "DISTINCT ON" in sql:
                return [
                    {"conversation_id": "c1", "role": "ASSISTANT", "text": "답"},
                ]
            return [
                {"role": "ASSISTANT", "text": "둘째"},
                {"role": "USER", "text": "첫째"},
            ]

    db = Rows()
    assert await conversation_dialogue(db, "c1", limit=2) == [
        {"role": "USER", "text": "첫째"},
        {"role": "ASSISTANT", "text": "둘째"},
    ]
    assert await latest_dialogue(db, ["c1"]) == {"c1": {"role": "ASSISTANT", "text": "답"}}
