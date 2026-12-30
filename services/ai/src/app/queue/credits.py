from __future__ import annotations

import logging
from collections.abc import Awaitable, Iterable
from datetime import UTC, datetime, timedelta, timezone
from typing import TYPE_CHECKING, Any
from uuid import UUID, uuid4

from app.claimctx import LostClaim
from app.domain.errors import DomainError, internal

if TYPE_CHECKING:
    from app.domain.entities import AiUsage
    from app.infrastructure.store_ai import AiUsageStore

logger = logging.getLogger(__name__)

_KST = timezone(timedelta(hours=9))
# Blank turns a user gets free per KST day; the rest are charged like any other failure.
_BLANK_FREE_PER_DAY = 3


def _kst_day_start(now: datetime) -> datetime:
    if now.tzinfo is None:
        now = now.replace(tzinfo=UTC)
    return now.astimezone(_KST).replace(hour=0, minute=0, second=0, microsecond=0).astimezone(UTC)

# Keep in step with core-api jobs/credits.ts availableMicro: ledger credits - settled usage - open reservations.
_USER = (
    "SELECT COALESCE((SELECT balance_after FROM billing_ledger WHERE user_id = $1 ORDER BY seq DESC LIMIT 1), 0)"
    " - (SELECT COALESCE(SUM(cost_micro_credits), 0) FROM ai_usage WHERE user_id = $1 AND status = 'SETTLED')"
    " - (SELECT COALESCE(")
_USER_HOLDS = ", 0) FROM credit_reservations r WHERE user_id = $1 AND status = 'RESERVED')"
_COMPANY = (
    "SELECT (SELECT COALESCE(SUM(amount_micro_credits), 0) FROM billing_ledger WHERE company_id = $1 AND user_id IS NULL)"
    " - (SELECT COALESCE(SUM(cost_micro_credits), 0) FROM ai_usage WHERE status = 'SETTLED'"
    " AND user_id IN (SELECT user_id FROM company_members WHERE company_id = $1))"
    " - (SELECT COALESCE(")
_COMPANY_HOLDS = ", 0) FROM credit_reservations r WHERE company_id = $1 AND status = 'RESERVED')"
_HELD = "SUM(r.amount_micro)"
# A running job's settled usage is already subtracted above, so only the part of its hold it has not used is still owed.
_UNUSED = ("SUM(GREATEST(r.amount_micro - (SELECT COALESCE(SUM(u.cost_micro_credits), 0) FROM ai_usage u "
           "WHERE u.job_id = r.job_id AND u.status = 'SETTLED'), 0))")
_AVAILABLE_USER = _USER + _HELD + _USER_HOLDS
_AVAILABLE_COMPANY = _COMPANY + _HELD + _COMPANY_HOLDS
_UNCOMMITTED_USER = _USER + _UNUSED + _USER_HOLDS
_UNCOMMITTED_COMPANY = _COMPANY + _UNUSED + _COMPANY_HOLDS
_WRITE_OFFS_USER = "SELECT count(*) FROM billing_ledger WHERE user_id = $1 AND type = 'WRITE_OFF' AND reference_id LIKE $2"
_WRITE_OFFS_COMPANY = (
    "SELECT count(*) FROM billing_ledger WHERE company_id = $1 AND type = 'WRITE_OFF' AND reference_id LIKE $2")
_WRITTEN_OFF_USER = (
    "SELECT COALESCE(SUM(amount_micro_credits), 0) FROM billing_ledger WHERE user_id = $1 "
    "AND type = 'WRITE_OFF' AND (reference_id = $2 OR reference_id LIKE $3)")
_WRITTEN_OFF_COMPANY = (
    "SELECT COALESCE(SUM(amount_micro_credits), 0) FROM billing_ledger WHERE company_id = $1 "
    "AND user_id IS NULL AND type = 'WRITE_OFF' AND (reference_id = $2 OR reference_id LIKE $3)")
# A blank reply ends a user turn FAILED and a silent background run DONE.
_EMPTY_REPLY_ENDED = (
    "SELECT (status = 'FAILED' AND error->'details'->>'cause' = 'EMPTY_REPLY') "
    "OR (status = 'DONE' AND result->>'cause' = 'EMPTY_REPLY') FROM ai_jobs WHERE id = $1")
# Other jobs of this user already written off for a blank reply today. A charged one has no
# writeoff row, so it does not count. The ledger owner condition lets each use its reference index.
_BLANK_WRITE_OFFS_USER = (
    "SELECT count(DISTINCT j.id) FROM ai_jobs j "
    "WHERE j.user_id = $1 AND j.id <> $2 AND "
    "((j.status = 'FAILED' AND j.error->'details'->>'cause' = 'EMPTY_REPLY') "
    "OR (j.status = 'DONE' AND j.result->>'cause' = 'EMPTY_REPLY')) "
    "AND EXISTS (SELECT 1 FROM billing_ledger l WHERE l.user_id = $1 AND l.type = 'WRITE_OFF' "
    "AND l.reference_id = 'writeoff:' || j.id::text AND l.created_at >= $3)")
_BLANK_WRITE_OFFS_COMPANY = (
    "SELECT count(DISTINCT j.id) FROM ai_jobs j "
    "WHERE j.user_id = $1 AND j.id <> $2 AND "
    "((j.status = 'FAILED' AND j.error->'details'->>'cause' = 'EMPTY_REPLY') "
    "OR (j.status = 'DONE' AND j.result->>'cause' = 'EMPTY_REPLY')) "
    "AND EXISTS (SELECT 1 FROM billing_ledger l WHERE l.company_id = $4 AND l.user_id IS NULL "
    "AND l.type = 'WRITE_OFF' AND l.reference_id = 'writeoff:' || j.id::text AND l.created_at >= $3)")
_WRITE_OFF_USER = (
    "INSERT INTO billing_ledger (id, user_id, type, amount_micro_credits, balance_after, reference_id, created_at) "
    "SELECT $1, $2, 'WRITE_OFF', $3::bigint, COALESCE((SELECT balance_after FROM billing_ledger WHERE user_id = $2 "
    "ORDER BY seq DESC LIMIT 1), 0) + $3::bigint, $4, $5")
_WRITE_OFF_COMPANY = (
    "INSERT INTO billing_ledger (id, user_id, company_id, type, amount_micro_credits, balance_after, reference_id, "
    "created_at) SELECT $1, NULL, $2::uuid, 'WRITE_OFF', $3::bigint, (SELECT COALESCE(SUM(amount_micro_credits), 0) "
    "FROM billing_ledger WHERE company_id = $2 AND user_id IS NULL) + $3::bigint, $4, $5")
# Settle, retry and reconcile run in the worker and the dispatcher's maintain pass. A webhook can hold the company row
# for several store calls, so they give up after this (55P03) and the reconcile pass closes the reservation later.
LOCK_TIMEOUT = "3s"


# Only a personal chat turn starts with a small hold; the other job types hold their whole estimate.
_CHAT_HOLD = (
    "SELECT r.user_id, r.company_id, r.amount_micro, (SELECT COALESCE(SUM(u.cost_micro_credits), 0) FROM ai_usage u "
    "WHERE u.job_id = r.job_id AND u.status = 'SETTLED') AS used, (SELECT COALESCE(SUM(u.cost_micro_credits), 0) "
    "FROM ai_usage u WHERE u.job_id = r.job_id AND u.status = 'SETTLED' AND u.id <> $2) AS others FROM credit_reservations r JOIN ai_jobs j ON j.id = r.job_id "
    "WHERE r.job_id = $1 AND r.status = 'RESERVED' AND j.type = 'chat'")
# Project and Code runs hold in their own tables (core-api jobs/credits.ts USER_RESERVED).
_RUN_HOLDS = (
    "SELECT (SELECT COALESCE(SUM(amount_micro), 0) FROM project_run_credits WHERE user_id = $1 AND status = 'RESERVED')"
    " + (SELECT COALESCE(SUM(amount_micro), 0) FROM code_run_credits WHERE user_id = $1 AND status = 'RESERVED')")
_OTHER_HOLDS_USER = (
    "SELECT COALESCE(SUM(amount_micro), 0) FROM credit_reservations "
    "WHERE user_id = $1 AND status = 'RESERVED' AND job_id <> $2")
_OTHER_HOLDS_COMPANY = (
    "SELECT COALESCE(SUM(amount_micro), 0) FROM credit_reservations "
    "WHERE company_id = $1 AND status = 'RESERVED' AND job_id <> $2")
_RAISE_USER = (
    "SELECT (" + _UNCOMMITTED_USER + ") AS available, (" + _OTHER_HOLDS_USER + ") AS others, ("
    + _RUN_HOLDS + ") AS runs")
_RAISE_COMPANY = (
    "SELECT (" + _UNCOMMITTED_COMPANY + ") AS available, (" + _OTHER_HOLDS_COMPANY
    + ") AS others, 0 AS runs")
_GROW_HOLD = "UPDATE credit_reservations SET amount_micro = $2, updated_at = $3 WHERE job_id = $1 AND status = 'RESERVED'"
# Why a hold cannot grow; core-api jobs/credits.ts sends the same words in details.reason.
RUNNING_TURNS, BALANCE = "RUNNING_TURNS", "BALANCE"


class ShortBalance(Exception):
    """The owner's available balance does not cover the reservation."""


def lock_busy(err: BaseException) -> bool:
    return getattr(err, "sqlstate", None) == "55P03"


async def unless_busy(close: Awaitable[object]) -> bool:
    """Await a settle or release; False when the owner row stayed locked, leaving the reservation to reconcile."""
    try:
        await close
    except Exception as err:
        if not lock_busy(err):
            raise
        logger.warning("credit reservation left open, owner row busy: %s", err)
        return False
    return True


async def lock_owner(conn: Any, user_id: UUID, company_id: UUID | None) -> None:
    # The owner row lock core-api takes for every ledger write and charged enqueue (billing/credits.ts lockOwner).
    await conn.execute("SELECT set_config('lock_timeout', $1, true)", LOCK_TIMEOUT)
    if company_id is None:
        await conn.execute("SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE", user_id)
    else:
        await conn.execute("SELECT id FROM companies WHERE id = $1 FOR NO KEY UPDATE", company_id)


async def available_micro(conn: Any, user_id: UUID, company_id: UUID | None, *, unused_holds: bool = False) -> int:
    """unused_holds: count an open hold only past the usage its job already settled (a write-off's shortfall)."""
    if company_id is None:
        return int(await conn.fetchval(_UNCOMMITTED_USER if unused_holds else _AVAILABLE_USER, user_id))
    return int(await conn.fetchval(_UNCOMMITTED_COMPANY if unused_holds else _AVAILABLE_COMPANY, company_id))


async def hold_look(conn: Any, job_id: UUID, usage_id: UUID | str | None) -> Any:
    try:
        return await conn.fetchrow(_CHAT_HOLD, job_id, usage_id)
    except (DomainError, LostClaim):
        raise
    except Exception as err:
        # The same report DB.run gives, now that this read is outside the transaction.
        logger.warning("transaction failed", exc_info=True)
        raise internal() from err


def covers(hold: Any, total: int) -> bool:
    return hold is None or int(hold["amount_micro"]) >= int(hold["others"]) + total


async def raise_hold(conn: Any, job_id: UUID, usage_id: UUID | str | None, total: int, now: datetime, *, least: int | None = None, owner: tuple[UUID, UUID | None] | None = None) -> str | None:
    """Grow a chat turn's hold to `total` (what the turn used plus the most its open calls can cost) plus what the job
    spent outside the turn. usage_id is the turn's own ai_usage row: it has the total of the turn's ended calls, and
    `total` already has them. When the balance does not reach `total` but does reach `least`, the hold takes all that is
    left. None when it is covered, else RUNNING_TURNS (other running work holds the credits) or BALANCE.
    Run it in a transaction: the owner row stays locked from the balance read to the write, so two turns never both
    take the last credits. owner, when given, is the reservation's user and company: the read before the lock is
    skipped and that owner is locked. The owner of a reservation never changes. The read after the lock decides alone."""
    if owner is None:
        hold = await conn.fetchrow(_CHAT_HOLD, job_id, usage_id)
        if covers(hold, total):
            return None
        user_id, company_id = hold["user_id"], hold["company_id"]
    else:
        user_id, company_id = owner
    await lock_owner(conn, user_id, company_id)
    hold = await conn.fetchrow(_CHAT_HOLD, job_id, usage_id)
    if covers(hold, total):
        return None
    # The balance below is already without the written usage and without the unused part of this hold.
    goal = int(hold["others"]) + total
    more = goal - max(int(hold["amount_micro"]), int(hold["used"]))
    funds = await conn.fetchrow(
        _RAISE_USER if company_id is None else _RAISE_COMPANY, company_id or user_id, job_id)
    available, others, runs = int(funds["available"]), int(funds["others"]), int(funds["runs"])
    available, others = available - runs, others + runs
    if available < more and least is not None:
        everything = goal - more + max(available, 0)
        if everything >= int(hold["others"]) + least:
            goal, more = everything, max(available, 0)
    if available < more:
        logger.info("hold of job %s stays at %d, wanted %d, available %d, other holds %d",
                    job_id, int(hold["amount_micro"]), goal, available, others)
        return RUNNING_TURNS if available + others >= more else BALANCE
    await conn.execute(_GROW_HOLD, job_id, goal, now)
    logger.info("hold of job %s raised from %d to %d", job_id, int(hold["amount_micro"]), goal)
    return None


async def _close(conn: Any, job_id: UUID | str, now: datetime, status: str) -> tuple[int, int] | None:
    """Close the job's open reservation as SETTLED or RELEASED; returns (held, used), None when none was open.

    The job's usage stays charged either way. Usage past the reservation and the owner's available balance is
    written off (a WRITE_OFF ledger row and a log line), so the user is never charged into a negative balance for an
    overrun they could not see. A job that ended with cause EMPTY_REPLY (FAILED for a user
    turn, DONE for a silent background run) is waived instead: its whole settled usage is written off,
    less what an earlier close of the same job already wrote off. At most three other jobs of the same
    user a KST day are waived; the rest are charged like any other ended job.
    """
    async with conn.transaction():
        owner = await conn.fetchrow(
            "SELECT user_id, company_id FROM credit_reservations WHERE job_id = $1 AND status = 'RESERVED'", job_id)
        if owner is None:
            return None
        user_id, company_id = owner["user_id"], owner["company_id"]
        await lock_owner(conn, user_id, company_id)
        # A usage write holds the open reservation FOR SHARE (store_ai.py _OPEN_JOB). Waiting for it in its own statement
        # lets the sum below, on a fresh snapshot, count that usage; once closed, later writes are refused.
        await conn.execute(
            "SELECT 1 FROM credit_reservations WHERE job_id = $1 AND status = 'RESERVED' FOR NO KEY UPDATE", job_id)
        row = await conn.fetchrow(
            "UPDATE credit_reservations SET status = $3, updated_at = $2, settled_micro = "
            "(SELECT COALESCE(SUM(cost_micro_credits), 0) FROM ai_usage WHERE job_id = $1 AND status = 'SETTLED') "
            "WHERE job_id = $1 AND status = 'RESERVED' RETURNING amount_micro, settled_micro",
            job_id, now, status)
        if row is None:
            return None
        amount, used = int(row["amount_micro"]), int(row["settled_micro"])
        waived = bool(await conn.fetchval(_EMPTY_REPLY_ENDED, job_id))
        if waived:
            since = _kst_day_start(now)
            if company_id is None:
                others = await conn.fetchval(_BLANK_WRITE_OFFS_USER, user_id, job_id, since)
            else:
                others = await conn.fetchval(
                    _BLANK_WRITE_OFFS_COMPANY, user_id, job_id, since, company_id)
            waived = int(others) < _BLANK_FREE_PER_DAY
        if waived:
            owner_id = user_id if company_id is None else company_id
            base = f"writeoff:{job_id}"
            already = int(await conn.fetchval(
                _WRITTEN_OFF_USER if company_id is None else _WRITTEN_OFF_COMPANY,
                owner_id, base, base + ":%"))
            excess = used - already
            if excess > 0:
                ref = base
                # A retried job can be closed again; its later write-offs get a numbered reference.
                if n := await conn.fetchval(
                        _WRITE_OFFS_USER if company_id is None else _WRITE_OFFS_COMPANY,
                        owner_id, base + "%"):
                    ref = f"{base}:{n}"
                await conn.execute(_WRITE_OFF_USER if company_id is None else _WRITE_OFF_COMPANY,
                                   uuid4(), owner_id, excess, ref, now)
                logger.warning("%s job %s wrote off %d micro-credits of a blank answer",
                               status.lower(), job_id, excess)
        elif used > amount:
            excess = min(used - amount, -await available_micro(conn, user_id, company_id, unused_holds=True))
            if excess > 0:
                owner_id = user_id if company_id is None else company_id
                ref = f"writeoff:{job_id}"
                # A retried job can be closed again; its later write-offs get a numbered reference.
                if n := await conn.fetchval(_WRITE_OFFS_USER if company_id is None else _WRITE_OFFS_COMPANY,
                                            owner_id, ref + "%"):
                    ref = f"{ref}:{n}"
                await conn.execute(_WRITE_OFF_USER if company_id is None else _WRITE_OFF_COMPANY,
                                   uuid4(), owner_id, excess, ref, now)
                logger.warning("%s job %s wrote off %d micro-credits past reservation %d and the balance",
                               status.lower(), job_id, excess, amount)
        return amount, used


async def charge_late(conn: Any, store: AiUsageStore, usage: AiUsage, job_id: UUID | str | None, turn_row: UUID | str | None = None, generation: int | None = None) -> bool | None:
    """Charge a request whose cost was known only after its job closed: once, never past the balance, and not for a
    blank answer. turn_row and generation name the try that made the request: once the job waits to run again, or
    the row has another generation, that try was lost and costs nothing.
    True: the try still runs, so nothing is known yet and the caller asks again.
    Run it in a transaction: the owner row stays locked from the balance read to the write."""
    if job_id and await conn.fetchval(_EMPTY_REPLY_ENDED, job_id):
        return None
    company_id = await conn.fetchval("SELECT company_id FROM credit_reservations WHERE job_id = $1", job_id)
    await lock_owner(conn, usage.user_id, company_id)
    if job_id and turn_row:
        status = await conn.fetchval("SELECT status FROM ai_jobs WHERE id = $1", job_id)
        current = await conn.fetchval("SELECT reservation_gen FROM ai_usage WHERE id = $1", turn_row)
        if status in ("QUEUED", "RETRY") or current not in (None, generation):
            return None
        if status == "RUNNING":
            return True
    left = await available_micro(conn, usage.user_id, company_id, unused_holds=True)
    cost = min(usage.cost_micro_credits, left)
    if cost > 0:
        await store.add_once(usage.model_copy(update={"cost_micro_credits": cost}))
    return None


async def settle_job(conn: Any, job_id: UUID | str, now: datetime) -> int:
    """Settle the reservation at actual usage; returns credits handed back."""
    closed = await _close(conn, job_id, now, "SETTLED")
    return 0 if closed is None else max(closed[0] - closed[1], 0)


async def release_job(conn: Any, job_id: UUID | str, now: datetime) -> None:
    """Release the hold of a job that failed, died or was cancelled; usage it already ran stays
    charged.

    A job that ended with cause EMPTY_REPLY is the exception: its settled usage is written
    off, so the blank turn costs the user nothing.
    """
    await _close(conn, job_id, now, "RELEASED")


async def close_each(conn: Any, rows: Iterable[Any], now: datetime) -> int:
    """Settle (DONE) or release each row's reservation (job_id, user_id, company_id, status); returns how many closed.

    After one owner's row stays locked, that owner's other rows wait for the next pass instead of each waiting out
    LOCK_TIMEOUT, so the pass (and dispatch behind it) stalls for one timeout per busy owner, not per reservation.
    """
    busy, closed = set(), 0
    for row in rows:
        owner = row["company_id"] or row["user_id"]
        if owner in busy:
            continue
        close = settle_job if row["status"] == "DONE" else release_job
        if await unless_busy(close(conn, row["job_id"], now)):
            closed += 1
        else:
            busy.add(owner)
    return closed
