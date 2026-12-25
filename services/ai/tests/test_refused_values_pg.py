"""Text a model writes that the database would refuse, on a migrated Postgres (BILLING_PG_URL)."""

from __future__ import annotations

from types import SimpleNamespace
from uuid import uuid4

from app.harness.approval import remember_site
from app.harness.personal.suggestions import create_suggestion
from tests.test_memory_tidy_pg import company_bot, db, person, pytestmark

__all__ = ["db", "pytestmark"]


async def test_a_suggestion_with_a_blank_title_writes_nothing(db):
    user = await person(db)
    ctx = SimpleNamespace(db=db, user_id=user, bot_id=await company_bot(db, user))

    result = await create_suggestion(ctx, item_key="blank", title="   ")

    assert result["error"] == "TITLE_REQUIRED"
    assert await db.q().fetchval(
        "SELECT count(*) FROM bot_suggestions WHERE user_id = $1", user) == 0


async def test_a_host_no_name_can_have_is_not_remembered(db):
    user = await person(db)
    conversation, bot = uuid4(), await company_bot(db, user)
    await db.q().execute(
        "INSERT INTO conversations (id, user_id, title, bot_id) VALUES ($1, $2, 't', $3)",
        conversation, user, bot)

    await remember_site(db, conversation, "https://" + ("a" * 60 + ".") * 5 + "com/x")

    assert await db.q().fetchval(
        "SELECT count(*) FROM bot_site_grants WHERE bot_id = $1", bot) == 0
