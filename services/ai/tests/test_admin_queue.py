import json
import os
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient

from app.queue.alerts import Alerts, redis_conditions
from app.queue.dispatcher import Dispatcher, kick_app
from app.queue.notices import notice_payload
from app.queue.streams import StreamQueue
from tests import test_bot_tasks_pg as tasks_pg
from tests.queue_redis import GroupCheckedRedis as FakeRedis

NOW = datetime(2026, 10, 22, 12, 0, tzinfo=UTC)
db = tasks_pg.db
AUTH = {"authorization": "Bearer admin-secret"}
NOTICE_BODY = {
    "key": "terms-1.1",
    "title": "약관이 바뀌어요",
    "body": "{effectiveOn}부터 적용돼요",
    "url": "https://push.example/terms",
}


class FakeAdminDb:
    def __init__(self):
        self.retried = []
        self.cancelled = []
        self.access = []
        self.closed = 0

    async def log_admin_access(self, operator, method, path, status, detail):
        self.access.append({"operator": operator, "method": method, "path": path,
                            "status": status, "detail": detail})

    async def close(self):
        self.closed += 1

    async def reconcile_credits(self, now):
        return 0

    async def compact_finished(self, now):
        return 0

    async def expire_syncs(self, now):
        return 0

    async def expire_handovers(self, now):
        return 0

    async def sweep_orphan_checkpoints(self):
        return 0

    async def dead_jobs(self, status, limit):
        return [{"id": "j1", "type": "chat", "status": status, "error": {"message": "boom"},
                 "attempts": 4, "updatedAt": "2026-10-22T11:00:00Z"}]

    async def retry(self, job_id, now):
        self.retried.append(job_id)
        return True

    async def cancel(self, job_id, now):
        self.cancelled.append(job_id)
        return True

    async def type_stats(self, now):
        return {"chat": {"waitP50": 1.0, "waitP95": 2.0, "runP50": 3.0, "runP95": 4.0, "failRate": 0.0, "dead": 0}}

    async def neon_stats(self):
        return {"dbSizeBytes": 10, "ragNodes": 2}

    async def signup_stats(self, now):
        return []

    async def open_billing_alerts(self):
        return 0

    async def pending_outbox(self):
        return []

    async def running_jobs(self):
        return []

    async def pending_jobs(self, now):
        return []


class FakeNoticeAdminDb(FakeAdminDb):
    def __init__(self):
        super().__init__()
        self.notices = {}
        self.english = 0

    async def notice_audience(self, user_ids, kind="notice"):
        return {"personal": 0, "employer": 0, "emails": 0, "devices": 0, "english": self.english}

    async def schedule_notice(self, parsed, notice, now):
        if parsed.key in self.notices:
            return None
        self.notices[parsed.key] = {
            "key": parsed.key, "title": notice.title, "body": notice.body, "target": notice.target,
            "effective_on": notice.effective_on, "user_ids": parsed.user_ids,
            "publish_at": parsed.publish_at, "revision": 1, "payload": notice_payload(parsed),
            "finished_at": None, "withdrawn_at": None,
        }
        return 1

    async def notice_row(self, key):
        return self.notices.get(key)

    async def patch_notice(self, key, revision, parsed, notice, now):
        row = self.notices.get(key)
        if row is None or row["revision"] != revision or row["finished_at"] is not None \
                or row["publish_at"] <= now:
            return None
        row.update({
            "title": notice.title, "body": notice.body, "target": notice.target,
            "effective_on": notice.effective_on, "user_ids": parsed.user_ids,
            "publish_at": parsed.publish_at, "payload": notice_payload(parsed),
        })
        row["revision"] += 1
        return row["revision"]

    async def withdraw_notice(self, key, now):
        row = self.notices.get(key)
        if row is None:
            return None
        if row["withdrawn_at"] is None:
            row["withdrawn_at"] = now
        return row


def client(redis, db=None, token="admin-secret", tokens=None):
    db = db or FakeAdminDb()

    async def open_db():
        return db

    dispatcher = Dispatcher(StreamQueue(redis), open_db, "kick", admin_token=token,
                            admin_tokens=tokens, now=lambda: NOW)
    return TestClient(kick_app(dispatcher)), db


def test_admin_requires_token():
    http, _ = client(FakeRedis(decode_responses=True))
    assert http.get("/admin/queue/stats").status_code == 401
    assert http.get("/admin/queue/stats", headers={"authorization": "Bearer wrong"}).status_code == 401
    unset, _ = client(FakeRedis(decode_responses=True), token="")
    assert unset.get("/admin/queue/stats", headers={"authorization": "Bearer "}).status_code == 401
    ok = http.get("/admin/jobs?status=DEAD", headers={"authorization": "Bearer admin-secret"})
    assert ok.status_code == 200
    assert ok.json()["data"][0]["status"] == "DEAD"


def test_each_operator_authorizes_and_is_logged_under_their_own_name():
    alice, bob = "a" * 32, "b" * 32
    http, db = client(FakeRedis(decode_responses=True), token="",
                      tokens={alice: "alice", bob: "bob"})
    job_id = str(uuid4())
    first = http.get("/admin/jobs?status=DEAD", headers={"authorization": f"Bearer {alice}"})
    second = http.post(f"/admin/jobs/{job_id}/cancel", headers={"authorization": f"Bearer {bob}"})
    assert (first.status_code, second.status_code) == (200, 200)
    assert [(row["operator"], row["method"], row["path"], row["status"]) for row in db.access] == [
        ("alice", "GET", "/admin/jobs", 200),
        ("bob", "POST", f"/admin/jobs/{job_id}/cancel", 200),
    ]
    assert db.access[1]["detail"] == {"jobId": job_id}


def test_admin_token_alone_is_the_owner_operator():
    http, db = client(FakeRedis(decode_responses=True))
    res = http.get("/admin/jobs?status=DEAD", headers={"authorization": "Bearer admin-secret"})
    assert res.status_code == 200
    assert db.access[-1]["operator"] == "owner"


def test_wrong_token_is_401_and_writes_no_access_row():
    http, db = client(FakeRedis(decode_responses=True))
    res = http.get("/admin/jobs?status=DEAD", headers={"authorization": "Bearer wrong"})
    assert res.status_code == 401
    assert db.access == []


def test_access_log_write_failure_does_not_change_the_response():
    class BrokenLog(FakeAdminDb):
        async def log_admin_access(self, operator, method, path, status, detail):
            raise RuntimeError("log store down")

    http, _ = client(FakeRedis(decode_responses=True), db=BrokenLog())
    res = http.get("/admin/jobs?status=DEAD", headers={"authorization": "Bearer admin-secret"})
    assert res.status_code == 200
    assert res.json()["data"][0]["status"] == "DEAD"


def test_bad_admin_tokens_entries_are_skipped():
    from app.workers.dispatcher_main import parse_admin_tokens

    good = "a" * 32
    also_good = "b" * 40
    raw = ",".join([
        f"alice:{good}",
        f"Bad:{'c' * 32}",
        "short:abc",
        "no-colon",
        f":{'d' * 32}",
        f"{'e' * 33}:{'e' * 32}",
        f"bob-1:{also_good}",
        "",
    ])
    assert parse_admin_tokens(raw) == {good: "alice", also_good: "bob-1"}


def test_stats_reports_oldest_age():
    redis = FakeRedis(decode_responses=True)
    http, _ = client(redis)
    two_minutes_ago = int((NOW - timedelta(seconds=150)).timestamp() * 1000)
    import asyncio

    async def seed():
        await redis.xadd("q:chat", {"jobId": str(uuid4())}, id=f"{two_minutes_ago}-0")
        await redis.xadd("q:chat", {"jobId": str(uuid4())}, id=f"{two_minutes_ago + 1000}-0")

    asyncio.run(seed())
    body = http.get("/admin/queue/stats", headers={"authorization": "Bearer admin-secret"}).json()["data"]
    assert body["streams"]["q:chat"] == {"length": 2, "oldestAgeSec": 150, "pending": 0}
    assert body["streams"]["q:notify"] == {"length": 0, "oldestAgeSec": 0, "pending": 0}
    assert body["types"]["chat"]["runP95"] == 4.0
    assert body["neon"] == {"dbSizeBytes": 10, "ragNodes": 2}
    assert body["signups"] == []


def test_pause_resume_and_cancel_endpoints():
    redis = FakeRedis(decode_responses=True)
    http, db = client(redis)
    auth = {"authorization": "Bearer admin-secret"}
    assert http.post("/admin/queues/q:chat/pause", headers=auth).status_code == 200
    import asyncio
    assert asyncio.run(StreamQueue(redis).paused("q:chat")) is True
    assert http.post("/admin/queues/q:chat/resume", headers=auth).status_code == 200
    assert asyncio.run(StreamQueue(redis).paused("q:chat")) is False
    assert http.post("/admin/queues/q:nope/pause", headers=auth).status_code == 404
    job_id = str(uuid4())
    assert http.post(f"/admin/jobs/{job_id}/cancel", headers=auth).status_code == 200
    assert [str(j) for j in db.cancelled] == [job_id]


def test_retry_short_of_credits_is_402():
    from app.queue.credits import ShortBalance

    class Short(FakeAdminDb):
        async def retry(self, job_id, now):
            raise ShortBalance()

    http, _ = client(FakeRedis(decode_responses=True), db=Short())
    res = http.post(f"/admin/jobs/{uuid4()}/retry", headers={"authorization": "Bearer admin-secret"})
    assert (res.status_code, res.json()["detail"]) == (402, "INSUFFICIENT_CREDITS")


def test_retry_while_the_owner_row_is_locked_is_503():
    class Busy(Exception):
        sqlstate = "55P03"

    class Locked(FakeAdminDb):
        async def retry(self, job_id, now):
            raise Busy("canceling statement due to lock timeout")

    http, _ = client(FakeRedis(decode_responses=True), db=Locked())
    res = http.post(f"/admin/jobs/{uuid4()}/retry", headers={"authorization": "Bearer admin-secret"})
    assert (res.status_code, res.json()["detail"]) == (503, "BILLING_BUSY")


def test_a_scheduled_notice_answers_202_and_is_audited():
    http, db = client(FakeRedis(decode_responses=True), db=FakeNoticeAdminDb())
    res = http.post("/admin/notices", headers=AUTH,
                    json={**NOTICE_BODY, "publishAt": "2026-10-22T13:00:00Z"})
    assert res.status_code == 202
    assert res.json()["data"] == {
        "key": "terms-1.1", "publishAt": "2026-10-22T13:00:00Z",
        "effectiveOn": "2026-11-21", "revision": 1,
    }
    assert db.access[-1]["detail"] == {"key": "terms-1.1", "action": "schedule", "revision": 1}


def test_patch_checks_the_revision_and_withdraw_is_idempotent():
    http, db = client(FakeRedis(decode_responses=True), db=FakeNoticeAdminDb())
    assert http.post("/admin/notices", headers=AUTH,
                     json={**NOTICE_BODY, "publishAt": "2026-10-22T13:00:00Z"}).status_code == 202

    stale = http.patch("/admin/notices/terms-1.1", headers=AUTH,
                       json={"revision": 7, "title": "새 제목"})
    assert stale.status_code == 409 and stale.json()["detail"] == "REVISION_CONFLICT"

    patched = http.patch("/admin/notices/terms-1.1", headers=AUTH,
                         json={"revision": 1, "title": "새 제목"})
    assert patched.status_code == 200
    assert patched.json()["data"]["revision"] == 2
    assert db.access[-1]["detail"] == {"key": "terms-1.1", "action": "patch", "revision": 2}

    first = http.post("/admin/notices/terms-1.1/withdraw", headers=AUTH)
    assert first.status_code == 200
    withdrawn_at = first.json()["data"]["withdrawnAt"]
    again = http.post("/admin/notices/terms-1.1/withdraw", headers=AUTH)
    assert again.status_code == 200 and again.json()["data"]["withdrawnAt"] == withdrawn_at
    assert db.access[-1]["detail"] == {"key": "terms-1.1", "action": "withdraw", "revision": 2}

    db.notices["terms-1.1"]["finished_at"] = NOW
    sent = http.patch("/admin/notices/terms-1.1", headers=AUTH, json={"revision": 2, "title": "또"})
    assert sent.status_code == 409 and sent.json()["detail"] == "ALREADY_SENT"


def test_schedule_patch_and_withdraw_need_the_admin_token():
    http, _ = client(FakeRedis(decode_responses=True), db=FakeNoticeAdminDb())
    assert http.patch("/admin/notices/terms-1.1", json={"revision": 1}).status_code == 401
    assert http.post("/admin/notices/terms-1.1/withdraw").status_code == 401


class Sent:
    def __init__(self, discord_ok=True):
        self.discord = []
        self.email = []
        self.discord_ok = discord_ok

    def transport(self):
        def handler(request):
            if "discord" in str(request.url):
                self.discord.append(json.loads(request.content))
                return httpx.Response(204 if self.discord_ok else 500)
            self.email.append(json.loads(request.content))
            return httpx.Response(200, json={"id": "e"})
        return httpx.MockTransport(handler)


def alerts(sent, client_):
    return Alerts(client_, discord_url="https://discord.example/api/webhooks/x",
                  resend_key="re_test", email_from="alerts@push.example", email_to="ops@push.example")


@pytest.mark.asyncio
async def test_open_billing_alerts_fire_until_resolved():
    from types import SimpleNamespace

    from app.queue.admin import AdminJobs
    from app.queue.alerts import db_conditions

    class Conn:
        async def fetchval(self, sql, *args):
            assert "FROM billing_alerts WHERE resolved_at IS NULL" in sql
            return 2

    assert await AdminJobs(Conn()).open_billing_alerts() == 2
    stats = SimpleNamespace(requeued=0)
    neon = {"dbSizeBytes": 0}
    firing, detail = db_conditions(stats, neon, 2)["billing_alert"]
    assert firing and detail.startswith("2 open rows in billing_alerts")
    assert db_conditions(stats, neon, 0)["billing_alert"][0] is False


@pytest.mark.asyncio
async def test_open_billing_alerts_is_zero_before_the_table_exists():
    from app.queue.admin import AdminJobs

    class PgError(Exception):
        def __init__(self, sqlstate):
            super().__init__(sqlstate)
            self.sqlstate = sqlstate

    class Conn:
        def __init__(self, sqlstate):
            self.sqlstate = sqlstate

        async def fetchval(self, sql, *args):
            raise PgError(self.sqlstate)

    assert await AdminJobs(Conn("42P01")).open_billing_alerts() == 0
    with pytest.raises(PgError):
        await AdminJobs(Conn("08003")).open_billing_alerts()


@pytest.mark.asyncio
async def test_alert_debounces_30_minutes_and_sends_recovery():
    sent = Sent()
    async with httpx.AsyncClient(transport=sent.transport()) as http:
        box = alerts(sent, http)
        firing = {"queue_wait": (True, "q:chat 180s")}
        await box.evaluate(firing, NOW)
        await box.evaluate(firing, NOW + timedelta(minutes=10))
        await box.evaluate(firing, NOW + timedelta(minutes=29))
        assert len(sent.discord) == 1
        await box.evaluate(firing, NOW + timedelta(minutes=31))
        assert len(sent.discord) == 2
        await box.evaluate({"queue_wait": (False, "q:chat 0s")}, NOW + timedelta(minutes=32))
        await box.evaluate({"queue_wait": (False, "q:chat 0s")}, NOW + timedelta(minutes=33))
    assert len(sent.discord) == 3
    assert sent.discord[0]["embeds"][0]["title"].startswith("[경보]")
    assert sent.discord[2]["embeds"][0]["title"].startswith("[복구]")
    assert len(sent.email) == 3  # every channel gets every alert


@pytest.mark.asyncio
async def test_alert_state_in_redis_survives_a_restart():
    from tests.queue_redis import GroupCheckedRedis as FakeRedis
    redis = FakeRedis(decode_responses=True)
    sent = Sent()
    firing = {"queue_wait": (True, "q:chat 180s")}
    async with httpx.AsyncClient(transport=sent.transport()) as http:
        await alerts(sent, http).evaluate(firing, NOW, redis=redis)
        assert await redis.get("alert:queue_wait") == NOW.isoformat()
        restarted = alerts(sent, http)
        await restarted.evaluate(firing, NOW + timedelta(minutes=10), redis=redis)
        assert len(sent.discord) == 1
        await restarted.evaluate({"queue_wait": (False, "q:chat 0s")}, NOW + timedelta(minutes=11), redis=redis)
    assert len(sent.discord) == 2
    assert sent.discord[1]["embeds"][0]["title"].startswith("[복구]")
    assert await redis.get("alert:queue_wait") is None


@pytest.mark.asyncio
async def test_alert_keys_expire_and_a_firing_alert_keeps_its_key():
    from tests.queue_redis import GroupCheckedRedis as FakeRedis
    redis = FakeRedis(decode_responses=True)
    sent = Sent()
    firing = {"queue_wait": (True, "q:chat 180s")}
    async with httpx.AsyncClient(transport=sent.transport()) as http:
        box = alerts(sent, http)
        await box.evaluate(firing, NOW, redis=redis)
        assert 0 < await redis.ttl("alert:queue_wait") <= 24 * 3600
        await redis.expire("alert:queue_wait", 5)
        await box.evaluate(firing, NOW + timedelta(minutes=1), redis=redis)
    assert await redis.ttl("alert:queue_wait") > 3600
    assert len(sent.discord) == 1


@pytest.mark.asyncio
async def test_a_failed_discord_message_is_reported_by_mail():
    sent = Sent(discord_ok=False)
    async with httpx.AsyncClient(transport=sent.transport()) as http:
        await alerts(sent, http).evaluate({"dead_recent": (True, "3 dead in 10 min")}, NOW)
    subjects = [mail["subject"] for mail in sent.email]
    assert subjects == ["[경보] dead_recent", "[경보] alert_discord_failed"]
    assert sent.email[0]["to"] == ["ops@push.example"]


@pytest.mark.asyncio
async def test_redis_conditions_flag_wait_dead_and_stalled():
    redis = FakeRedis(decode_responses=True)
    queue = StreamQueue(redis)
    old = int((NOW - timedelta(seconds=300)).timestamp() * 1000)
    await redis.xadd("q:chat", {"jobId": str(uuid4())}, id=f"{old}-0")
    await redis.xadd("q:dead", {"jobId": str(uuid4()), "reason": "x"},
                     id=f"{int((NOW - timedelta(minutes=5)).timestamp() * 1000)}-0")
    found = await redis_conditions(queue, NOW)
    assert found["queue_wait"][0] is True
    assert found["dead_recent"][0] is True
    calm = await redis_conditions(StreamQueue(FakeRedis(decode_responses=True)), NOW)
    assert all(firing is False for firing, _ in calm.values())


@pytest.mark.asyncio
async def test_retry_dead_job_requeues_and_reserves_again():
    url = os.environ.get("RAG_PG_URL")
    if not url:
        pytest.skip("RAG_PG_URL not set")
    asyncpg = pytest.importorskip("asyncpg")
    from app.queue.admin import AdminJobs

    conn = await asyncpg.connect(url)
    user, job = uuid4(), uuid4()
    try:
        await conn.execute(
            "INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1, 'email', $2, 'a')",
            user, str(user))
        await conn.execute(
            "INSERT INTO ai_jobs (id, type, queue, user_id, status, attempts, max_attempts, payload, error) "
            "VALUES ($1, 'fit', 'q:document', $2, 'DEAD', 3, 3, '{}', '{\"message\": \"boom\"}')", job, user)
        await conn.execute(
            "INSERT INTO credit_reservations (job_id, user_id, amount_micro, status) VALUES ($1, $2, 500, 'RELEASED')",
            job, user)
        # retry holds the 500 again only when the balance covers it.
        await conn.execute(
            "INSERT INTO billing_ledger (id, user_id, type, amount_micro_credits, balance_after, reference_id) "
            "VALUES ($1, $2, 'PURCHASE', 500, 500, 'grant')", uuid4(), user)
        admin = AdminJobs(conn)
        assert await admin.retry(job, NOW) is True
        row = await conn.fetchrow("SELECT status, attempts, error FROM ai_jobs WHERE id = $1", job)
        assert (row["status"], row["attempts"], row["error"]) == ("QUEUED", 0, None)
        assert await conn.fetchval("SELECT status FROM credit_reservations WHERE job_id = $1", job) == "RESERVED"
        assert await conn.fetchval("SELECT count(*) FROM outbox WHERE job_id = $1 AND dispatched_at IS NULL", job) == 1
        assert await admin.retry(job, NOW) is False
        assert await admin.cancel(job, NOW) is True
        assert await conn.fetchval("SELECT status FROM credit_reservations WHERE job_id = $1", job) == "RELEASED"
        dead = await admin.dead_jobs("CANCELLED", 10)
        assert [d["id"] for d in dead] == [str(job)]
    finally:
        await conn.execute("DELETE FROM billing_ledger WHERE user_id = $1", user)
        await conn.execute("DELETE FROM users WHERE id = $1", user)
        await conn.close()


@pytest.mark.asyncio
async def test_retention_deletes_only_finished_rows_older_than_30_days():
    url = os.environ.get("RAG_PG_URL")
    if not url:
        pytest.skip("RAG_PG_URL not set")
    asyncpg = pytest.importorskip("asyncpg")
    from app.queue.admin import AdminJobs

    conn = await asyncpg.connect(url)
    user = uuid4()
    old = NOW - timedelta(days=31)
    fresh = NOW - timedelta(days=29)
    rows = {
        "old_done": ("DONE", old), "old_dead": ("DEAD", old), "old_running": ("RUNNING", old),
        "old_queued": ("QUEUED", old), "fresh_done": ("DONE", fresh),
    }
    ids = {name: uuid4() for name in rows}
    try:
        await conn.execute(
            "INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1, 'email', $2, 'a')",
            user, str(user))
        for name, (status, at) in rows.items():
            await conn.execute(
                "INSERT INTO ai_jobs (id, type, queue, user_id, status, max_attempts, payload, created_at, updated_at) "
                "VALUES ($1, 'chat', 'q:chat', $2, $3, 3, '{}', $4, $4)", ids[name], user, status, at)
            await conn.execute("INSERT INTO outbox (job_id, queue, created_at, dispatched_at) VALUES ($1, 'q:chat', $2, $2)", ids[name], at)
            await conn.execute("INSERT INTO chat_events (job_id, type, payload) VALUES ($1, 'status', '{}')", ids[name])
        await conn.execute(
            "INSERT INTO ai_usage (id, user_id, provider, model, managed, input_tokens, output_tokens, status, job_id, created_at) "
            "VALUES ($1, $2, 'OPENAI', 'm', true, 1, 1, 'SETTLED', $3, $4)", uuid4(), user, ids["old_done"], old)
        deleted = await AdminJobs(conn).purge_finished(NOW)
        left = {r["id"] for r in await conn.fetch("SELECT id FROM ai_jobs WHERE user_id = $1", user)}
        assert deleted == 2
        assert left == {ids["old_running"], ids["old_queued"], ids["fresh_done"]}
        assert await conn.fetchval("SELECT count(*) FROM chat_events WHERE job_id = ANY($1::uuid[])", [ids["old_done"], ids["old_dead"]]) == 0
        assert await conn.fetchval("SELECT count(*) FROM ai_usage WHERE user_id = $1 AND job_id IS NULL", user) == 1
    finally:
        await conn.execute("DELETE FROM users WHERE id = $1", user)
        await conn.close()


async def test_maintenance_sweep_expires_old_approval_cards():
    class Conn:
        def __init__(self):
            self.sql = []

        async def execute(self, sql, *args):
            self.sql.append((sql, args))
            return "UPDATE 1"

    from app.queue.admin import AdminJobs
    conn = Conn()
    await AdminJobs(conn).expire_approvals(NOW)
    sql, args = conn.sql[0]
    assert "SET status = 'EXPIRED'" in sql and "status = 'PENDING'" in sql and "expires_at < $1" in sql
    assert args == (NOW,)

    db = FakeAdminDb()
    expired = []

    async def expire(now):
        expired.append(now)

    async def purge(now):
        return 0

    db.expire_approvals = expire
    db.purge_finished = purge

    async def open_db():
        return db

    dispatcher = Dispatcher(StreamQueue(FakeRedis(decode_responses=True)), open_db, "kick", now=lambda: NOW)
    await dispatcher.run_once(NOW)
    assert expired == []
    await dispatcher.run_once(NOW, maintain=True)
    assert expired == [NOW]


async def _card_row(db, user, status, *, age=timedelta(), tool="forget_memory", args=None):
    card = uuid4()
    await db.q().execute(
        "INSERT INTO approvals (id, user_id, kind, target_id, payload_hash, status, tool_name, "
        "tool_args, created_at, updated_at) "
        "VALUES ($1, $2, 'TOOL_ACTION', $1, 'h', $3, $4, $5, $6, $6)",
        card, user, status, tool,
        {"memory_id": "m", "memory_hash": "x"} if args is None else args, NOW - age)
    return card


async def _swept(db):
    from app.queue.admin import AdminJobs

    await AdminJobs(db.q()).expire_approvals(NOW)
    rows = await db.q().fetch(
        "SELECT id, status, tool_args, updated_at, revision, approval_retryable(a) AS retryable "
        "FROM approvals a")
    return {row["id"]: tuple(row.values())[1:] for row in rows}


@tasks_pg.pytestmark
async def test_the_sweep_takes_the_hash_from_ended_forget_cards(db):
    user = await tasks_pg.person(db)
    hour = timedelta(hours=1)
    ended = [await _card_row(db, user, status)
             for status in ("REJECTED", "SUPERSEDED", "EXPIRED", "DENIED")]
    ran = [await _card_row(db, user, status, age=2 * hour) for status in ("APPROVED", "CONSUMED")]
    waiting = [
        await _card_row(db, user, "PENDING"),
        await _card_row(db, user, "PENDING", age=timedelta(days=6)),
        await _card_row(db, user, "APPROVED", age=timedelta(minutes=1)),
        await _card_row(db, user, "CONSUMED", age=timedelta(minutes=1)),
    ]
    old = await _card_row(db, user, "PENDING", age=timedelta(days=8))
    other = await _card_row(db, user, "REJECTED", tool="remember")
    text = await _card_row(db, user, "REJECTED", args="memory_hash")

    after = await _swept(db)

    for card in [*ended, *ran, old]:
        assert after[card][1] == {"memory_id": "m"}
    for card in [*waiting, other]:
        assert after[card][1] == {"memory_id": "m", "memory_hash": "x"}
    assert after[text][1] == "memory_hash"
    # Dropping the hash is not an answer to the card: its time and revision stay.
    assert [after[card][2:4] for card in ran] == [(NOW - 2 * hour, 1)] * 2
    assert [after[card][0] for card in waiting] == ["PENDING", "PENDING", "APPROVED", "CONSUMED"]
    assert (after[old][0], after[old][2]) == ("EXPIRED", NOW)
    # No expires_at, so an expired forget card cannot be asked again.
    assert after[old][4] is False
    assert await _swept(db) == after
