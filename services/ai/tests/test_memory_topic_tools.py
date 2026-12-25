from uuid import uuid4

import pytest

from app.harness.personal import memory_topics
from app.harness.personal.memory_tools import _read_memory_topic
from app.harness.personal.tool_args import ReadMemoryTopicArgs
from app.harness.tools import ToolContext


class _TopicDB:
    """One topic row, as read_topic selects it."""

    def __init__(self, row):
        self.row = row

    def q(self):
        return self

    async def fetchrow(self, _sql, *_args):
        return self.row


def _ctx(db) -> ToolContext:
    return ToolContext(
        user_id=str(uuid4()),
        company_id=None,
        conversation_id=str(uuid4()),
        job_id=str(uuid4()),
        tool_call_id="call-1",
        db=db,
        core=None,
    )


@pytest.mark.asyncio
async def test_read_memory_topic_wraps_the_body_as_data():
    db = _TopicDB({"slug": "career", "title": "이직 조건", "body": "본문은 길고 자세해요"})
    result = await _read_memory_topic(_ctx(db), ReadMemoryTopicArgs(slug="career"))
    assert result["slug"] == "career"
    assert result["title"] == "이직 조건"
    assert result["body"].startswith('<data source="memory_topic">')
    assert "본문은 길고 자세해요" in result["body"]


@pytest.mark.asyncio
async def test_read_memory_topic_missing_is_not_found():
    result = await _read_memory_topic(_ctx(_TopicDB(None)), ReadMemoryTopicArgs(slug="career"))
    assert result == {"error": "NOT_FOUND"}


class _NoTouchDB:
    """Any DB access at all fails the test: the refusal happens before the write path."""

    def q(self):
        raise AssertionError("over-long topic must be refused before touching the DB")


@pytest.mark.asyncio
async def test_over_long_topic_body_is_refused_and_nothing_is_written():
    body = "가" * 20_001
    result = await memory_topics.upsert_topic(
        _NoTouchDB(), uuid4(), "career", "이직 조건", body
    )
    assert result == {
        "saved": False,
        "status": "too_long",
        "reason": "TOO_LONG",
        "limit": 20_000,
        "length": 20_001,
        "hint": "핵심만 남겨 줄인 뒤 다시 저장해 주세요.",
    }
