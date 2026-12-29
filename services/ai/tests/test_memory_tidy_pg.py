"""O-45/O-47/O-48/O-50: the nightly memory tidy on a migrated Postgres."""

from __future__ import annotations

import json
import os
from datetime import timedelta
from uuid import uuid4

import pytest

from app.clock import utcnow
from app.framework.provider_failure import ProviderHttpError
from app.harness.personal import memories, memory_tidy

pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")


async def person(tx_db, locale="ko"):
    user = uuid4()
    await tx_db.q().execute(
        "INSERT INTO users (id, provider, provider_subject, display_name, locale) "
        "VALUES ($1, 'test', $2, 'tidy', $3)",
        user,
        str(user),
        locale,
    )
    await tx_db.q().execute(
        "INSERT INTO user_consents (user_id, conversation_memory, ai_transfer_version, ai_transfer_at) "
        "VALUES ($1, true, '1.0', now())", user
    )
    return user


async def company_bot(tx_db, user, name="A"):
    bot = uuid4()
    await tx_db.q().execute(
        "INSERT INTO bots (id, user_id, kind, company_name, display_name) "
        "VALUES ($1, $2, 'company', $3, $4)",
        bot,
        user,
        name,
        f"{name} Bot",
    )
    return bot


async def test_the_brief_has_memories_and_events_but_no_conversation_text(tx_db):
    user = await person(tx_db)
    bot = await company_bot(tx_db, user)
    conversation = uuid4()
    await tx_db.q().execute(
        "INSERT INTO conversations (id, user_id, title) VALUES ($1, $2, '비밀 대화')",
        conversation,
        user,
    )
    await tx_db.q().execute(
        "INSERT INTO messages (id, user_id, conversation_id, role, text) "
        "VALUES ($1, $2, $3, 'USER', '대화 원문은 절대 들어가면 안 돼요')",
        uuid4(),
        user,
        conversation,
    )
    await memories.remember(tx_db, user, "원격 근무를 원해요", bot_id=bot)
    brief = await memory_tidy.tidy_brief(tx_db, user)
    assert set(brief) == {"memories", "events"}
    blob = json.dumps(brief, ensure_ascii=False)
    assert "원격 근무를 원해요" in blob
    assert "대화 원문은 절대 들어가면 안 돼요" not in blob
    assert "비밀 대화" not in blob


async def test_merge_and_archive_apply_and_keep_rows_as_archive(tx_db):
    user = await person(tx_db)
    bot = await company_bot(tx_db, user)
    first = await memories.remember(tx_db, user, "토스에서 일하고 싶어요", bot_id=bot)
    second = await memories.remember(tx_db, user, "토스 복지 좋아요", bot_id=bot)
    third = await memories.remember(tx_db, user, "연봉은 6천 이상", bot_id=bot)

    async def propose(_brief):
        return {
            "operations": [
                {
                    "op": "merge",
                    "ids": [first["memory_id"], second["memory_id"]],
                    "text": "토스에서 일하고 싶어요",
                },
                {"op": "archive", "ids": [third["memory_id"]]},
            ]
        }

    result = await memory_tidy.run_for_user(tx_db, user, propose=propose)
    assert result == {"status": "ok", "applied": 2}
    rows = await tx_db.q().fetch(
        "SELECT id, text, archived_at FROM user_memories WHERE user_id = $1 ORDER BY text",
        user,
    )
    assert len(rows) == 3, "tidy archives instead of deleting"
    by_id = {str(row["id"]): row for row in rows}
    assert by_id[first["memory_id"]]["text"] == "토스에서 일하고 싶어요"
    assert by_id[first["memory_id"]]["archived_at"] is None
    assert by_id[second["memory_id"]]["archived_at"] is not None
    assert by_id[third["memory_id"]]["archived_at"] is not None
    kinds = await tx_db.q().fetch(
        "SELECT kind FROM user_memory_events WHERE user_id = $1 ORDER BY id", user
    )
    assert [row["kind"] for row in kinds].count("archived") == 2


async def test_move_topic_writes_the_topic_and_archives_sources(tx_db):
    user = await person(tx_db)
    bot = await company_bot(tx_db, user)
    first = await memories.remember(tx_db, user, "이직할 때 원격은 필수", bot_id=bot)
    second = await memories.remember(tx_db, user, "연봉은 6천 이상", bot_id=bot)

    async def propose(_brief):
        return {
            "operations": [
                {
                    "op": "move_topic",
                    "ids": [first["memory_id"], second["memory_id"]],
                    "topic": {
                        "slug": "career",
                        "title": "이직 조건",
                        "body": "원격 필수, 연봉 6천",
                    },
                }
            ]
        }

    result = await memory_tidy.run_for_user(tx_db, user, propose=propose)
    assert result == {"status": "ok", "applied": 1}
    topic = await tx_db.q().fetchrow(
        "SELECT title, body, bot_id FROM user_memory_topics WHERE user_id = $1 AND slug = 'career'",
        user,
    )
    assert topic is not None
    assert topic["title"] == "이직 조건" and topic["body"] == "원격 필수, 연봉 6천"
    assert str(topic["bot_id"]) == str(bot)
    active = await tx_db.q().fetchval(
        "SELECT count(*) FROM user_memories WHERE user_id = $1 AND archived_at IS NULL", user
    )
    assert active == 0


async def test_a_concurrent_edit_discards_the_whole_batch(tx_db):
    user = await person(tx_db)
    bot = await company_bot(tx_db, user)
    first = await memories.remember(tx_db, user, "원격 근무를 원해요", bot_id=bot)
    second = await memories.remember(tx_db, user, "연봉은 6천 이상", bot_id=bot)

    async def propose(_brief):
        await tx_db.q().execute(
            "UPDATE user_memories SET text = '사용자가 고침', "
            "updated_at = now() + interval '1 second' WHERE id = $1",
            first["memory_id"],
        )
        return {"operations": [{"op": "archive", "ids": [first["memory_id"], second["memory_id"]]}]}

    result = await memory_tidy.run_for_user(tx_db, user, propose=propose)
    assert result == {"status": "conflict", "applied": 0}
    archived = await tx_db.q().fetchval(
        "SELECT count(*) FROM user_memories WHERE user_id = $1 AND archived_at IS NOT NULL", user
    )
    assert archived == 0


async def test_three_bad_outputs_disable_tidy_and_leave_a_notice(tx_db):
    user = await person(tx_db)
    bot = await company_bot(tx_db, user)
    rule = await memories.remember(
        tx_db, user, "이직 제안은 항상 먼저 물어봐", bot_id=bot, kind="rule", pinned=True
    )

    async def propose(_brief):
        return {"operations": [{"op": "archive", "ids": [rule["memory_id"]]}]}

    first = await memory_tidy.run_for_user(tx_db, user, propose=propose)
    second = await memory_tidy.run_for_user(tx_db, user, propose=propose)
    third = await memory_tidy.run_for_user(tx_db, user, propose=propose)
    assert (first["status"], second["status"], third["status"]) == ("failed", "failed", "disabled")
    state = await tx_db.q().fetchrow(
        "SELECT failure_count, disabled_at FROM memory_tidy_state WHERE user_id = $1", user
    )
    assert state["failure_count"] == 3 and state["disabled_at"] is not None
    notice = await tx_db.q().fetchrow(
        "SELECT type, title FROM notifications WHERE user_id = $1", user)
    assert notice is not None and notice["type"] == "NOTICE"
    still = await tx_db.q().fetchrow(
        "SELECT archived_at, pinned, kind FROM user_memories WHERE id = $1", rule["memory_id"]
    )
    assert still["archived_at"] is None and still["pinned"] is True


async def test_three_bad_outputs_tell_an_english_account_in_english(tx_db):
    user = await person(tx_db, "en")
    bot = await company_bot(tx_db, user)
    rule = await memories.remember(
        tx_db, user, "이직 제안은 항상 먼저 물어봐", bot_id=bot, kind="rule", pinned=True
    )

    async def propose(_brief):
        return {"operations": [{"op": "archive", "ids": [rule["memory_id"]]}]}

    third = None
    for _ in range(3):
        third = await memory_tidy.run_for_user(tx_db, user, propose=propose)
    assert third["status"] == "disabled"
    notice = await tx_db.q().fetchrow(
        "SELECT title, body FROM notifications WHERE user_id = $1", user
    )
    assert notice["title"] == "Memory cleanup is off"
    assert notice["body"] == (
        "The cleanup result couldn't be read three times in a row. "
        "Your memories stay as they are. Only the automatic cleanup is off."
    )


async def test_provider_5xx_does_not_count_as_a_bad_output(tx_db):
    user = await person(tx_db)
    bot = await company_bot(tx_db, user)
    await memories.remember(tx_db, user, "원격 근무를 원해요", bot_id=bot)

    async def broken(_brief):
        raise ProviderHttpError(503)

    result = await memory_tidy.run_for_user(tx_db, user, propose=broken)
    assert result == {"status": "retry_provider"}
    assert (
        await tx_db.q().fetchval("SELECT count(*) FROM memory_tidy_state WHERE user_id = $1", user)
        == 0
    )

    async def invalid(_brief):
        return {"operations": [{"op": "unknown", "ids": []}]}

    assert (await memory_tidy.run_for_user(tx_db, user, propose=invalid))["status"] == "failed"
    assert (
        await tx_db.q().fetchval(
            "SELECT failure_count FROM memory_tidy_state WHERE user_id = $1", user
        )
        == 1
    )


async def test_run_due_runs_a_user_once_per_day(tx_db):
    user = await person(tx_db)
    await memories.remember(tx_db, user, "원격 근무를 원해요")

    async def propose(_brief):
        return {"operations": []}

    now = utcnow()
    first = await memory_tidy.run_due(tx_db, propose_factory=lambda _uid: propose, now=now)
    assert first["users"] >= 1 and first["results"].get("ok", 0) >= 1
    ran_at = await tx_db.q().fetchval(
        "SELECT last_run_at FROM memory_tidy_state WHERE user_id = $1", user
    )
    assert ran_at is not None
    await memory_tidy.run_due(
        tx_db, propose_factory=lambda _uid: propose, now=now + timedelta(hours=1)
    )
    assert (
        await tx_db.q().fetchval(
            "SELECT last_run_at FROM memory_tidy_state WHERE user_id = $1", user)
        == ran_at
    )


@pytest.mark.parametrize("change", [
    "UPDATE user_consents SET conversation_memory = false WHERE user_id = $1",
    "UPDATE user_consents SET ai_transfer_version = NULL, ai_transfer_at = NULL WHERE user_id = $1",
    "UPDATE users SET deletion_requested_at = now() WHERE id = $1",
])
async def test_run_due_skips_a_user_who_opted_out_or_is_leaving(tx_db, change):
    user = await person(tx_db)
    await memories.remember(tx_db, user, "원격 근무를 원해요")
    await tx_db.q().execute(change, user)
    asked = []
    await memory_tidy.run_due(tx_db, propose_factory=lambda uid: asked.append(uid), now=utcnow())
    assert user not in asked


async def test_a_topic_over_its_limit_is_skipped_and_the_others_go_on(tx_db):
    user = await person(tx_db)
    bot = await company_bot(tx_db, user)
    kept = await memories.remember(tx_db, user, "원격 근무가 좋아요", bot_id=bot)
    moved = await memories.remember(tx_db, user, "연봉은 6천 이상", bot_id=bot)
    await tx_db.q().execute(
        "INSERT INTO user_memory_topics (id, user_id, bot_id, slug, title, body) "
        "VALUES ($1, $2, $3, 'full', '꽉 찬 주제', $4)",
        uuid4(), user, bot, "가" * 19_990,
    )

    async def propose(_brief):
        return {"operations": [
            {"op": "move_topic", "ids": [kept["memory_id"]],
             "topic": {"slug": "full", "title": "새 제목", "body": "나" * 10}},
            {"op": "move_topic", "ids": [moved["memory_id"]],
             "topic": {"slug": "money", "title": "연봉", "body": "6천 이상"}},
        ]}

    result = await memory_tidy.run_for_user(tx_db, user, propose=propose)

    assert result == {"status": "ok", "applied": 1}
    full = await tx_db.q().fetchrow(
        "SELECT title, body FROM user_memory_topics WHERE user_id = $1 AND slug = 'full'", user)
    assert (full["title"], full["body"]) == ("꽉 찬 주제", "가" * 19_990)
    rows = await tx_db.q().fetch(
        "SELECT id, archived_at FROM user_memories WHERE user_id = $1", user)
    archived = {str(row["id"]): row["archived_at"] is not None for row in rows}
    assert archived == {kept["memory_id"]: False, moved["memory_id"]: True}


async def test_a_topic_that_ends_at_its_limit_is_written(tx_db):
    user = await person(tx_db)
    bot = await company_bot(tx_db, user)
    note = await memories.remember(tx_db, user, "원격 근무가 좋아요", bot_id=bot)
    await tx_db.q().execute(
        "INSERT INTO user_memory_topics (id, user_id, bot_id, slug, title, body) "
        "VALUES ($1, $2, $3, 'full', '주제', $4)",
        uuid4(), user, bot, "가" * 19_989,
    )

    async def propose(_brief):
        return {"operations": [
            {"op": "move_topic", "ids": [note["memory_id"]],
             "topic": {"slug": "full", "title": "주제", "body": "나" * 10}},
        ]}

    result = await memory_tidy.run_for_user(tx_db, user, propose=propose)

    assert result == {"status": "ok", "applied": 1}
    assert await tx_db.q().fetchval(
        "SELECT char_length(body) FROM user_memory_topics WHERE user_id = $1", user) == 20_000
