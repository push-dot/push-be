import asyncio
import contextlib
import hmac
import json
import logging
import os
import time
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from uuid import UUID

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from app.account_purge import purge_deleted, unhide
from app.clock import utcnow
from app.db import POOL_IDLE_S
from app.framework.tasks import spawn
from app.queue.admin import AdminJobs
from app.queue.credits import close_each
from app.queue.locks import LockBusy, job_lock
from app.ratelimit import sweep
from app.queue.alerts import (
    db_conditions,
    report_conditions,
    provider_conditions,
    record_balance,
    record_server_error,
    redis_conditions,
)
from app.queue.config import (
    ALERT_S,
    BALANCE_S,
    FOLLOWUP_RETRIES,
    FOLLOWUP_RETRY_S,
    FOLLOWUP_SLACK_S,
    IDLE_OUTBOX_S,
    KICK_DB_TIMEOUT_S,
    PROMOTE_S,
    QUEUE_GROUPS,
    RELEASE_S,
    SWEEP_S,
    heartbeat_limits,
    visibility_limits,
)
from app.queue.requeue import emptying_usage_rows
from app.queue.notices import send_due_notices as send_due_notice_rows
from app.queue.streams import StreamQueue
from app.workers.shutdown import stop_on_signals

logger = logging.getLogger(__name__)

BATCH = 500
# The hourly pass is due when this key is gone. It lives in Redis, so a restart does not start the hour again,
# and only the process that sets it runs the pass.
SWEEP_KEY = "dispatcher:sweep"
SWEEP_CHECK_S = 60
# A finished job whose reservation is still RESERVED this long after is reconciled.
RECONCILE_AFTER_S = 300
# A deploy runs two dispatchers for a moment: one of them judges and sends the alerts at a time.
ALERT_LOCK_KEY = "dispatcher:alerts"
ALERT_LOCK_S = 120
# How long a stopping dispatcher lets a step finish: inside the 30 s stop grace of compose.
STOP_WAIT_S = 20


@dataclass(frozen=True)
class DispatchStats:
    dispatched: int
    promoted: int
    requeued: int
    rehydrated: int


class PgJobs(AdminJobs):

    def transaction(self):
        return self.conn.transaction()

    async def pending_outbox(self):
        """The rows stay locked until the transaction ends, so a second dispatcher skips them."""
        rows = await self.conn.fetch(
            "SELECT o.id, o.job_id, o.queue, j.run_after FROM outbox o "
            "JOIN ai_jobs j ON j.id = o.job_id "
            "WHERE o.dispatched_at IS NULL ORDER BY o.id LIMIT $1 "
            "FOR UPDATE OF o SKIP LOCKED", BATCH)
        return [_row(row, "id", "job_id", "queue", "run_after") for row in rows]

    async def mark_dispatched(self, ids, at) -> None:
        await self.conn.execute(
            "UPDATE outbox SET dispatched_at = $1 WHERE id = ANY($2::bigint[])",
            at, list(ids))

    async def running_jobs(self):
        rows = await self.conn.fetch(
            "SELECT id, type, heartbeat_at FROM ai_jobs WHERE status = 'RUNNING'")
        return [_row(row, "id", "type", "heartbeat_at") for row in rows]

    async def mark_retry(self, ids, now, beats=None) -> list[dict]:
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
                "ai_jobs.queue, ai_jobs.status"),
            now, ids, seen)
        await close_each(self.conn, [row for row in rows if row["status"] == "DEAD"], now)
        return [_row(row, "id", "queue", "status") for row in rows]

    async def pending_jobs(self, now):
        rows = await self.conn.fetch(
            "SELECT id, queue, updated_at FROM ai_jobs "
            "WHERE status IN ('QUEUED', 'RETRY') AND run_after <= $1 ORDER BY run_after LIMIT $2",
            now, BATCH)
        return [_row(row, "id", "queue", "updated_at") for row in rows]

    async def log_admin_access(self, operator, method, path, status, detail) -> None:
        await self.conn.execute(
            "INSERT INTO admin_access_log (operator, method, path, status, detail) "
            "VALUES ($1, $2, $3, $4, $5)",
            operator, method, path, status, detail)

    async def send_due_notices(self, now, push, mail):
        return await send_due_notice_rows(self, now, push, mail)

    async def reconcile_credits(self, now) -> int:
        """Close reservations left RESERVED when a worker died between finish and settle."""
        before = now - timedelta(seconds=RECONCILE_AFTER_S)
        rows = await self.conn.fetch(
            "SELECT r.job_id, r.user_id, r.company_id, j.status FROM credit_reservations r "
            "JOIN ai_jobs j ON j.id = r.job_id "
            "WHERE r.status = 'RESERVED' AND j.status IN ('DONE', 'FAILED', 'DEAD', 'CANCELLED') "
            "AND j.updated_at < $1", before)
        return await close_each(self.conn, rows, now)


def _row(row, *keys):
    return {key: row[key] for key in keys}


class Dispatcher:
    def __init__(self, queue: StreamQueue, open_db, secret: str, *,
                 admin_token: str = "", admin_tokens: dict | None = None,
                 now=utcnow, alerts=None, push=None, mail=None, client=None, core=None):
        # Core's client (worker.core_from_env), for due follow-ups. None: the hourly run of core alone does them.
        self.core = core
        self._warned_no_core = False
        self.queue = queue
        self.push = push
        self.mail = mail
        self.client = client
        self.open_db = open_db
        self.secret = secret
        self.admin_token = admin_token
        self.admin_tokens = dict(admin_tokens or {})
        if admin_token:
            self.admin_tokens.setdefault(admin_token, "owner")
        self.now = now
        self.alerts = alerts
        self.db_conditions: dict = {}
        self.provider_conditions: dict = {}
        # Requeues since the last maintenance pass: the light pass does most of them, and the alert reads the sum.
        self._requeued = 0
        self._pass = asyncio.Lock()
        # A kick does not wait for a whole pass, only for its outbox step: two readers would add a job twice.
        self._outbox = asyncio.Lock()
        # The kick pass that has not started reading yet: kicks that arrive until then share it.
        self._next_kick = None
        self._kick_db = None
        self._kick_idle = None
        # The fast tick runs the full Postgres pass only while jobs are in flight; idle, it reads just the outbox.
        # True at start: kicks sent while the dispatcher was down are found on the first tick.
        self._busy = True
        # Counts the jobs release_due started and the kicks, so a pass that ran meanwhile does not call itself idle.
        self._woken = 0
        self._outbox_read_at = None

    async def run_once(self, now, *, maintain: bool = False) -> DispatchStats:
        async with self._pass:
            return await self._run_once(now, maintain)

    async def kick(self) -> None:
        """Core wrote to the outbox: move it to the streams. The rest of the pass is left to the tick."""
        if self._next_kick is None:
            self._next_kick = spawn(self._kick_pass(), name="dispatcher.kick")
        await asyncio.shield(self._next_kick)

    async def _kick_pass(self) -> None:
        started = time.perf_counter()
        async with self._outbox:
            self._next_kick = None
            if self._kick_idle is not None:
                self._kick_idle.cancel()
            moved = await self._kick_outbox(self.now())
            self._woken += 1
            self._busy = True
            self._kick_idle = asyncio.get_running_loop().call_later(
                POOL_IDLE_S, lambda: spawn(self.close_kick_db(), name="dispatcher.kick_idle"))
        logger.info(json.dumps({"event": "kick", "jobs": moved, "ms": int((time.perf_counter() - started) * 1000)}))

    async def _kick_outbox(self, now) -> int:
        if self._kick_db is not None:
            try:
                return await asyncio.wait_for(self._move_outbox(self._kick_db, now), KICK_DB_TIMEOUT_S)
            except Exception:
                logger.warning("kept kick connection failed; opening a new one", exc_info=True)
                await self._drop_kick_db()
        self._kick_db = await self.open_db()
        try:
            return await self._move_outbox(self._kick_db, now)
        except Exception:
            await self._drop_kick_db()
            raise

    async def _drop_kick_db(self) -> None:
        db, self._kick_db = self._kick_db, None
        if db is None:
            return
        try:
            await asyncio.wait_for(db.close(), KICK_DB_TIMEOUT_S)
        except Exception:
            logger.warning("kick connection did not close cleanly", exc_info=True)

    async def close_kick_db(self) -> None:
        async with self._outbox:
            await self._drop_kick_db()

    async def sweep_if_due(self, now) -> bool:
        if not await self.queue.redis.set(SWEEP_KEY, now.isoformat(), nx=True, px=int(SWEEP_S * 1000)):
            return False
        await self.run_once(now, maintain=True)
        return True

    async def send_due_notices(self, now) -> list[dict]:
        db = await self.open_db()
        try:
            return await self._send_due(db, now)
        finally:
            await db.close()

    async def _read_reports(self, db) -> None:
        """Read whenever the database is read anyway, so it is never woken for this."""
        read = getattr(db, "new_reports", None)
        if read is not None and self.alerts is not None:
            conditions = report_conditions(await read())
            # Sent at once, with what is open now, and beside the pass: a slow channel holds no database work.
            spawn(self.alerts.announce(conditions, self.now(), redis=self.queue.redis), name="dispatcher.reports")

    async def _send_due(self, db, now) -> list[dict]:
        send = getattr(db, "send_due_notices", None)
        if send is None:
            return []
        return await send(now, self.push, self.mail)

    async def tick(self, now) -> None:
        """The fast pass: Redis every time, the full Postgres pass while work is in flight,
        and otherwise the pending outbox every IDLE_OUTBOX_S, which catches a lost kick."""
        async with self._pass:
            if self._busy:
                await self._run_once(now, False)
            elif await self.queue.promote_due(now):
                self._busy = True
            elif self._outbox_read_at is None or (now - self._outbox_read_at).total_seconds() >= IDLE_OUTBOX_S:
                await self._poll_outbox(now)

    async def release_due(self, now) -> None:
        """Start the parked jobs whose time has come. No lock: a pass waiting on Postgres must not hold them back."""
        if moved := await self.queue.promote_due(now):
            self._woken += moved
            self._busy = True

    async def _poll_outbox(self, now) -> None:
        self._outbox_read_at = now
        db = await self.open_db()
        try:
            if await self._dispatch_outbox(db, now):
                self._busy = True
            await self._send_due(db, now)
            await self._read_reports(db)
        finally:
            await db.close()

    async def _run_once(self, now, maintain: bool) -> DispatchStats:
        woken = self._woken
        db = await self.open_db()
        try:
            running = await db.running_jobs()
            requeued = await self._requeue_stale(db, running, now)
            self._requeued += requeued
            promoted = await self.queue.promote_due(now)
            dispatched = await self._dispatch_outbox(db, now)
            self._outbox_read_at = now
            pending = await db.pending_jobs(now)
            rehydrated = await self._rehydrate(pending, now)
            await self._send_due(db, now)
            await self._read_reports(db)
            stats = DispatchStats(dispatched, promoted, requeued, rehydrated)
            self._busy = bool(running or pending or promoted or dispatched or self._woken != woken)
            if maintain:
                await db.reconcile_credits(now)
                await db.compact_finished(now)
                await db.purge_finished(now)
                await db.expire_approvals(now)
                await db.expire_handovers(now)
                pool = getattr(db, "conn", None)
                storage = os.environ.get("STORAGE_DIR") or None
                delete = os.environ.get("STREAM_EXPIRY") == "delete"
                expired = await self.queue.expire(now, delete)
                logger.info(json.dumps({"event": "stream_expiry", "deleted": delete, "streams": expired}))
                await sweep(pool)
                await unhide(pool, self.push)
                await purge_deleted(pool, storage)
                since_sweep = replace(stats, requeued=self._requeued)
                self._requeued = 0
                self.db_conditions = db_conditions(
                    since_sweep, await db.neon_stats(), await db.open_billing_alerts())
                # Last: it raises when LangGraph renamed a table, and the steps above still run.
                await db.sweep_orphan_checkpoints()
            return stats
        finally:
            await db.close()

    async def check_alerts(self, now) -> None:
        if self.alerts is None:
            return
        try:
            async with job_lock(self.queue.redis, ALERT_LOCK_KEY, ALERT_LOCK_S):
                await self._send_alerts(self.alerts, now)
        except LockBusy:
            return

    async def _send_alerts(self, alerts, now) -> None:
        await alerts.evaluate(
            {**await redis_conditions(self.queue, now), **self.db_conditions, **self.provider_conditions},
            now, redis=self.queue.redis)

    async def check_provider(self, _now) -> None:
        key = os.environ.get("OPENROUTER_API_KEY", "").strip()
        if self.alerts is None or self.client is None or not key:
            return
        base = os.environ.get("AI_BASE_URL", "").strip() or "https://openrouter.ai/api/v1"
        self.provider_conditions |= await provider_conditions(self.client, key, base)

    async def run_followups(self, now) -> None:
        """Due follow-ups: one call to core, which starts all that are due. Postgres is not read here."""
        if self.core is None:
            if not self._warned_no_core and await self.queue.followup_due(now):
                self._warned_no_core = True
                logger.warning("a follow-up is due but core cannot be called; "
                               "set CORE_ORIGIN, INTERNAL_API_SECRET and INTERNAL_JOB_TOKEN")
            return
        due = await self.queue.take_followups(now)
        if not due:
            return
        try:
            await self.core.call("POST", "/api/v1/internal/notifications/followups-due", user_id="")
        except Exception as err:
            logger.warning("core did not run the due follow-ups: %s", type(err).__name__)
            for followup_id, attempts in due:
                if attempts < FOLLOWUP_RETRIES:
                    await self.queue.book_followup(followup_id, now.timestamp() + FOLLOWUP_RETRY_S, attempts + 1)

    async def run_forever(self) -> None:
        import uvicorn
        app = kick_app(self)
        port = int(os.environ.get("DISPATCH_PORT", "8091"))
        server = uvicorn.Server(uvicorn.Config(app, host="0.0.0.0", port=port, log_level="info"))
        stop = asyncio.Event()

        tasks = self.start_periodic(stop)
        # uvicorn raises the signal again after it closed. Unhandled, that kills the process here,
        # in the middle of a send or between taking a follow-up and telling core.
        stop_on_signals(lambda: None)
        try:
            await server.serve()
        finally:
            stop.set()
            await self.stop_periodic(tasks)
            await self.close_kick_db()

    async def stop_periodic(self, tasks) -> None:
        """Each step that is running finishes; one still running after STOP_WAIT_S is cancelled."""
        _, late = await asyncio.wait(tasks, timeout=STOP_WAIT_S)
        for task in late:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):  # cancelled just above
                await task

    def start_periodic(self, stop: asyncio.Event) -> list[asyncio.Task]:
        async def every(seconds: float, fn, *, at_once: bool = False) -> None:
            wait = 0 if at_once else seconds
            while not stop.is_set():
                try:
                    await asyncio.wait_for(stop.wait(), wait)
                except TimeoutError:
                    wait = seconds
                    try:
                        await fn(self.now())
                    except Exception:
                        logger.exception("dispatcher periodic task failed")

        return [
            spawn(every(SWEEP_CHECK_S, self.sweep_if_due), name="dispatcher.sweep"),
            spawn(every(ALERT_S, self.check_alerts), name="dispatcher.alerts"),
            spawn(every(BALANCE_S, self.check_provider), name="dispatcher.provider"),
            # At once: a kick sent while no dispatcher listened waits in the outbox for this tick.
            spawn(every(PROMOTE_S, self.tick, at_once=True), name="dispatcher.promote"),
            spawn(every(RELEASE_S, self.release_due), name="dispatcher.release"),
            spawn(every(PROMOTE_S, self.run_followups), name="dispatcher.followups"),
        ]

    async def _requeue_stale(self, db, running, now) -> int:
        ids = []
        beats = {}
        limits = heartbeat_limits()
        for row in running:
            beat = row["heartbeat_at"]
            if beat is None:
                continue
            limit = limits.get(row["type"], limits["chat"])
            if (now - beat).total_seconds() >= limit:
                ids.append(row["id"])
                beats[row["id"]] = beat
        if not ids:
            return 0
        # The dead worker's message may already be acked by a reclaimer that saw
        # RUNNING, so re-add explicitly instead of waiting for a rehydrate.
        for row in await db.mark_retry(ids, now, beats):
            if row["status"] == "DEAD":
                await self.queue.dead(row["id"], "heartbeat lost")
            else:
                await self.queue.add(row["queue"], UUID(str(row["id"])))
        return len(ids)

    async def _dispatch_outbox(self, db, now) -> int:
        async with self._outbox:
            return await self._move_outbox(db, now)

    async def _move_outbox(self, db, now) -> int:
        async with getattr(db, "transaction", contextlib.nullcontext)():
            return await self._move_rows(db, now)

    async def _move_rows(self, db, now) -> int:
        rows = await db.pending_outbox()
        for row in rows:
            job_id = UUID(str(row["job_id"]))
            run_after = row.get("run_after")
            if run_after is not None and run_after > now:
                # O-76: a congested queue waits in q:delayed, not on the stream.
                await self.queue.delay(row["queue"], job_id, run_after)
            else:
                await self.queue.add(row["queue"], job_id)
        if rows:
            await db.mark_dispatched([row["id"] for row in rows], now)
        return len(rows)

    async def _rehydrate(self, pending, now) -> int:
        delayed = await self.queue.delayed_job_ids()
        present: dict[str, set[str]] = {}
        limits = visibility_limits()
        added = 0
        for row in pending:
            job_id = str(row["id"])
            queue = row["queue"]
            if job_id in delayed:
                continue
            updated = row.get("updated_at")
            if updated is None:
                continue
            limit = limits.get(queue, limits["q:chat"])
            if (now - updated).total_seconds() < limit:
                continue
            if queue not in present:
                present[queue] = await self.queue.live_job_ids(queue, QUEUE_GROUPS.get(queue, "ai"))
            if job_id in present[queue]:
                continue
            await self.queue.add(queue, UUID(job_id))
            present[queue].add(job_id)
            added += 1
        return added


def kick_app(dispatcher: Dispatcher) -> FastAPI:
    from app.api.routers.admin_queue import admin_router

    app = FastAPI()
    app.include_router(admin_router(dispatcher))

    @app.get("/healthz")
    async def healthz():
        return {"ok": True}

    @app.post("/internal/kick")
    async def kick(request: Request):
        header = request.headers.get("x-push-dispatch-secret") or ""
        if not _secret_ok(header, dispatcher.secret):
            return JSONResponse(status_code=401, content={"error": {"code": "UNAUTHORIZED"}})
        await dispatcher.kick()
        return JSONResponse(status_code=200, content={"data": {"ok": True}})

    @app.post("/internal/followup")
    async def followup(request: Request):
        header = request.headers.get("x-push-dispatch-secret") or ""
        if not _secret_ok(header, dispatcher.secret):
            return JSONResponse(status_code=401, content={"error": {"code": "UNAUTHORIZED"}})
        try:
            body = await request.json()
            followup_id = str(UUID(str(body["id"])))
            run_at = datetime.fromisoformat(str(body["at"]))
        except (ValueError, KeyError, TypeError):
            return JSONResponse(status_code=400, content={"error": {"code": "VALIDATION_ERROR"}})
        await dispatcher.queue.book_followup(followup_id, run_at.timestamp() + FOLLOWUP_SLACK_S)
        return JSONResponse(status_code=200, content={"data": {"ok": True}})

    @app.post("/internal/server-error")
    async def server_error(request: Request):
        header = request.headers.get("x-push-dispatch-secret") or ""
        if not _secret_ok(header, dispatcher.secret):
            return JSONResponse(status_code=401, content={"error": {"code": "UNAUTHORIZED"}})
        await record_server_error(dispatcher.queue.redis, dispatcher.now())
        return JSONResponse(status_code=200, content={"data": {"ok": True}})

    @app.post("/internal/ai-balance")
    async def ai_balance(request: Request):
        """Core's hourly reading: {"usd": 12.3}, or {"error": "..."} when it could not read the balance."""
        if not _secret_ok(request.headers.get("x-push-dispatch-secret") or "", dispatcher.secret):
            return JSONResponse(status_code=401, content={"error": {"code": "UNAUTHORIZED"}})
        body = await request.json()
        usd = body.get("usd")
        ok = isinstance(usd, int | float) and not isinstance(usd, bool)
        await record_balance(dispatcher.queue.redis, dispatcher.now(), float(usd) if ok else None,
                             "" if ok else str(body.get("error") or "no balance in the report")[:200])
        return JSONResponse(status_code=200, content={"data": {"ok": True}})

    return app


def _secret_ok(header: str, secret: str) -> bool:
    if not secret or not header or len(header) != len(secret):
        return False
    return hmac.compare_digest(header, secret)
