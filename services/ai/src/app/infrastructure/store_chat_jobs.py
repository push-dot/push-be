from __future__ import annotations
from app.clock import utcnow
from datetime import datetime, timezone
from typing import Any, Optional
from uuid import NAMESPACE_URL, UUID, uuid5

from app.claimctx import LostClaim, bound_claim
from app.db import DB
from app.domain.services.ai import usage_row_id
from app.queue.requeue import emptying_turn_rows

# One Workflow attempt is prepare 3 min + generate 3 min + persist 1 min.
# Each step retries 5 times (6 tries) and backs off 2+4+8+16+32 seconds.
# The cron must wait longer than that whole budget before it treats a
# RUNNING job as dead. A live job is never reset, even at attempt 3.
_STEP_BUDGET_S = (3 + 3 + 1) * 60
_STEP_BACKOFF_S = 2 + 4 + 8 + 16 + 32
STALE_RUNNING_S = _STEP_BUDGET_S * 6 + _STEP_BACKOFF_S * 3 + 10 * 60
NUDGE_PENDING_AGE_S = 60



def _affected(tag) -> int:
    if not tag:
        return 0
    try:
        return int(str(tag).split()[-1])
    except ValueError:
        return 0


def _dump(v):
    from app.jsonutil import to_jsonable
    return to_jsonable(v)


def _dump_error(v: Any) -> Any:
    """O-211: a stored failure never carries a token, Authorization header or secret."""
    from app.api.errors import redact_value
    return _dump(redact_value(v))


def user_message_id(job_id: UUID) -> UUID:
    """Stable id so a retry of the same job does not insert a second USER row."""
    return uuid5(NAMESPACE_URL, "push:chat:" + str(job_id) + ":user")


def assistant_message_id(job_id: UUID) -> UUID:
    return uuid5(NAMESPACE_URL, "push:chat:" + str(job_id) + ":assistant")


# Whose chat_jobs the in-process worker takes and requeues: push-bot ("personal") the conversations
# without a company, push-agent ("company") a company's. Any other audience takes every one.
# Plain constants picked by a conditional, so scripts/sql-check folds each variant and CI PREPAREs it.
_COMPANY_JOB = ("EXISTS (SELECT 1 FROM conversations c "
                "WHERE c.id = chat_jobs.conversation_id AND c.company_id IS NOT NULL)")
_PERSONAL_ONLY = " AND NOT " + _COMPANY_JOB
_COMPANY_ONLY = " AND " + _COMPANY_JOB


class ChatJobStore:
    def __init__(self, db: DB, audience: Optional[str] = None):
        self.db = db
        self.audience = audience

    async def claim(self) -> Optional[dict]:
        owns = (_PERSONAL_ONLY if self.audience == "personal"
                else _COMPANY_ONLY if self.audience == "company" else "")
        row = await self.db.pool.fetchrow(
            "UPDATE chat_jobs SET status='RUNNING', attempt=attempt+1, "
            "updated_at=$1 WHERE id = ("
            "  SELECT id FROM chat_jobs WHERE status='PENDING' AND run_at<=now()"
            # Local dev loop only (Redis queue in production): one running job per conversation.
            "  AND NOT EXISTS (SELECT 1 FROM chat_jobs r"
            "   WHERE r.conversation_id = chat_jobs.conversation_id"
            "   AND r.status = 'RUNNING')"
            + owns +
            "  ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED"
            ") RETURNING id, user_id, conversation_id, payload, attempt",
            utcnow())
        return dict(row) if row else None

    async def finish(self, job_id: UUID, status: str,
                     error: Optional[str] = None) -> None:
        # DONE, FAILED, and CANCELLED stay. A later finish cannot reopen them.
        token = bound_claim(job_id)
        if token:
            tag = await self.db.q().execute(
                "UPDATE chat_jobs SET status=$2, error=$3, updated_at=$4 "
                "WHERE id=$1 AND status='RUNNING' AND checkpoint->>'claim'=$5",
                job_id, status, _dump_error(error), utcnow(), token)
            if _affected(tag) == 0:
                raise LostClaim()
            return
        await self.db.q().execute(
            "UPDATE chat_jobs SET status=$2, error=$3, updated_at=$4 "
            "WHERE id=$1 AND status NOT IN ('DONE', 'FAILED', 'CANCELLED')",
            job_id, status, _dump_error(error), utcnow())

    async def requeue(self, job_id: UUID, delay_s: float) -> None:
        async def work():
            tag = await self.db.q().execute(
                "UPDATE chat_jobs SET status='PENDING', "
                "run_at=now() + make_interval(secs => $2), updated_at=$3, "
                "checkpoint = COALESCE(checkpoint, '{}'::jsonb) - 'claim' "
                "WHERE id=$1 AND status <> 'CANCELLED'", job_id, delay_s, utcnow())
            if _affected(tag) == 0:
                return
            await self.db.q().execute(
                "DELETE FROM chat_events WHERE job_id=$1", job_id)

        await self.db.do(work)

    async def reset_stale(self, max_age_s: Optional[float] = None) -> int:
        """Requeue RUNNING jobs whose heartbeat is older than ``max_age_s``.

        The default is longer than a Workflow's timeouts and retries.
        ``0`` recovers every RUNNING job and is only for a process restart.
        """
        age = STALE_RUNNING_S if max_age_s is None else max_age_s
        now = utcnow()
        owns = (_PERSONAL_ONLY if self.audience == "personal"
                else _COMPANY_ONLY if self.audience == "company" else "")
        await self.db.pool.execute(
            "UPDATE chat_jobs SET status='FAILED', error='worker died', "
            "updated_at=$1 WHERE status='RUNNING' AND ("
            "attempt >= 3 OR COALESCE((checkpoint->>'fails')::int, 0) >= 3) "
            "AND updated_at <= now() - make_interval(secs => $2::double precision)"
            + owns,
            now, age)
        val = await self.db.pool.fetchval(
            "WITH r AS (UPDATE chat_jobs SET status='PENDING', run_at=now(), "
            "updated_at=$1, "
            "checkpoint = COALESCE(checkpoint, '{}'::jsonb) - 'claim' "
            "WHERE status='RUNNING' AND updated_at <= now() - "
            "make_interval(secs => $2::double precision)" + owns + " RETURNING id), "
            "d AS (DELETE FROM chat_events WHERE job_id IN (SELECT id FROM r)) "
            "SELECT count(*) FROM r", now, age)
        return int(val or 0)

    async def emit(self, job_id: UUID, type_: str, payload: dict) -> None:
        token = bound_claim(job_id)
        if token:
            tag = await self.db.q().execute(
                "INSERT INTO chat_events (job_id, type, payload) "
                "SELECT $1, $2, $3 FROM chat_jobs "
                "WHERE id=$1 AND status='RUNNING' AND checkpoint->>'claim'=$4",
                job_id, type_, _dump(payload), token)
            if _affected(tag) == 0:
                raise LostClaim()
            return
        if type_ == "error":
            await self.db.q().execute(
                "INSERT INTO chat_events (job_id, type, payload) "
                "SELECT $1, $2, $3 FROM chat_jobs "
                "WHERE id=$1 AND status NOT IN ('DONE', 'FAILED')",
                job_id, type_, _dump(payload))
            return
        await self.db.q().execute(
            "INSERT INTO chat_events (job_id, type, payload) "
            "VALUES ($1,$2,$3)", job_id, type_, _dump(payload))

    async def active_for_conversation(
            self, user_id: UUID,
            conversation_id: UUID) -> Optional[UUID]:
        return await self.db.q().fetchval(
            "SELECT id FROM chat_jobs "
            "WHERE user_id=$1 AND conversation_id=$2 "
            "AND status IN ('PENDING','RUNNING') "
            "ORDER BY created_at DESC LIMIT 1",
            user_id, conversation_id)

    async def status(self, job_id: UUID) -> Optional[str]:
        return await self.db.q().fetchval(
            "SELECT status FROM chat_jobs WHERE id=$1", job_id)

    async def delete_events_after(self, job_id: UUID, event_id: int) -> None:
        token = bound_claim(job_id)
        if token:
            row = await self.db.q().fetchrow(
                "WITH owner AS ("
                "SELECT 1 AS ok FROM chat_jobs WHERE id=$1 AND status='RUNNING' "
                "AND checkpoint->>'claim'=$3"
                "), deleted AS ("
                "DELETE FROM chat_events WHERE job_id=$1 AND id>$2 "
                "AND EXISTS (SELECT 1 FROM owner) RETURNING 1"
                ") SELECT ok FROM owner",
                job_id, event_id, token)
            if row is None:
                raise LostClaim()
            return
        await self.db.q().execute(
            "DELETE FROM chat_events WHERE job_id=$1 AND id>$2",
            job_id, event_id)

    async def max_event_id(self, job_id: UUID) -> int:
        val = await self.db.q().fetchval(
            "SELECT COALESCE(MAX(id), 0) FROM chat_events WHERE job_id=$1",
            job_id)
        return int(val or 0)

    async def events_since(self, job_id: UUID, after_id: int) -> list[dict]:
        rows = await self.db.q().fetch(
            "SELECT id, type, payload FROM chat_events "
            "WHERE job_id=$1 AND id>$2 ORDER BY id", job_id, after_id)
        return [dict(r) for r in rows]

    async def emit_many(self, job_id: UUID, events: list[tuple[str, dict]]) -> None:
        if not events:
            return
        token = bound_claim(job_id)
        if token:
            import json
            tag = await self.db.q().execute(
                "INSERT INTO chat_events (job_id, type, payload) "
                "SELECT $1, e.type, e.payload "
                "FROM jsonb_to_recordset($2::jsonb) AS e(type text, payload jsonb) "
                "WHERE EXISTS (SELECT 1 FROM chat_jobs WHERE id=$1 "
                "AND status='RUNNING' AND checkpoint->>'claim'=$3)",
                job_id, json.dumps(
                    [{"type": type_, "payload": _dump(payload)}
                     for type_, payload in events]), token)
            if _affected(tag) == 0:
                raise LostClaim()
            return
        await self.db.q().executemany(
            "INSERT INTO chat_events (job_id, type, payload) VALUES ($1,$2,$3)",
            [(job_id, type_, _dump(payload)) for type_, payload in events])

    async def claim_with_token(self, job_id: UUID, claim: str) -> Optional[dict]:
        row = await self.db.pool.fetchrow(
            "UPDATE chat_jobs SET status='RUNNING', attempt=attempt+1, "
            "updated_at=$2, checkpoint = jsonb_set("
            "COALESCE(checkpoint, '{}'::jsonb), '{claim}', to_jsonb($3::text), true) "
            "WHERE id=$1 AND status='PENDING' AND run_at<=now() "
            "RETURNING id, user_id, conversation_id, payload, attempt, status",
            job_id, utcnow(), claim)
        return dict(row) if row else None

    async def touch_owner(self, job_id: UUID, claim: str) -> bool:
        tag = await self.db.q().execute(
            "UPDATE chat_jobs SET updated_at=$3 WHERE id=$1 AND status='RUNNING' "
            "AND checkpoint->>'claim'=$2",
            job_id, claim, utcnow())
        return _affected(tag) != 0

    async def claim_id(self, job_id: UUID) -> Optional[dict]:
        row = await self.db.pool.fetchrow(
            "UPDATE chat_jobs SET status='RUNNING', attempt=attempt+1, "
            "updated_at=$2 WHERE id=$1 AND status='PENDING' AND run_at<=now() "
            "RETURNING id, user_id, conversation_id, payload, attempt",
            job_id, utcnow())
        return dict(row) if row else None

    async def get(self, job_id: UUID) -> Optional[dict]:
        row = await self.db.q().fetchrow(
            "SELECT id, user_id, conversation_id, payload, attempt, status, "
            "checkpoint FROM chat_jobs WHERE id=$1", job_id)
        return dict(row) if row else None

    async def save_checkpoint(self, job_id: UUID, checkpoint: dict) -> None:
        body = dict(checkpoint)
        token = bound_claim(job_id)
        if token:
            body["claim"] = token
            tag = await self.db.q().execute(
                "UPDATE chat_jobs SET checkpoint=$2, updated_at=$3 "
                "WHERE id=$1 AND status IN ('RUNNING', 'DONE') "
                "AND checkpoint->>'claim'=$4",
                job_id, _dump(body), utcnow(), token)
            if _affected(tag) == 0:
                raise LostClaim()
            return
        await self.db.q().execute(
            "UPDATE chat_jobs SET checkpoint=$2, updated_at=$3 WHERE id=$1",
            job_id, _dump(body), utcnow())

    async def pending_ids(self, limit: int = 5,
                          min_age_s: float = NUDGE_PENDING_AGE_S) -> list[UUID]:
        rows = await self.db.pool.fetch(
            "SELECT id FROM chat_jobs WHERE status='PENDING' AND run_at<=now() "
            "AND created_at <= now() - make_interval(secs => $2::double precision) "
            "ORDER BY created_at LIMIT $1", limit, min_age_s)
        return [r["id"] for r in rows]

    async def worker_claim(self, job_id, now) -> Optional[dict]:
        row = await self.db.q().fetchrow(
            "UPDATE ai_jobs SET status='RUNNING', heartbeat_at=$2, updated_at=$2, "
            "started_at=COALESCE(started_at, $2) "
            "WHERE id=$1 AND status IN ('QUEUED','RETRY') "
            "RETURNING id, type, queue, user_id, company_id, conversation_id, "
            "payload, attempts, max_attempts, status, checkpoint, created_at, "
            "started_at < $2 AS ran_before",
            job_id, now)
        return dict(row) if row else None

    async def worker_next_conversation_job(self, conversation_id, exclude_id, now) -> dict | None:
        row = await self.db.q().fetchrow(
            "UPDATE ai_jobs SET run_after = LEAST(run_after, $3) "
            "WHERE id = ("
            "SELECT id FROM ai_jobs "
            "WHERE conversation_id = $1 AND id <> $2 AND status IN ('QUEUED','RETRY') "
            "ORDER BY created_at ASC, id ASC LIMIT 1"
            ") RETURNING id, queue",
            conversation_id, exclude_id, now)
        return dict(row) if row else None

    async def worker_finish(self, job_id, result, now) -> None:
        await self.db.q().execute(
            "UPDATE ai_jobs SET status='DONE', result=$2, updated_at=$3 "
            "WHERE id=$1 AND status='RUNNING'",
            job_id, _dump(result), now)

    async def worker_finish_background(
        self, job: dict[str, Any], result: Any, now: datetime
    ) -> None:
        """O-107: DONE, the A2UI result card and the doc-done notify job commit together."""
        from app.queue.completion import insert_completion

        async with self.db.pool.acquire() as conn, conn.transaction():
            row = await conn.fetchrow(
                "UPDATE ai_jobs SET status='DONE', result=$2, updated_at=$3 "
                "WHERE id=$1 AND status='RUNNING' "
                "RETURNING id, type, user_id, company_id, conversation_id, payload",
                job["id"], _dump(result), now)  # type: ignore[no-untyped-call]
            if row is not None:
                await insert_completion(conn, dict(row), result, now)

    async def worker_fail(self, job_id, error, now) -> Optional[dict]:
        # RUNNING only: a job finished, cancelled or requeued meanwhile must stay that way.
        row = await self.db.q().fetchrow(
            emptying_turn_rows(
                "UPDATE ai_jobs SET attempts=attempts+1, error=$2, updated_at=$3, "
                "status=CASE WHEN attempts+1 >= max_attempts THEN 'DEAD' ELSE 'RETRY' END "
                "WHERE id=$1 AND status='RUNNING' RETURNING id, status, attempts, max_attempts, queue",
                "$4", "$5", " WHERE status = 'RETRY'"),
            job_id, _dump_error(error), now, [job_id], [usage_row_id(job_id, "chat")])
        return dict(row) if row else None

    async def worker_fail_final(self, job_id, error, now) -> None:
        await self.db.q().execute(
            "UPDATE ai_jobs SET status='FAILED', error=$2, updated_at=$3 "
            "WHERE id=$1 AND status='RUNNING'",
            job_id, _dump_error(error), now)

    async def _requeue(self, update: str, job_id, *args) -> None:
        """`update` puts the RUNNING job $1 back to QUEUED; its parameters end before the two arrays."""
        n = len(args) + 2
        await self.db.q().execute(  # type: ignore[no-untyped-call]
            emptying_turn_rows(update + " WHERE id=$1 AND status='RUNNING' RETURNING id", f"${n}", f"${n + 1}"),
            job_id, *args, [job_id], [usage_row_id(job_id, "chat")])

    async def worker_release(self, job_id, now) -> None:
        await self._requeue(
            "UPDATE ai_jobs SET status='QUEUED', heartbeat_at=NULL, updated_at=$2", job_id, now)

    async def worker_hold(self, job_id: UUID, run_after: datetime, now: datetime) -> None:
        """B-28: a held job stays QUEUED with its attempts untouched."""
        await self._requeue(
            "UPDATE ai_jobs SET status='QUEUED', heartbeat_at=NULL, run_after=$2, updated_at=$3",
            job_id, run_after, now)

    async def worker_forward(self, job_id, queue, now) -> None:
        """Hand a claimed job to another stream; the row follows so retries and rehydration use it."""
        await self._requeue(
            "UPDATE ai_jobs SET status='QUEUED', queue=$2, heartbeat_at=NULL, updated_at=$3",
            job_id, queue, now)

    async def worker_touch(self, job_id, now) -> bool:
        tag = await self.db.q().execute(
            "UPDATE ai_jobs SET heartbeat_at=$2, updated_at=$2 WHERE id=$1 AND status='RUNNING'",
            job_id, now)
        return _affected(tag) != 0

    async def worker_cancel(self, job_id, now) -> None:
        await self.db.q().execute(
            "UPDATE ai_jobs SET status='CANCELLED', updated_at=$2 "
            "WHERE id=$1 AND status IN ('QUEUED','RETRY','RUNNING')",
            job_id, now)

    async def worker_status(self, job_id) -> Optional[str]:
        return await self.db.q().fetchval("SELECT status FROM ai_jobs WHERE id=$1", job_id)

    async def worker_set_state(self, job_id, state: str) -> None:
        await self.db.q().execute(
            "UPDATE ai_jobs SET checkpoint = COALESCE(checkpoint, '{}'::jsonb) "
            "|| jsonb_build_object('conversation_state', $2::text), updated_at=$3 "
            "WHERE id=$1",
            job_id, state, utcnow())


class QueueJobs:
    def __init__(self, store: ChatJobStore):
        self.store = store

    async def claim(self, job_id, now):
        return await self.store.worker_claim(job_id, now)

    async def status(self, job_id):
        return await self.store.worker_status(job_id)

    async def next_conversation_job(self, conversation_id, exclude_id, now):
        return await self.store.worker_next_conversation_job(conversation_id, exclude_id, now)

    async def finish(self, job_id, result, now):
        await self.store.worker_finish(job_id, result, now)

    async def finish_background(
        self, job: dict[str, Any], result: Any, now: datetime
    ) -> None:
        await self.store.worker_finish_background(job, result, now)

    async def fail(self, job_id, error, now):
        return await self.store.worker_fail(job_id, error, now)

    async def fail_final(self, job_id, error, now):
        await self.store.worker_fail_final(job_id, error, now)

    async def release_claim(self, job_id, now):
        await self.store.worker_release(job_id, now)

    async def hold(self, job_id: UUID, run_after: datetime, now: datetime) -> None:
        await self.store.worker_hold(job_id, run_after, now)

    async def forward(self, job_id, queue, now):
        await self.store.worker_forward(job_id, queue, now)

    async def touch(self, job_id, now):
        return await self.store.worker_touch(job_id, now)

    async def emit(self, job_id, kind, payload):
        await self.store.emit(job_id, kind, payload)

    async def cancel(self, job_id, now):
        await self.store.worker_cancel(job_id, now)
