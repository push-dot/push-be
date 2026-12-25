from uuid import uuid4

import pytest

from app.harness.personal import memories

USER = uuid4()


class FakeDb:
    """Just enough of the DB for the remember insert path."""

    def __init__(self):
        self.inserted = None

    def q(self):
        return self

    async def do(self, work):
        return await work()

    async def fetch(self, sql, *args):
        return []

    async def fetchval(self, sql, *args):
        return "user_consents" in sql

    async def fetchrow(self, sql, *args):
        return None

    async def execute(self, sql, *args):
        if sql.startswith("INSERT INTO user_memories"):
            self.inserted = args


@pytest.mark.asyncio
async def test_remember_records_the_source_user_message():
    db = FakeDb()
    message_id = uuid4()
    result = await memories.remember(db, USER, "원격 근무를 원해요", source_message_id=message_id)
    assert result["saved"] is True
    assert db.inserted is not None
    assert db.inserted[-1] == message_id


@pytest.mark.asyncio
async def test_remember_without_a_source_message_inserts_null():
    db = FakeDb()
    result = await memories.remember(db, USER, "원격 근무를 원해요")
    assert result["saved"] is True
    assert db.inserted is not None
    assert db.inserted[-1] is None
