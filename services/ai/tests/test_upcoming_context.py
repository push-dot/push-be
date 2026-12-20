from __future__ import annotations

from datetime import UTC, date, datetime, timedelta
from typing import ClassVar
from uuid import UUID

from langchain_core.messages import AIMessageChunk, SystemMessage

from app.harness.personal.upcoming import UPCOMING_NOTE, upcoming_context
from app.harness.runtime import HarnessRuntime
from tests.harness_fakes import CONV, USER, Rows, managed_ai, run, service

NOW = datetime(2026, 12, 19, 5, 0, tzinfo=UTC)


class FakeDB:
    def __init__(self, *, first_turn=True, events=(), deadlines=(), applications=()):
        self.first_turn = first_turn
        self.events = list(events)
        self.deadlines = list(deadlines)
        self.applications = list(applications)

    def q(self):
        return self

    async def fetchrow(self, sql, *args):
        if "FROM messages" in sql:
            return None if self.first_turn else {"?column?": 1}
        return None

    async def fetch(self, sql, *args):
        if "FROM calendar_events" in sql:
            return self.events
        if "FROM bookmarks" in sql:
            return self.deadlines
        if "FROM applications" in sql:
            return self.applications
        return []

    async def fetchval(self, sql, *args):
        return None


def _conversation(kind="push", company_id=None):
    return {"bot": {"kind": kind}, "company_id": company_id}


async def test_first_push_turn_injects_upcoming_and_second_turn_skips():
    db = FakeDB(
        events=[{"starts_at": NOW + timedelta(hours=1), "title": "면접", "type": "INTERVIEW"}],
        deadlines=[{"deadline": date(2026, 12, 21), "title": "백엔드 공고"}],
        applications=[
            {
                "company": "푸시",
                "title": "서버 개발자",
                "stage": "APPLIED",
                "updated_at": NOW - timedelta(hours=1),
            }
        ],
    )
    block = await upcoming_context(db, USER, CONV, _conversation(), now=NOW)
    assert block is not None
    assert '<data source="upcoming">' in block
    assert "12월 19일(토) 15:00 면접" in block
    assert "12월 21일(월) 마감 백엔드 공고" in block
    assert "푸시 서버 개발자 · APPLIED" in block
    assert UPCOMING_NOTE in block

    db.first_turn = False
    assert await upcoming_context(db, USER, CONV, _conversation(), now=NOW) is None


async def test_empty_results_return_none():
    db = FakeDB()
    assert await upcoming_context(db, USER, CONV, _conversation(), now=NOW) is None


async def test_company_bot_threads_never_get_upcoming():
    rows = {"events": [{"starts_at": NOW, "title": "면접"}]}
    assert (
        await upcoming_context(
            FakeDB(events=rows["events"]),
            USER,
            CONV,
            _conversation(kind="company"),
            now=NOW,
        )
        is None
    )
    assert (
        await upcoming_context(
            FakeDB(events=rows["events"]),
            USER,
            CONV,
            _conversation(kind="push", company_id=UUID(int=1)),
            now=NOW,
        )
        is None
    )


class UpcomingRows(Rows):
    def __init__(self, *, first_turn=True, events=(), deadlines=(), applications=()):
        super().__init__()
        self.conversation = {
            "company_id": None,
            "resume_state": None,
            "bot_kind": "push",
            "bot_name": "Push",
            "bot_company": "",
            "bot_posting_id": None,
            "bot_posting_title": None,
        }
        self.first_turn = first_turn
        self.events = list(events)
        self.deadlines = list(deadlines)
        self.applications = list(applications)

    async def fetchrow(self, sql, *args):
        if "FROM messages" in sql:
            return None if self.first_turn else {"?column?": 1}
        return await super().fetchrow(sql, *args)

    async def fetch(self, sql, *args):
        if "FROM calendar_events" in sql:
            return self.events
        if "FROM bookmarks" in sql:
            return self.deadlines
        if "FROM applications" in sql:
            return self.applications
        return []

    async def fetchval(self, sql, *args):
        return None


class Capture:
    seen: ClassVar[list] = []

    def __init__(self, **kwargs):
        pass

    def bind_tools(self, tools, **kwargs):
        return self

    async def astream(self, messages, **kwargs):
        type(self).seen.append(list(messages))
        yield AIMessageChunk(
            content="네",
            response_metadata={"finish_reason": "stop"},
        )


def _payload(text="안녕", **extra):
    return {
        "text": text,
        "user_id": USER,
        "conversation_id": CONV,
        "job_id": "99999999-9999-4999-8999-999999999999",
        "access_mode": "AUTO",
        "ai": managed_ai(),
        "context": {},
        **extra,
    }


async def test_runtime_injects_upcoming_after_the_static_prompt():
    Capture.seen = []
    rows = UpcomingRows(
        events=[{"starts_at": NOW + timedelta(hours=1), "title": "면접", "type": "INTERVIEW"}],
    )
    await run(HarnessRuntime(service(rows), model_cls=Capture), _payload())
    system = [m.content for m in Capture.seen[-1] if isinstance(m, SystemMessage)]
    assert isinstance(Capture.seen[-1][0], SystemMessage)
    assert '<data source="upcoming">' not in Capture.seen[-1][0].content
    assert any('<data source="upcoming">' in text for text in system)
    assert any(UPCOMING_NOTE in text for text in system)

    Capture.seen = []
    rows.first_turn = False
    await run(HarnessRuntime(service(rows), model_cls=Capture), _payload())
    system = [m.content for m in Capture.seen[-1] if isinstance(m, SystemMessage)]
    assert not any('<data source="upcoming">' in text for text in system)
