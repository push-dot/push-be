from __future__ import annotations

import json
import time
from dataclasses import replace
from datetime import datetime, timedelta
from typing import TYPE_CHECKING, Any
from uuid import UUID

from app.domain.chat_turns import compaction
from app.domain.ui_text import english_text
from app.queue.credits import ShortBalance, available_micro, lock_owner, release_job, unless_busy
from app.queue.notices import DUE_NOTICE_BATCH, notice_payload

if TYPE_CHECKING:
    from app.queue.notices import Notice

RETENTION = timedelta(days=30)
STATS_WINDOW = timedelta(hours=24)
# A stream attached to a job closes at its terminal event, so after this no reader is between two
# token rows when they merge.
COMPACT_AFTER = timedelta(minutes=10)
COMPACT_BATCH = 200
# Orphan threads erased per maintenance pass (SWEEP_S, 1 hour). An orphan is a thread whose run
# wrote checkpoints after the thread was deleted. While fewer than this many wait, each goes in the
# first pass after its run ends, and a run ends within its deadline (JOB_DEADLINE_CHAT_S).
CHECKPOINT_SWEEP_BATCH = 500

# Statuses are literal so the planner can use ai_jobs_finished_uncompacted_idx (0057).
# A bot's turns are its chat history: they stay until the bot is deleted or its chat is cleared, which
# cascade from the thread. Only bot turns are compacted, so a compacted job is one of them. Notify jobs
# of a bot thread and every other job keep the 30-day rule.
PURGE_PART = 5000
PURGE_SECONDS = 30
# One part per statement, so that no run holds its locks for long. FOR UPDATE reads each row again as it is now:
# a job that an admin retries meanwhile is not deleted.
_PURGE_FINISHED = (
    "DELETE FROM ai_jobs WHERE id IN (SELECT j.id FROM ai_jobs j WHERE j.status IN ('DONE', 'FAILED', 'DEAD', 'CANCELLED') "
    "AND NOT (j.checkpoint ? 'compacted') AND j.updated_at < $1 "
    "AND NOT (j.type = 'chat' AND EXISTS (SELECT 1 FROM conversations c "
    "WHERE c.id = j.conversation_id AND c.bot_id IS NOT NULL)) "
    "LIMIT $2 FOR UPDATE OF j SKIP LOCKED)"
)
_UNCOMPACTED_BOT_TURNS = (
    "SELECT j.id FROM ai_jobs j WHERE j.status IN ('DONE', 'FAILED', 'DEAD', 'CANCELLED') "
    "AND NOT (j.checkpoint ? 'compacted') AND j.updated_at < $1 AND j.type = 'chat' "
    "AND EXISTS (SELECT 1 FROM conversations c WHERE c.id = j.conversation_id AND c.bot_id IS NOT NULL) "
    "ORDER BY j.updated_at LIMIT $2"
)
# Takes the job's row lock, so an admin retry of the same job waits for the compaction.
_MARK_COMPACTED = (
    "UPDATE ai_jobs SET checkpoint = checkpoint || jsonb_build_object('compacted', true) "
    "WHERE id = $1 AND status IN ('DONE', 'FAILED', 'DEAD', 'CANCELLED') AND NOT (checkpoint ? 'compacted') "
    "RETURNING id"
)
_TURN_ROWS = "SELECT id, type, payload FROM chat_events WHERE job_id = $1 ORDER BY id"
_SET_TEXT = "UPDATE chat_events SET payload = jsonb_set(payload, '{text}', to_jsonb($2::text)) WHERE id = $1"
_DROP_ROWS = "DELETE FROM chat_events WHERE id = ANY($1::bigint[])"

# A notice goes to every account that is not being deleted, or only to the listed ones.
_NOTICE_USERS = "u.deletion_requested_at IS NULL AND ($1::uuid[] IS NULL OR u.id = ANY($1::uuid[]))"
_ENGLISH = "coalesce(u.locale, 'ko') LIKE 'en%'"
_NOTICE_MARKETING_USERS = (
    _NOTICE_USERS + " AND EXISTS (SELECT 1 FROM user_consents c "
    "WHERE c.user_id = u.id AND c.marketing)"
)
# The login address, else the confirmed contact address. The mail service refuses a whole batch over one
# reserved test domain, so those are left out.
_NOTICE_ADDRESS = (
    "(SELECT a.email FROM (SELECT coalesce(u.email, u.contact_email) AS email) a WHERE lower(a.email) !~ "
    r"'(@|\.)(example\.(com|net|org)|example|test|invalid|localhost)$')"
)
_NOTICE_AUDIENCE = (
    "SELECT count(*) FILTER (WHERE NOT u.is_employer)::int AS personal, "
    "count(*) FILTER (WHERE u.is_employer)::int AS employer, "
    "count(*) FILTER (WHERE " + _ENGLISH + ")::int AS english, "
    "count(*) FILTER (WHERE " + _NOTICE_ADDRESS + " IS NOT NULL)::int AS emails, "
    "(SELECT count(*)::int FROM user_devices d JOIN users u ON u.id = d.user_id WHERE " + _NOTICE_USERS + ") AS devices "
    "FROM users u WHERE " + _NOTICE_USERS
)
_AD_NOTICE_AUDIENCE = (
    "SELECT count(*) FILTER (WHERE NOT u.is_employer)::int AS personal, "
    "count(*) FILTER (WHERE u.is_employer)::int AS employer, "
    "count(*) FILTER (WHERE " + _ENGLISH + ")::int AS english, "
    "count(*) FILTER (WHERE u.email IS NOT NULL)::int AS emails, "
    "(SELECT count(*)::int FROM user_devices d JOIN users u ON u.id = d.user_id WHERE "
    + _NOTICE_MARKETING_USERS + ") AS devices "
    "FROM users u WHERE " + _NOTICE_MARKETING_USERS
)
_CLAIM_NOTICE = (
    "INSERT INTO notice_broadcasts (key, title, body, target, effective_on, user_ids, created_at, "
    "publish_at, payload) "
    "VALUES ($2, $3, $4, $5, $6, $1::uuid[], $7, $8, $9) ON CONFLICT (key) DO NOTHING RETURNING key"
)


def _notice_where(condition: str) -> str:
    return _NOTICE_USERS if not condition else _NOTICE_USERS + " AND " + condition


def _notice_write(condition: str) -> str:
    return (
        "INSERT INTO notifications (id, user_id, type, title, body, target, read_at, created_at, "
        "source) SELECT gen_random_uuid(), u.id, 'NOTICE', $2, $3, $4, NULL, $5, 'push' "
        "FROM users u WHERE " + _notice_where(condition)
    )


def _notice_devices(condition: str) -> str:
    return (
        "SELECT d.token, d.app FROM user_devices d JOIN users u ON u.id = d.user_id WHERE "
        + _notice_where(condition)
    )


def _notice_emails(condition: str) -> str:
    return (
        "SELECT DISTINCT lower(" + _NOTICE_ADDRESS + ") AS email FROM users u WHERE " + _NOTICE_ADDRESS
        + " IS NOT NULL AND " + _notice_where(condition) + " ORDER BY 1"
    )


_WRITE_NOTICES = _notice_write("")
_WRITE_NOTICES_KO = _notice_write("NOT (" + _ENGLISH + ")")
_WRITE_NOTICES_EN = _notice_write(_ENGLISH)
_AD_WRITE_NOTICES = (
    "INSERT INTO notifications (id, user_id, type, title, body, target, read_at, created_at, "
    "source) SELECT gen_random_uuid(), u.id, 'NOTICE', $2, $3, $4, NULL, $5, 'push' "
    "FROM users u WHERE " + _NOTICE_MARKETING_USERS
)
_NOTICE_DEVICES = _notice_devices("")
_NOTICE_DEVICES_KO = _notice_devices("NOT (" + _ENGLISH + ")")
_NOTICE_DEVICES_EN = _notice_devices(_ENGLISH)
_AD_NOTICE_DEVICES = (
    "SELECT d.token, d.app FROM user_devices d JOIN users u ON u.id = d.user_id WHERE "
    + _NOTICE_MARKETING_USERS
)
_NOTICE_EMAILS = _notice_emails("")
_NOTICE_EMAILS_KO = _notice_emails("NOT (" + _ENGLISH + ")")
_NOTICE_EMAILS_EN = _notice_emails(_ENGLISH)
_AD_NOTICE_EMAILS = (
    "SELECT u.email FROM users u WHERE u.email IS NOT NULL AND " + _NOTICE_MARKETING_USERS
)
_FINISH_NOTICE = "UPDATE notice_broadcasts SET pushed = $2, push_refused = $3, emailed = $4, finished_at = $5 WHERE key = $1"
_DUE_NOTICES = (
    "SELECT key FROM notice_broadcasts WHERE publish_at <= $1 "
    "AND finished_at IS NULL AND withdrawn_at IS NULL ORDER BY publish_at, key LIMIT $2"
)
_LOCK_DUE_NOTICE = (
    "SELECT key, title, body, target, effective_on, user_ids, publish_at, revision, payload "
    "FROM notice_broadcasts WHERE key = $1 AND publish_at <= $2 "
    "AND finished_at IS NULL AND withdrawn_at IS NULL FOR UPDATE SKIP LOCKED"
)
_SCHEDULE_NOTICE = (
    "INSERT INTO notice_broadcasts (key, title, body, target, effective_on, user_ids, created_at, "
    "publish_at, payload, revision) VALUES ($1, $2, $3, $4, $5, $6::uuid[], $7, $8, $9, 1) "
    "ON CONFLICT (key) DO NOTHING RETURNING revision"
)
_NOTICE_ROW = (
    "SELECT key, title, body, target, effective_on, user_ids, publish_at, revision, payload, "
    "finished_at, withdrawn_at FROM notice_broadcasts WHERE key = $1"
)
_PATCH_NOTICE = (
    "UPDATE notice_broadcasts SET title = $3, body = $4, target = $5, effective_on = $6, "
    "user_ids = $7::uuid[], publish_at = $8, payload = $9, revision = revision + 1 "
    "WHERE key = $1 AND revision = $2 AND finished_at IS NULL AND publish_at > $10 "
    "RETURNING revision"
)
_WITHDRAW_NOTICE = (
    "UPDATE notice_broadcasts SET withdrawn_at = COALESCE(withdrawn_at, $2) WHERE key = $1 "
    "RETURNING key, revision, withdrawn_at, finished_at"
)
_SIGNUPS = (
    "SELECT gs.day::date AS day, count(u.id) FILTER (WHERE NOT u.is_employer AND u.phone IS NULL "
    "AND u.country IS NOT NULL AND u.country <> 'KR')::int AS without_phone "
    "FROM generate_series((($1::timestamptz AT TIME ZONE 'Asia/Seoul')::date - 6)::timestamp, "
    "($1::timestamptz AT TIME ZONE 'Asia/Seoul')::date::timestamp, interval '1 day') AS gs(day) "
    "LEFT JOIN users u ON (u.created_at AT TIME ZONE 'Asia/Seoul')::date = gs.day::date "
    "GROUP BY gs.day ORDER BY gs.day DESC"
)


def _iso(value: datetime | None) -> str | None:
    return value.isoformat().replace("+00:00", "Z") if value is not None else None


class AdminJobs:
    def __init__(self, conn: Any):
        self.conn = conn

    async def close(self) -> None:
        await self.conn.close()

    async def dead_jobs(self, status: str, limit: int) -> list[dict[str, Any]]:
        rows = await self.conn.fetch(
            "SELECT id, type, status, error, attempts, updated_at FROM ai_jobs "
            "WHERE status = $1 ORDER BY updated_at DESC LIMIT $2", status, limit)
        return [{"id": str(r["id"]), "type": r["type"], "status": r["status"], "error": r["error"],
                 "attempts": r["attempts"], "updatedAt": _iso(r["updated_at"])} for r in rows]

    async def retry(self, job_id: UUID, now: datetime) -> bool:
        """Requeue a DEAD or FAILED job. Its released hold is reserved again under the owner row lock, like a charged
        enqueue, and only when the available balance covers it (ShortBalance otherwise, nothing changed)."""
        async with self.conn.transaction():
            hold = await self.conn.fetchrow(
                "SELECT user_id, company_id, amount_micro FROM credit_reservations "
                "WHERE job_id = $1 AND status = 'RELEASED'", job_id)
            if hold is not None:
                await lock_owner(self.conn, hold["user_id"], hold["company_id"])
            row = await self.conn.fetchrow(
                "UPDATE ai_jobs SET status = 'QUEUED', attempts = 0, error = NULL, heartbeat_at = NULL, "
                "run_after = $2, updated_at = $2 WHERE id = $1 AND status IN ('DEAD', 'FAILED') RETURNING queue",
                job_id, now)
            if row is None:
                return False
            if hold is not None:
                # shortcut: no month grant here (core-api owns the tier rules), so a retry in a month the owner has not
                # used yet can be short until their next billing read or send.
                if await available_micro(self.conn, hold["user_id"], hold["company_id"]) < int(hold["amount_micro"]):
                    raise ShortBalance()
                await self.conn.execute(
                    "UPDATE credit_reservations SET status = 'RESERVED', settled_micro = NULL, updated_at = $2 "
                    "WHERE job_id = $1 AND status = 'RELEASED'", job_id, now)
            await self.conn.execute("INSERT INTO outbox (job_id, queue) VALUES ($1, $2)", job_id, row["queue"])
        return True

    async def cancel(self, job_id: UUID, now: datetime) -> bool:
        tag = await self.conn.execute(
            "UPDATE ai_jobs SET status = 'CANCELLED', updated_at = $2 "
            "WHERE id = $1 AND status IN ('QUEUED', 'RETRY', 'RUNNING')", job_id, now)
        if tag.endswith(" 0"):
            return False
        await unless_busy(release_job(self.conn, job_id, now))
        return True

    async def type_stats(self, now: datetime) -> dict[str, Any]:
        rows = await self.conn.fetch(
            "SELECT type, "
            "percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM started_at - created_at)) AS wait_p50, "
            "percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM started_at - created_at)) AS wait_p95, "
            "percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM updated_at - started_at)) "
            "FILTER (WHERE status = 'DONE') AS run_p50, "
            "percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM updated_at - started_at)) "
            "FILTER (WHERE status = 'DONE') AS run_p95, "
            "count(*) FILTER (WHERE status IN ('FAILED', 'DEAD'))::float / greatest(count(*) FILTER "
            "(WHERE status IN ('DONE', 'FAILED', 'DEAD')), 1) AS fail_rate, "
            "count(*) FILTER (WHERE status = 'DEAD') AS dead "
            "FROM ai_jobs WHERE created_at >= $1 GROUP BY type", now - STATS_WINDOW)
        return {r["type"]: {
            "waitP50": _num(r["wait_p50"]), "waitP95": _num(r["wait_p95"]),
            "runP50": _num(r["run_p50"]), "runP95": _num(r["run_p95"]),
            "failRate": round(float(r["fail_rate"] or 0), 4), "dead": int(r["dead"]),
        } for r in rows}

    async def neon_stats(self) -> dict[str, int]:
        size = await self.conn.fetchval("SELECT pg_database_size(current_database())")
        nodes = await self.conn.fetchval(
            "SELECT CASE WHEN to_regclass('rag_nodes') IS NULL THEN 0 ELSE "
            "(SELECT reltuples::bigint FROM pg_class WHERE oid = to_regclass('rag_nodes')) END")
        return {"dbSizeBytes": int(size or 0), "ragNodes": max(int(nodes or 0), 0)}

    async def signup_stats(self, now: datetime) -> list[dict[str, Any]]:
        rows = await self.conn.fetch(_SIGNUPS, now)
        return [{"day": row["day"].isoformat(), "withoutPhone": int(row["without_phone"])} for row in rows]

    async def open_billing_alerts(self) -> int:
        # Before migration 0042 the table is missing; the other db conditions must still be evaluated.
        try:
            count = await self.conn.fetchval(
                # The hourly job repeats a Toss key deletion by itself: a person is needed after a week.
                "SELECT count(*) FROM billing_alerts WHERE resolved_at IS NULL "
                "AND (kind <> 'TOSS_KEY_DELETE' OR created_at < now() - interval '7 days')")
        except Exception as exc:
            if getattr(exc, "sqlstate", None) != "42P01":
                raise
            return 0
        return int(count or 0)

    async def new_reports(self) -> list[tuple[str, str]]:
        """(kind, id) of the reports of the last 24 hours nobody has handled."""
        try:
            rows = await self.conn.fetch(
                "SELECT target_type AS kind, id::text FROM content_reports WHERE handled_at IS NULL AND created_at > now() - interval '24 hours' "
                "UNION ALL SELECT 'message', id::text FROM message_reports WHERE handled_at IS NULL AND created_at > now() - interval '24 hours' "
                "UNION ALL SELECT 'offer', id::text FROM offer_reports WHERE handled_at IS NULL AND created_at > now() - interval '24 hours'")
        except Exception as exc:
            # Before migration 0192.
            if getattr(exc, "sqlstate", None) not in ("42P01", "42703"):
                raise
            return []
        return [(row["kind"], row["id"]) for row in rows]

    async def expire_approvals(self, now: datetime) -> None:
        await self.conn.execute(
            "UPDATE approvals SET status = 'EXPIRED', updated_at = $1 "
            "WHERE status = 'PENDING' AND expires_at < $1", now)
        # A forget_memory card has no lifetime of its own.
        await self.conn.execute(
            "UPDATE approvals SET status = 'EXPIRED', updated_at = $1 "
            "WHERE tool_name = 'forget_memory' AND status = 'PENDING' AND expires_at IS NULL "
            "AND created_at < $1::timestamptz - interval '7 days'", now)
        # An approved card whose run has not deleted yet still needs the hash, so it gets an hour.
        # shortcut: reads the whole table, add a partial index when approvals has many rows
        await self.conn.execute(
            "UPDATE approvals SET tool_args = tool_args - 'memory_hash' "
            "WHERE tool_name = 'forget_memory' AND jsonb_typeof(tool_args) = 'object' "
            "AND tool_args ? 'memory_hash' "
            "AND (status IN ('REJECTED', 'SUPERSEDED', 'EXPIRED', 'DENIED') "
            "OR (status IN ('APPROVED', 'CONSUMED') "
            "AND updated_at < $1::timestamptz - interval '1 hour'))",
            now)

    async def expire_handovers(self, now: datetime) -> int:
        message = "시간이 지나서 멈췄어요. 다시 시작해 주세요."
        error = json.dumps({
            "code": "HANDOVER_EXPIRED",
            "message": message,
            "retryable": False,
        }, ensure_ascii=False)
        error_en = json.dumps({
            "code": "HANDOVER_EXPIRED",
            "message": english_text(message),
            "retryable": False,
        }, ensure_ascii=False)
        tag = await self.conn.execute(
            "UPDATE operations SET status = 'FAILED', input_request = NULL, "
            "error = CASE WHEN (SELECT u.locale FROM users u WHERE u.id = operations.user_id) "
            "LIKE 'en%' THEN $3::jsonb ELSE $2::jsonb END, "
            "updated_at = $1::timestamptz WHERE type = 'BROWSER_HANDOVER' AND status = 'NEEDS_INPUT' "
            "AND created_at < $1::timestamptz - interval '10 minutes'",
            now, error, error_en)
        return int(tag.split()[-1])

    async def expire_syncs(self, now: datetime) -> int:
        """A Google sync whose request died stays RUNNING. One that ends after all overwrites this."""
        error = json.dumps(
            {"code": "PROVIDER_ERROR", "message": "google sync did not finish", "retryable": True})
        tag = await self.conn.execute(
            "UPDATE operations SET status = 'FAILED', error = $2::jsonb, updated_at = $1::timestamptz "
            "WHERE type = 'GOOGLE_SYNC' AND status = 'RUNNING' "
            "AND updated_at < $1::timestamptz - interval '15 minutes'", now, error)
        return int(tag.split()[-1])


    async def purge_finished(self, now: datetime) -> int:
        stop_at = time.monotonic() + PURGE_SECONDS
        deleted, part = 0, PURGE_PART
        while part == PURGE_PART:
            part = int((await self.conn.execute(_PURGE_FINISHED, now - RETENTION, PURGE_PART)).split()[-1])
            deleted += part
            if time.monotonic() >= stop_at:
                break
        await self.conn.execute(
            "DELETE FROM outbox WHERE dispatched_at IS NOT NULL AND dispatched_at < $1", now - RETENTION)
        return deleted

    async def compact_finished(self, now: datetime) -> int:
        """Rewrites finished bot turns to the rows a reader needs (chat_turns.compaction), once each."""
        jobs = await self.conn.fetch(_UNCOMPACTED_BOT_TURNS, now - COMPACT_AFTER, COMPACT_BATCH)
        compacted = 0
        for job in jobs:
            async with self.conn.transaction():
                if await self.conn.fetchrow(_MARK_COMPACTED, job["id"]) is None:
                    continue
                merged, dropped = compaction([dict(row) for row in await self.conn.fetch(_TURN_ROWS, job["id"])])
                for row_id, text in merged.items():
                    await self.conn.execute(_SET_TEXT, row_id, text)
                if dropped:
                    await self.conn.execute(_DROP_ROWS, dropped)
            compacted += 1
        return compacted

    async def notice_audience(self, user_ids: list[UUID] | None, kind: str = "notice") -> dict[str, Any]:
        query = _AD_NOTICE_AUDIENCE if kind == "ad" else _NOTICE_AUDIENCE
        return dict(await self.conn.fetchrow(query, user_ids))

    async def claim_notice(self, notice: Notice, now: datetime) -> tuple[list[tuple[Notice, list[dict[str, Any]], list[str]]], int] | None:
        """The sends and the recipient count of a first send, None when the key was sent before."""
        async with self.conn.transaction():
            if await self.conn.fetchval(
                _CLAIM_NOTICE, notice.user_ids, notice.key, notice.title, notice.body,
                notice.target, notice.effective_on, now, notice.publish_at or now,
                notice_payload(notice)) is None:
                return None
            return await self.write_notice(notice, now)

    async def _read_send(self, notice: Notice, now: datetime, write_sql: str, devices_sql: str,
                         emails_sql: str) -> tuple[int, list[dict[str, Any]], list[str]]:
        tag = await self.conn.execute(
            write_sql, notice.user_ids, notice.title, notice.body, notice.target, now)
        devices = [dict(row) for row in await self.conn.fetch(devices_sql, notice.user_ids)]
        emails = [row["email"] for row in await self.conn.fetch(emails_sql, notice.user_ids)]
        return int(tag.split()[-1]), devices, emails

    async def write_notice(self, notice: Notice, now: datetime) -> tuple[list[tuple[Notice, list[dict[str, Any]], list[str]]], int]:
        """The sends (notice, devices, emails) and how many accounts got a row.

        One send to everybody when the notice has no English text. With English text, the Korean
        copy goes to accounts whose locale does not start with en, and the English copy to the rest.
        An address in both groups is mailed only in Korean.
        """
        if notice.kind == "ad" or notice.en is None:
            queries = (_AD_WRITE_NOTICES, _AD_NOTICE_DEVICES, _AD_NOTICE_EMAILS) if notice.kind == "ad" else (
                _WRITE_NOTICES, _NOTICE_DEVICES, _NOTICE_EMAILS)
            count, devices, emails = await self._read_send(notice, now, *queries)
            sends = [(notice, devices, emails)]
        else:
            korean = replace(notice, en=None)
            ko_count, ko_devices, ko_emails = await self._read_send(
                korean, now, _WRITE_NOTICES_KO, _NOTICE_DEVICES_KO, _NOTICE_EMAILS_KO)
            english = notice.in_english()
            en_count, en_devices, en_emails = await self._read_send(
                english, now, _WRITE_NOTICES_EN, _NOTICE_DEVICES_EN, _NOTICE_EMAILS_EN)
            taken = set(ko_emails)
            count = ko_count + en_count
            sends = [(korean, ko_devices, ko_emails),
                     (english, en_devices, [item for item in en_emails if item not in taken])]
        await self.conn.execute(
            "UPDATE notice_broadcasts SET recipients = $2 WHERE key = $1", notice.key, count)
        return sends, count

    async def schedule_notice(self, parsed: Notice, notice: Notice, now: datetime) -> Any:
        """Stores a future notice without sending it. None when the key was used before."""
        return await self.conn.fetchval(
            _SCHEDULE_NOTICE, parsed.key, notice.title, notice.body, notice.target,
            notice.effective_on, parsed.user_ids, now, parsed.publish_at, notice_payload(parsed))

    async def notice_row(self, key: str) -> dict[str, Any] | None:
        row = await self.conn.fetchrow(_NOTICE_ROW, key)
        return None if row is None else dict(row)

    async def patch_notice(self, key: str, revision: int, parsed: Notice, notice: Notice, now: datetime) -> Any:
        """The new revision, or None when the row is missing, sent, due, or at another revision."""
        return await self.conn.fetchval(
            _PATCH_NOTICE, key, revision, notice.title, notice.body, notice.target,
            notice.effective_on, parsed.user_ids, parsed.publish_at, notice_payload(parsed), now)

    async def withdraw_notice(self, key: str, now: datetime) -> dict[str, Any] | None:
        """Hides the notice; a scheduled one is never sent. Keeps the first time."""
        row = await self.conn.fetchrow(_WITHDRAW_NOTICE, key, now)
        return None if row is None else dict(row)

    async def due_notice_keys(self, now: datetime, limit: int = DUE_NOTICE_BATCH) -> list[str]:
        rows = await self.conn.fetch(_DUE_NOTICES, now, limit)
        return [row["key"] for row in rows]

    async def lock_due_notice(self, key: str, now: datetime) -> dict[str, Any] | None:
        """Locks one due row for the caller's transaction; None when another dispatcher has it."""
        row = await self.conn.fetchrow(_LOCK_DUE_NOTICE, key, now)
        return None if row is None else dict(row)

    async def finish_notice(self, key: str, pushed: int, refused: dict[str, int], emailed: int, now: datetime) -> None:
        await self.conn.execute(_FINISH_NOTICE, key, pushed, refused, emailed, now)

    async def sweep_orphan_checkpoints(self) -> int:
        """Erases the model memory of deleted threads that the delete's trigger could not see (0057).
        Raises when the LangGraph checkpointer is set up and one of its tables is missing."""
        return int(await self.conn.fetchval("SELECT sweep_orphan_checkpoints($1)", CHECKPOINT_SWEEP_BATCH))


def _num(value: Any) -> float | None:
    return None if value is None else round(float(value), 3)
