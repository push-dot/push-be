from uuid import uuid4

import pytest

from app.harness.personal.tools import ReadMemoryTopicArgs, _read_memory_topic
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
