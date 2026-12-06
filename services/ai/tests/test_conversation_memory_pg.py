"""Bot conversation memory on a migrated Postgres (CI job test-db sets BILLING_PG_URL).

A fake embedder stands in for the embed service: each text maps to a fixed vector, so the
dense ranking is known and no model is called.
"""

from __future__ import annotations

import os
from uuid import uuid4

import pytest

from app.harness.personal import conversation_memory as cm

asyncpg = pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")


class Embedder:
    model = "BAAI/bge-m3"

    def __init__(self):
        self.calls = 0

    async def embed(self, texts):
        self.calls += 1
        return [[1.0 if "백엔드" in text else 0.1] + [0.0] * 1023 for text in texts]


@pytest.fixture
async def db():
    from app.db import DB, _init_conn

    pool = await asyncpg.create_pool(URL, init=_init_conn, min_size=0, max_size=2)
    made: list = []
    try:
        yield DB(pool), made
    finally:
        await pool.execute("DELETE FROM users WHERE id = ANY($1::uuid[])", made)
        await pool.close()


async def person(db, made, *, consent: bool):
    user = uuid4()
    made.append(user)
    await db.q().execute(
        "INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1, 'test', $2, 'memory')",
        user,
        str(user),
    )
    await db.q().execute(
        "INSERT INTO user_consents (user_id, conversation_memory) VALUES ($1, $2)", user, consent
    )
    return user


async def thread(db, user, *, project: bool = False):
    conversation = uuid4()
    state = {"work_mode": "experience_blueprint"} if project else {}
    await db.q().execute(
        "INSERT INTO conversations (id, user_id, title, resume_state) VALUES ($1, $2, 't', $3::jsonb)",
        conversation,
        user,
        state,
    )
    return conversation


async def turn(db, embedder, user, conversation, asked, answered):
    message = uuid4()
    await db.q().execute(
        "INSERT INTO messages (id, user_id, conversation_id, role, text) VALUES ($1, $2, $3, 'ASSISTANT', $4)",
        message,
        user,
        conversation,
        answered,
    )
    return message, await cm.remember_turn(
        db, embedder, user, conversation, message, asked, answered
    )


async def test_recall_reads_only_this_users_other_threads(db):
    db, made = db
    embedder = Embedder()
    user = await person(db, made, consent=True)
    stranger = await person(db, made, consent=True)
    past, now = await thread(db, user), await thread(db, user)
    assert (await turn(db, embedder, user, past, "백엔드 공고 찾아줘", "세 곳을 찾았어요"))[1]
    assert (await turn(db, embedder, user, now, "백엔드 이력서", "지금 대화"))[1]
    other = await thread(db, stranger)
    assert (await turn(db, embedder, stranger, other, "백엔드 연봉 협상", "남의 대화"))[1]

    lines = await cm.recall(db, embedder, user, now, "백엔드 공고 다시 보여줘")
    assert lines == ["사용자: 백엔드 공고 찾아줘\nBot: 세 곳을 찾았어요"]
    # Another user's thread is never a match, also when the caller names it as the current one.
    assert all("남의" not in line for line in await cm.recall(db, embedder, user, other, "백엔드"))
    # A thread that is not the user's stores nothing.
    assert not (await turn(db, embedder, user, other, "백엔드", "남의 스레드"))[1]


async def test_opted_out_user_stores_and_recalls_nothing_and_sends_nothing_to_embed(db):
    db, made = db
    embedder = Embedder()
    user = await person(db, made, consent=False)
    past, now = await thread(db, user), await thread(db, user)
    assert not (await turn(db, embedder, user, past, "백엔드 공고", "답"))[1]
    assert await cm.recall(db, embedder, user, now, "백엔드") == []
    assert embedder.calls == 0
    assert (
        await db.q().fetchval("SELECT count(*) FROM conversation_memories WHERE user_id = $1", user)
        == 0
    )


async def test_project_threads_recall_project_turns_only_and_deleting_a_message_forgets_it(db):
    db, made = db
    embedder = Embedder()
    user = await person(db, made, consent=True)
    chat, plan, now = (
        await thread(db, user),
        await thread(db, user, project=True),
        await thread(db, user, project=True),
    )
    await turn(db, embedder, user, chat, "백엔드 공고", "채팅 답")
    message, saved = await turn(db, embedder, user, plan, "백엔드 캐시 프로젝트", "기획서 답")
    assert saved
    assert await cm.recall(db, embedder, user, now, "백엔드", project=True) == [
        "사용자: 백엔드 캐시 프로젝트\nBot: 기획서 답"
    ]
    assert len(await cm.recall(db, embedder, user, now, "백엔드")) == 2
    await db.q().execute("DELETE FROM messages WHERE id = $1", message)
    assert await cm.recall(db, embedder, user, now, "백엔드", project=True) == []
