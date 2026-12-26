from __future__ import annotations

from datetime import datetime
from uuid import UUID, uuid4

from app.claimctx import LostClaim, claim_job, claim_token
from app.clock import utcnow
from app.domain.entities import AiUsage
from app.domain.pagination import Cursor, Page, PageRequest
from app.infrastructure.store_common import Conds, Store, list_page

_USAGE_COLS = ("id, user_id, operation_id, provider, model, managed, input_tokens, "
               "output_tokens, cost_micro_credits, status, created_at")
_USAGE_READ_COLS = _USAGE_COLS + ", error_cause, provider_request_id"


_USAGE_UPSERT = (
    " ON CONFLICT (id) DO UPDATE SET "
    "operation_id = COALESCE(EXCLUDED.operation_id, ai_usage.operation_id), "
    "provider = EXCLUDED.provider, model = EXCLUDED.model, "
    "managed = EXCLUDED.managed, "
    # Meter rows share one id per job and model, so repeated settled calls add up.
    + "".join(
        f"{c} = CASE WHEN ai_usage.status = 'SETTLED' AND EXCLUDED.status = 'SETTLED' "
        f"THEN ai_usage.{c} + EXCLUDED.{c} ELSE EXCLUDED.{c} END, "
        for c in ("input_tokens", "output_tokens", "cost_micro_credits"))
    + "reservation_gen = CASE WHEN EXCLUDED.status = 'RESERVED' "
    "THEN ai_usage.reservation_gen + 1 ELSE ai_usage.reservation_gen END, "
    "error_cause = CASE WHEN EXCLUDED.status IN ('RESERVED', 'SETTLED') "
    "THEN NULL ELSE ai_usage.error_cause END, "
    "provider_request_id = CASE WHEN EXCLUDED.status IN ('RESERVED', 'SETTLED') "
    "THEN NULL ELSE ai_usage.provider_request_id END, "
    "status = EXCLUDED.status "
    "WHERE (ai_usage.status <> 'SETTLED' OR EXCLUDED.status = 'SETTLED')"
)
# A queue job's usage is written only while the job runs and its reservation is open. FOR SHARE makes a close
# (queue/credits.py _close) wait for the write to commit and count it; a write after the close finds no open job.
_OPEN_JOB = ("SELECT r.job_id FROM credit_reservations r JOIN ai_jobs j ON j.id = r.job_id "
             "WHERE r.job_id = {} AND r.status = 'RESERVED' AND j.status = 'RUNNING' FOR SHARE OF r")
_USAGE_JOB_SQL = (
    f"WITH open_job AS ({_OPEN_JOB.replace('{}', '$12::uuid')}), ins AS ("
    f"INSERT INTO ai_usage ({_USAGE_COLS}, job_id) "
    "SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,job_id FROM open_job"
    + _USAGE_UPSERT.replace(
        "status = EXCLUDED.status WHERE",
        "status = EXCLUDED.status, "
        "job_id = COALESCE(ai_usage.job_id, EXCLUDED.job_id) WHERE",
        1)
    + " RETURNING reservation_gen) "
    # A SETTLED row is not reserved again; the next try writes over it under its generation.
    "SELECT EXISTS (SELECT 1 FROM open_job), COALESCE((SELECT reservation_gen FROM ins), "
    "(SELECT reservation_gen FROM ai_usage WHERE id = $1))"
)
_SETTLE_SQL = (
    f"WITH open_job AS ({_OPEN_JOB.replace('{}', '(SELECT job_id FROM ai_usage WHERE id = $1)')}), upd AS ("
    "UPDATE ai_usage SET input_tokens = $2, output_tokens = $3, cost_micro_credits = $4, "
    "status = 'SETTLED', error_cause = NULL, provider_request_id = NULL "
    "WHERE id = $1 AND status IN ('RESERVED', 'SETTLED') "
    "AND (job_id IS NULL OR job_id IN (SELECT job_id FROM open_job)) RETURNING id) "
    "SELECT job_id IS NULL OR EXISTS (SELECT 1 FROM open_job) FROM ai_usage WHERE id = $1"
)
# generation is the reservation_gen this attempt reserved. A retry bumps the column,
# so a stale settle matches nothing and the caller sees LostClaim, the same as a closed job.
_SETTLE_GEN_SQL = (
    f"WITH open_job AS ({_OPEN_JOB.replace('{}', '(SELECT job_id FROM ai_usage WHERE id = $1)')}), upd AS ("
    "UPDATE ai_usage SET input_tokens = $2, output_tokens = $3, cost_micro_credits = $4, "
    "status = 'SETTLED', error_cause = NULL, provider_request_id = NULL "
    "WHERE id = $1 AND status IN ('RESERVED', 'SETTLED') AND reservation_gen = $5 "
    "AND (job_id IS NULL OR job_id IN (SELECT job_id FROM open_job)) RETURNING id) "
    "SELECT CASE WHEN (SELECT reservation_gen FROM ai_usage WHERE id = $1) IS DISTINCT FROM $5 "
    "THEN false ELSE job_id IS NULL OR EXISTS (SELECT 1 FROM open_job) END "
    "FROM ai_usage WHERE id = $1"
)


_FAIL_SQL = (
    "UPDATE ai_usage SET cost_micro_credits = 0, status = 'FAILED', "
    "error_cause = $2, provider_request_id = $3 "
    "WHERE id = $1 AND status = 'RESERVED'"
)
_FAIL_GEN_SQL = _FAIL_SQL + " AND reservation_gen = $4"


def _as_gen(raw: object) -> int | None:
    if isinstance(raw, int) and not isinstance(raw, bool):
        return raw
    return None


class AiUsageStore(Store):
    async def create_for_job(self, u: AiUsage, job_id: UUID | str) -> int | None:
        """Raises LostClaim when the job is not running or has no open reservation: its usage would go uncapped.

        Returns the reservation generation. A retry of the same usage id bumps it, so the
        caller can release only the hold it created.
        """
        row = await self.q().fetchrow(
            _USAGE_JOB_SQL,
            u.id, u.user_id, u.operation_id, u.provider, u.model, u.managed,
            u.input_tokens, u.output_tokens, u.cost_micro_credits, u.status,
            u.created_at, job_id)
        if not row or not row[0]:
            raise LostClaim()
        return _as_gen(row[1])

    async def create(self, u: AiUsage) -> int | None:
        values = (
            u.id, u.user_id, u.operation_id, u.provider, u.model, u.managed,
            u.input_tokens, u.output_tokens, u.cost_micro_credits, u.status,
            u.created_at)
        token = ""
        job = ""
        if claim_token.get() and claim_job.get():
            token = claim_token.get()
            job = claim_job.get()
        if token and job:
            gen = _as_gen(await self.q().fetchval(
                f"INSERT INTO ai_usage ({_USAGE_COLS}) "
                "SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11 FROM chat_jobs "
                "WHERE id=$12::uuid AND status='RUNNING' "
                "AND checkpoint->>'claim'=$13"
                + _USAGE_UPSERT
                + " AND EXISTS (SELECT 1 FROM chat_jobs WHERE id=$12::uuid "
                "AND status='RUNNING' AND checkpoint->>'claim'=$13)"
                + " RETURNING reservation_gen",
                *values, UUID(str(job)), token))
            if gen is not None:
                return gen
            owned = await self.q().fetchval(
                "SELECT EXISTS(SELECT 1 FROM chat_jobs WHERE id=$1::uuid "
                "AND status='RUNNING' AND checkpoint->>'claim'=$2)",
                UUID(str(job)), token)
            if not owned:
                raise LostClaim()
            return None
        return _as_gen(await self.q().fetchval(
            f"INSERT INTO ai_usage ({_USAGE_COLS}) "
            "VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)" + _USAGE_UPSERT
            + " RETURNING reservation_gen",
            *values))

    async def add_once(self, u: AiUsage) -> None:
        await self.q().execute(
            f"INSERT INTO ai_usage ({_USAGE_COLS}) "
            "VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (id) DO NOTHING",
            u.id, u.user_id, u.operation_id, u.provider, u.model, u.managed,
            u.input_tokens, u.output_tokens, u.cost_micro_credits, u.status, u.created_at)

    async def sum_cost_since(self, user_id: UUID, since: datetime) -> int:
        return await self.q().fetchval(
            "SELECT COALESCE(SUM(cost_micro_credits), 0) FROM ai_usage "
            "WHERE user_id = $1 AND managed AND created_at >= $2 AND ("
            "status = 'SETTLED' OR (status = 'RESERVED' "
            "AND created_at > now() - interval '10 minutes'))",
            user_id, since)

    async def lock_user(self, user_id: UUID) -> None:
        await self.q().execute(
            "SELECT pg_advisory_xact_lock(hashtext($1::text))", str(user_id))

    async def settle(self, id_: UUID, input_tokens: int, output_tokens: int,
                     cost_micro_credits: int, generation: int | None = None) -> None:
        """Raises LostClaim when the row belongs to a queue job that was closed meanwhile (see _OPEN_JOB).

        When generation is set, the update also requires reservation_gen = that value.
        A mismatch raises LostClaim and leaves the newer reservation in place.
        """
        if generation is None:
            matched = await self.q().fetchval(
                _SETTLE_SQL, id_, input_tokens, output_tokens, cost_micro_credits)
        else:
            matched = await self.q().fetchval(
                _SETTLE_GEN_SQL, id_, input_tokens, output_tokens,
                cost_micro_credits, generation)
        if matched is False:
            raise LostClaim()

    async def release(self, id_: UUID, generation: int | None = None) -> None:
        # generation is the reservation_gen returned when this attempt reserved.
        # A retry bumps the column, so a stale attempt's release matches nothing.
        if generation is None:
            await self.q().execute(
                "UPDATE ai_usage SET cost_micro_credits = 0, status = 'RELEASED' "
                "WHERE id = $1 AND status = 'RESERVED'", id_)
            return
        await self.q().execute(
            "UPDATE ai_usage SET cost_micro_credits = 0, status = 'RELEASED' "
            "WHERE id = $1 AND status = 'RESERVED' AND reservation_gen = $2",
            id_, generation)

    async def fail(self, id_: UUID, error_cause: str,
                 provider_request_id: str | None,
                 generation: int | None = None) -> bool:
        """Mark a reserved call failed. A stale generation leaves the newer attempt alone."""
        if generation is None:
            tag = await self.q().execute(
                _FAIL_SQL, id_, error_cause, provider_request_id)
        else:
            tag = await self.q().execute(
                _FAIL_GEN_SQL, id_, error_cause, provider_request_id, generation)
        return tag.split()[-1] != "0"

    async def record_failure(self, user_id: UUID, model: str, error_cause: str,
                             provider_request_id: str | None,
                             provider: str = "OPENAI") -> UUID:
        """A failed call with no reservation row still leaves one ai_usage row."""
        id_ = uuid4()
        await self.q().execute(
            "INSERT INTO ai_usage (id, user_id, operation_id, provider, model, managed, "
            "input_tokens, output_tokens, cost_micro_credits, status, created_at, "
            "error_cause, provider_request_id) "
            "VALUES ($1,$2,NULL,$3,$4,true,0,0,0,'FAILED',$5,$6,$7)",
            id_, user_id, provider, model, utcnow(), error_cause, provider_request_id)
        return id_

    async def attach_operations(self, operation_id: UUID,
                                usage_ids: list[UUID]) -> int:
        if not usage_ids:
            return 0
        tag = await self.q().execute(
            "UPDATE ai_usage SET operation_id = $1 WHERE id = ANY($2) "
            "AND status = 'SETTLED' AND operation_id IS NULL",
            operation_id, usage_ids)
        return int(tag.split()[-1])

    async def expire_stale(self) -> None:
        await self.q().execute(
            "UPDATE ai_usage SET cost_micro_credits = 0, status = 'EXPIRED' "
            "WHERE status = 'RESERVED' "
            "AND created_at < now() - interval '10 minutes'")

    async def list(self, user_id: UUID, from_: datetime | None,
                   to: datetime | None, page: PageRequest) -> Page[AiUsage]:
        c = Conds()
        c.add("user_id = {}", user_id)
        if from_:
            c.add("created_at >= {}", from_)
        if to:
            c.add("created_at <= {}", to)
        c.cursor(page)
        sql, args = c.query(_USAGE_READ_COLS, "ai_usage", page.effective_limit())
        rows = await self.q().fetch(sql, *args)
        return list_page(rows, page, AiUsage, lambda u: Cursor(u.created_at, u.id))
