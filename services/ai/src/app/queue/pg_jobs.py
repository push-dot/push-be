"""The dispatcher's reads and writes in Postgres."""

from __future__ import annotations

from collections.abc import Iterable
from datetime import datetime, timedelta
from typing import TYPE_CHECKING, Any
from uuid import UUID

from app.queue.admin import AdminJobs
from app.queue.credits import close_each
from app.queue.notices import send_due_notices as send_due_notice_rows
from app.queue.requeue import emptying_usage_rows

if TYPE_CHECKING:
    from app.queue.notices import Mail, Push

BATCH = 500
# A finished job whose reservation is still RESERVED this long after is reconciled.
RECONCILE_AFTER_S = 300


class PgJobs(AdminJobs):

    def transaction(self) -> Any:
        return self.conn.transaction()

    async def pending_outbox(self) -> list[dict[str, Any]]:
        """The rows stay locked until the transaction ends, so a second dispatcher skips them."""
        rows = await self.conn.fetch(
            "SELECT o.id, o.job_id, o.queue, j.run_after FROM outbox o "
            "JOIN ai_jobs j ON j.id = o.job_id "
            "WHERE o.dispatched_at IS NULL ORDER BY o.id LIMIT $1 "
            "FOR UPDATE OF o SKIP LOCKED", BATCH)
        return [_row(row, "id", "job_id", "queue", "run_after") for row in rows]

    async def mark_dispatched(self, ids: Iterable[int], at: datetime) -> None:
        await self.conn.execute(
            "UPDATE outbox SET dispatched_at = $1 WHERE id = ANY($2::bigint[])",
            at, list(ids))

    async def running_jobs(self) -> list[dict[str, Any]]:
        rows = await self.conn.fetch(
            "SELECT id, type, heartbeat_at FROM ai_jobs WHERE status = 'RUNNING'")
        return [_row(row, "id", "type", "heartbeat_at") for row in rows]

    async def mark_retry(self, ids: Iterable[UUID], now: datetime, beats: dict[Any, Any] | None = None) -> list[dict[str, Any]]:
        """Requeue jobs whose worker died; a lost heartbeat costs an attempt, so a job
        that keeps killing its worker ends DEAD (reservation released) instead of looping.
        `beats` maps each id to the heartbeat the caller read: a job that beat since is alive and stays."""
        ids = list(ids)
        seen = [(beats or {}).get(job_id) for job_id in ids]
        # A job that ends DEAD here is emptied too, before close_each books what the rows still hold.
        rows = await self.conn.fetch(
            emptying_usage_rows(
                "UPDATE ai_jobs SET attempts = attempts + 1, run_after = $1, updated_at = $1, "
                "status = CASE WHEN attempts + 1 >= max_attempts THEN 'DEAD' ELSE 'RETRY' END "
                "FROM unnest($2::uuid[], $3::timestamptz[]) AS seen(id, beat) "
                "WHERE ai_jobs.id = seen.id AND ai_jobs.status = 'RUNNING' "
                "AND (seen.beat IS NULL OR ai_jobs.heartbeat_at IS NOT DISTINCT FROM seen.beat) "
                "RETURNING ai_jobs.id, ai_jobs.id AS job_id, ai_jobs.user_id, ai_jobs.company_id, "
                "ai_jobs.queue, ai_jobs.status, ai_jobs.attempts"),
            now, ids, seen)
        await close_each(self.conn, [row for row in rows if row["status"] == "DEAD"], now)
        return [_row(row, "id", "queue", "status", "attempts") for row in rows]

    async def pending_jobs(self, now: datetime) -> list[dict[str, Any]]:
        rows = await self.conn.fetch(
            "SELECT id, queue, updated_at FROM ai_jobs "
            "WHERE status IN ('QUEUED', 'RETRY') AND run_after <= $1 ORDER BY run_after LIMIT $2",
            now, BATCH)
        return [_row(row, "id", "queue", "updated_at") for row in rows]

    async def log_admin_access(self, operator: str, method: str, path: str, status: int, detail: Any) -> None:
        await self.conn.execute(
            "INSERT INTO admin_access_log (operator, method, path, status, detail) "
            "VALUES ($1, $2, $3, $4, $5)",
            operator, method, path, status, detail)

    async def send_due_notices(self, now: datetime, push: Push | None, mail: Mail | None) -> list[dict[str, Any]]:
        return await send_due_notice_rows(self, now, push, mail)

    async def reconcile_credits(self, now: datetime) -> int:
        """Close reservations left RESERVED when a worker died between finish and settle."""
        before = now - timedelta(seconds=RECONCILE_AFTER_S)
        rows = await self.conn.fetch(
            "SELECT r.job_id, r.user_id, r.company_id, j.status FROM credit_reservations r "
            "JOIN ai_jobs j ON j.id = r.job_id "
            "WHERE r.status = 'RESERVED' AND j.status IN ('DONE', 'FAILED', 'DEAD', 'CANCELLED') "
            "AND j.updated_at < $1", before)
        return await close_each(self.conn, rows, now)


def _row(row: Any, *keys: str) -> dict[str, Any]:
    return {key: row[key] for key in keys}
