"""GET /bots/{id}/transcript and the compaction of finished turns, on a migrated Postgres.

CI test-db sets BILLING_PG_URL; elsewhere these tests skip.
"""

import json
import os
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

import httpx
import pytest
from fastapi import FastAPI

from app.api.errors import domain_error_handler
from app.api.routers.bots import router
from app.domain import entities as ent
from app.domain.errors import DomainError
from app.infrastructure.store_chat_jobs import assistant_message_id, user_message_id
from app.queue.admin import AdminJobs
from tests.test_a2ui import _MULTI, _TOOL
from tests.test_bot_turn_pg import queued_turn, run_turn

asyncpg = pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")

NOW = datetime.now(UTC)


@pytest.fixture
async def db():
    from app.db import DB, _init_conn

    pool = await asyncpg.create_pool(URL, init=_init_conn, min_size=0, max_size=2)
    try:
        yield DB(pool)
    finally:
        await pool.close()


def client(db, user: UUID) -> httpx.AsyncClient:
    app = FastAPI()
    app.add_exception_handler(DomainError, domain_error_handler)
    app.include_router(router, prefix="/api/v1")

    class AsUser:
        def __init__(self, inner):
            self.inner = inner

        async def __call__(self, scope, receive, send):
            if scope["type"] == "http":
                scope.setdefault("state", {})["user"] = ent.User(id=user, display_name="Ada", created_at=NOW)
            await self.inner(scope, receive, send)

    app.add_middleware(AsUser)
    app.state.db = db
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


async def person(db) -> UUID:
    user = uuid4()
    await db.q().execute(
        "INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1, 'test', $2, 'transcript')",
        user, str(user))
    await db.q().execute(
        "INSERT INTO user_consents (user_id, ai_transfer_at, ai_transfer_version) "
        "VALUES ($1, now(), '1.0')", user)
    return user


async def bot_with_thread(db, user: UUID, kind: str = "company") -> tuple[UUID, UUID]:
    bot, thread = uuid4(), uuid4()
    await db.q().execute(
        "INSERT INTO bots (id, user_id, kind, company_name, display_name) VALUES ($1, $2, $3, $4, $5)",
        bot, user, kind, "" if kind == "push" else "모아페이", "Push Bot" if kind == "push" else "모아페이")
    await db.q().execute(
        "INSERT INTO conversations (id, user_id, title, bot_id) VALUES ($1, $2, 't', $3)", thread, user, bot)
    return bot, thread


async def turn(db, user, thread, status, at, rows, text=None, attachments=()) -> UUID:
    job = uuid4()
    await db.q().execute(
        "INSERT INTO ai_jobs (id, type, queue, user_id, status, max_attempts, payload, conversation_id, "
        "created_at, updated_at) VALUES ($1, 'chat', 'q:chat', $2, $3, 3, $4::jsonb, $5, $6, $6)",
        job, user, status, {"text": text or ""}, thread, at)
    for kind, body in rows:
        await db.q().execute(
            "INSERT INTO chat_events (job_id, type, payload, created_at) VALUES ($1, $2, $3::jsonb, $4)",
            job, kind, body, at)
    if text:
        await db.q().execute(
            "INSERT INTO messages (id, user_id, conversation_id, role, text, attachments, created_at) "
            "VALUES ($1, $2, $3, 'USER', $4, $5::jsonb, $6)",
            user_message_id(job), user, thread, text, list(attachments), at)
    return job


def reply(job, user, thread, text, at):
    return ("INSERT INTO messages (id, user_id, conversation_id, role, text, created_at) "
            "VALUES ($1, $2, $3, 'ASSISTANT', $4, $5)", assistant_message_id(job), user, thread, text, at)


ANSWERED = [
    ("status", {"text": "대기 중", "phase": "queued", "since": "x", "ahead": 0}),
    ("status", {"text": "생각 중", "phase": "thinking", "since": "x"}),
    ("token", {"text": "공고를 "}),
    ("status", {"text": "생각 중", "phase": "thinking", "since": "x"}),
    ("token", {"text": "볼게요"}),
    ("tool", {"name": "read_posting", "state": "ok", "summary": "공고 읽기", "tier": "READ"}),
    ("token", {"text": "다 읽었어요"}),
    ("done", {"operation": None}),
]


async def test_pages_newest_turn_first_and_each_turn_carries_its_messages(db):
    user = await person(db)
    try:
        bot, thread = await bot_with_thread(db, user)
        file = {"kind": "file", "id": str(uuid4()), "title": "김서준_이력서.pdf"}
        old = await turn(db, user, thread, "DONE", NOW - timedelta(hours=2), ANSWERED, "이력서 봐 줘", [file])
        await db.q().execute(*reply(old, user, thread, "공고를 볼게요다 읽었어요", NOW - timedelta(hours=2)))
        middle = await turn(db, user, thread, "DONE", NOW - timedelta(hours=1), ANSWERED, "고마워")
        newest = await turn(db, user, thread, "RUNNING", NOW, ANSWERED[:5], "하나 더")
        http = client(db, user)

        first = (await http.get(f"/api/v1/bots/{bot}/transcript?limit=2")).json()
        second = (await http.get(f"/api/v1/bots/{bot}/transcript?limit=2&cursor={first['page']['nextCursor']}")).json()

        assert [t["id"] for t in first["data"]] == [str(newest), str(middle)]
        assert first["page"]["hasMore"] is True
        assert [t["id"] for t in second["data"]] == [str(old)]
        assert second["page"] == {"nextCursor": None, "hasMore": False} and second["live"] is None
        done = second["data"][0]
        assert done["user"]["attachments"] == [file]
        assert done["assistant"]["text"] == "공고를 볼게요다 읽었어요" and done["assistant"]["sources"] == []
        assert [(e["type"], e.get("text")) for e in done["events"]] == [
            ("token", "공고를 볼게요"), ("tool", None), ("token", "다 읽었어요")]
        assert first["data"][1]["assistant"] is None
    finally:
        await db.q().execute("DELETE FROM users WHERE id = $1", user)


async def test_a_scan_carries_why_it_is_not_read_until_it_is(db):
    user = await person(db)
    try:
        bot, thread = await bot_with_thread(db, user)
        scan = uuid4()
        await db.q().execute(
            "INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, status, object_key, text_quality) "
            "VALUES ($1, $2, 'scan.pdf', 'application/pdf', 4, $3, 'p', 'STORED', 'k/' || $3, 'UNREADABLE')",
            scan, user, str(scan))
        file = {"kind": "file", "id": str(scan), "title": "scan.pdf"}
        await turn(db, user, thread, "DONE", NOW, ANSWERED, "이력서 봐 줘", [file])
        http = client(db, user)

        async def shown() -> dict:
            return (await http.get(f"/api/v1/bots/{bot}/transcript")).json()["data"][0]["user"]["attachments"][0]

        assert await shown() == {**file, "unreadReason": "AI_TRANSFER_UPDATE_REQUIRED"}
        await db.q().execute("UPDATE user_consents SET ai_transfer_version = '2.0' WHERE user_id = $1", user)
        assert (await shown())["unreadReason"] == "TRY_AGAIN"
        await db.q().execute(
            "UPDATE user_consents SET ai_transfer_version = NULL, ai_transfer_at = NULL WHERE user_id = $1", user)
        assert (await shown())["unreadReason"] == "CONSENT_REQUIRED"
        await db.q().execute("UPDATE sources SET ocr_text = '' WHERE id = $1", scan)
        assert (await shown())["unreadReason"] == "UNREADABLE_SOURCE"
        await db.q().execute("UPDATE sources SET ocr_text = '읽은 글', text_quality = 'READABLE' WHERE id = $1", scan)
        assert await shown() == file
    finally:
        await db.q().execute("DELETE FROM users WHERE id = $1", user)


async def test_a_running_turn_replays_its_status_and_names_the_seq_to_reattach_after(db):
    user = await person(db)
    try:
        _bot, thread = await bot_with_thread(db, user, "push")
        job = await turn(db, user, thread, "RUNNING", NOW, ANSWERED[:5], "하나 더")
        last = await db.q().fetchval("SELECT max(id) FROM chat_events WHERE job_id = $1", job)

        body = (await client(db, user).get("/api/v1/bots/push/transcript")).json()

        (running,) = body["data"]
        assert running["status"] == "RUNNING" and running["assistant"] is None
        assert [e["type"] for e in running["events"]] == ["status", "status", "status", "token"]
        assert body["live"] == {"turnId": str(job), "lastSeq": last}
        assert running["events"][-1]["seq"] == last
    finally:
        await db.q().execute("DELETE FROM users WHERE id = $1", user)


async def test_a_turn_the_real_runtime_wrote_reads_back_without_the_thread_id(db):
    attachments = [{"kind": "posting", "id": str(uuid4()), "title": "모아페이 · Backend"}]
    queued = await queued_turn(db, attachments)
    try:
        await run_turn(db, queued)
        bot = await db.q().fetchval("SELECT bot_id FROM conversations WHERE id = $1", queued.thread)
        stored = await db.q().fetchval("SELECT text FROM messages WHERE id = $1", assistant_message_id(queued.job))

        response = await client(db, queued.user).get(f"/api/v1/bots/{bot}/transcript")

        (only,) = response.json()["data"]
        assert only["user"]["attachments"] == attachments
        assert only["assistant"]["text"] == stored
        assert "done" not in [e["type"] for e in only["events"]]
        assert str(queued.thread) not in response.text
    finally:
        await db.q().execute("DELETE FROM users WHERE id = $1", queued.user)


async def test_an_unknown_bot_is_404_and_a_bot_without_a_thread_has_no_turns(db):
    user, other = await person(db), await person(db)
    try:
        bot, _ = await bot_with_thread(db, other)
        http = client(db, user)

        assert (await http.get(f"/api/v1/bots/{uuid4()}/transcript")).status_code == 404
        assert (await http.get(f"/api/v1/bots/{bot}/transcript")).status_code == 404
        assert (await http.get("/api/v1/bots/push/transcript")).json() == {
            "data": [], "page": {"nextCursor": None, "hasMore": False}, "live": None}
    finally:
        await db.q().execute("DELETE FROM users WHERE id = ANY($1::uuid[])", [user, other])


async def test_compaction_keeps_what_a_reopened_chat_shows_and_runs_once(db):
    user = await person(db)
    try:
        bot, thread = await bot_with_thread(db, user)
        web = uuid4()
        await db.q().execute("INSERT INTO conversations (id, user_id, title) VALUES ($1, $2, 'web')", web, user)
        tokens = [("status", {"text": "생각 중", "phase": "thinking", "since": "x"})]
        for i in range(200):
            tokens += [("token", {"text": f"{i},"}), ("status", {"text": "생각 중", "phase": "thinking", "since": "x"})]
        finished = await turn(db, user, thread, "DONE", NOW - timedelta(minutes=11), [*tokens, ("done", {})], "길게")
        fresh = await turn(db, user, thread, "DONE", NOW - timedelta(minutes=1), ANSWERED, "방금")
        web_job = await turn(db, user, web, "DONE", NOW - timedelta(minutes=11), ANSWERED, "웹")
        http = client(db, user)
        before = (await http.get(f"/api/v1/bots/{bot}/transcript")).json()
        count = "SELECT count(*) FROM chat_events WHERE job_id = $1 AND type = $2"
        rows = "SELECT id, type, payload::text FROM chat_events WHERE job_id = $1 ORDER BY id"

        async with db.pool.acquire() as conn:
            await AdminJobs(conn).compact_finished(NOW)
            once = await db.q().fetch(rows, finished)
            await AdminJobs(conn).compact_finished(NOW)

        assert await db.q().fetch(rows, finished) == once
        assert (await http.get(f"/api/v1/bots/{bot}/transcript")).json() == before
        assert await db.q().fetchval(count, finished, "token") == 1
        assert await db.q().fetchval(count, finished, "status") == 0
        text = await db.q().fetchval(
            "SELECT payload->>'text' FROM chat_events WHERE job_id = $1 AND type = 'token'", finished)
        assert text == "".join(f"{i}," for i in range(200))
        assert await db.q().fetchval(count, fresh, "status") == 3
        assert await db.q().fetchval(count, web_job, "status") == 3
    finally:
        await db.q().execute("DELETE FROM users WHERE id = $1", user)


async def test_a_card_replays_in_the_a2ui_version_the_request_names(db):
    user = await person(db)
    try:
        bot, thread = await bot_with_thread(db, user)
        rows = [("todo", {"id": "analyze", "items": [{"id": "a", "text": "공고 분석", "state": "now"}]}),
                ("done", {"operation": None})]
        await turn(db, user, thread, "DONE", NOW, rows, "분석해 줘")
        http = client(db, user)

        def versions(body):
            (event,) = body["data"][0]["events"]
            assert (event["type"], event["kind"]) == ("a2ui", "todo")
            return {message["version"] for message in event["messages"]}

        url = f"/api/v1/bots/{bot}/transcript"
        assert versions((await http.get(url)).json()) == {"v0.9.1"}
        assert versions((await http.get(url, headers={"A2UI-Version": "1.0"})).json()) == {"1.0"}
        assert versions((await http.get(url, headers={"A2UI-Version": "2.0"})).json()) == {"v0.9.1"}
    finally:
        await db.q().execute("DELETE FROM users WHERE id = $1", user)


async def card(db, user, thread, event, status="PENDING", option_id=None, expires_at=None) -> dict:
    """The card event with a fresh id, and its approvals row as the harness stores it."""
    event = {**event, "id": str(uuid4())}
    options = json.dumps(event["options"], ensure_ascii=False)
    await db.q().execute(
        "INSERT INTO approvals (id, user_id, kind, target_id, payload_hash, status, conversation_id, "
        "title, options, option_id, expires_at) VALUES ($1, $2, $3, $1, 'h', $4, $5, $6, $7::jsonb, $8, $9)",
        UUID(event["id"]), user, event.get("kind") or "TOOL_ACTION", status, thread, event["title"],
        options, option_id, expires_at)
    return event


async def test_a_card_replays_closed_with_what_the_approvals_row_says_was_picked(db):
    user = await person(db)
    try:
        bot, thread = await bot_with_thread(db, user)
        answered = await card(db, user, thread, _TOOL, "APPROVED", "approve")
        several = await card(db, user, thread, _MULTI, "APPROVED", "resume")
        expired = await card(db, user, thread, _TOOL, expires_at=NOW - timedelta(minutes=1))
        pending = await card(db, user, thread, _MULTI)
        rows = [("approval", answered), ("choice", several), ("approval", expired), ("choice", pending),
                ("done", {"operation": None})]
        await turn(db, user, thread, "DONE", NOW - timedelta(minutes=2), rows, "카드 보여 줘")
        # The run that answered `several` stores every picked id on its resume.
        resume = {"text": "", "resume": {"approvalId": several["id"], "optionId": "resume",
                                         "optionIds": ["resume", "portfolio"]}}
        await db.q().execute(
            "INSERT INTO ai_jobs (id, type, queue, user_id, status, max_attempts, payload, conversation_id, "
            "created_at, updated_at) VALUES ($1, 'chat', 'q:chat', $2, 'DONE', 3, $3::jsonb, $4, $5, $5)",
            uuid4(), user, resume, thread, NOW - timedelta(minutes=1))

        body = (await client(db, user).get(f"/api/v1/bots/{bot}/transcript")).json()

        events = next(t["events"] for t in body["data"] if t["user"] and t["user"]["text"] == "카드 보여 줘")
        assert [(e["type"], e["kind"], e["surfaceId"]) for e in events] == [
            ("a2ui", kind, event["id"]) for kind, event in rows[:4]]
        states = [e["messages"][2]["updateDataModel"]["value"] for e in events]
        assert [(state["open"], state["picked"]) for state in states] == [
            (False, ["approve"]),
            (False, ["resume", "portfolio"]),
            (False, []),
            (True, []),
        ]
    finally:
        await db.q().execute("DELETE FROM users WHERE id = $1", user)
