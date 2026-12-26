from __future__ import annotations

import asyncio
import logging
from typing import TYPE_CHECKING, Any
from uuid import UUID

from app.clock import utcnow
from app.db import DB
from app.domain import entities as ent
from app.domain.a2ui import CARD_KINDS, mint_sid, surfaces
from app.domain.employer_chat import turn_from_payload
from app.domain.errors import FAILED_REPLY, DomainError, missing_provider_key
from app.domain.managed_ai import with_managed_default
from app.domain.services.ai import AIGate
from app.domain.services.interview import InterviewService
from app.domain.ui_text import english_text
from app.framework.error_log import error_name
from app.framework.tasks import spawn
from app.harness.reply_lang import resolve_lang
from app.infrastructure.store_ai import AiUsageStore
from app.infrastructure.store_applications import ApplicationStore
from app.infrastructure.store_chat_jobs import ChatJobStore, assistant_message_id
from app.infrastructure.store_conversations import ConversationStore
from app.infrastructure.store_documents import DocumentStore
from app.infrastructure.store_evidence import EvidenceStore
from app.infrastructure.store_operations import OperationStore
from app.jobs import Scheduler, get_job_scheduler, set_job_scheduler
from app.queue.job_report import report_job
from app.rag.store import RagNodeStore

if TYPE_CHECKING:
    from app.domain.services.application import ApplicationService
    from app.domain.services.document import DocumentService
    from app.domain.services.job import JobService
    from app.harness.runtime import HarnessRuntime

_LIVE_EVENT_TYPES = frozenset(
    {
        "tool",
        "todo",
        "diff",
        "approval",
        "choice",
        "fit",
        "cancelled",
        "file",
        "result",
        "done",
        "think",
        "plan",
        "paper",
        "status",
        "notice",
        "codeSession",
        "request_secure_input",
        "request_secret_use",
    }
)


def done_payload(chunk: dict[str, Any]) -> dict[str, Any]:
    """The done row of a finished turn: its operation, and the materials it read when there are any."""
    from app.jsonutil import to_jsonable

    sources = chunk.get("sources")
    return {"operation": to_jsonable(chunk["operation"]), **({"sources": sources} if sources else {})}


def _live_event(chunk: dict[str, Any], job_id: UUID | str) -> tuple[str, dict[str, Any]] | None:
    kind = chunk.get("type")
    if kind not in _LIVE_EVENT_TYPES:
        return None
    # The employer flows' status lines have no phase and never reached a client. A status a client
    # reads always has one (harness/status.py).
    if kind == "status" and "phase" not in chunk:
        return None
    payload = {key: value for key, value in chunk.items() if key != "type"}
    if kind in CARD_KINDS:
        sid = mint_sid(kind, payload, str(job_id))
        if sid is not None:
            payload["sid"] = sid
        # Every version is stored so the gateway can answer A2UI-Version without calling Python.
        projections = surfaces(kind, payload)
        if projections is not None:
            payload["a2ui"] = projections
    return kind, payload


async def store_failed_reply(svc: object, job: dict[str, Any], text: str | None = None) -> None:
    """Leave the reply of a failed turn (fallback, or what was read before a cut), once per job."""
    # Twice: the person would otherwise see no answer at all.
    for last in (False, True):
        try:
            conversations = getattr(svc, "conversations", None)
            if conversations is None:
                return
            message_id = assistant_message_id(job["id"])
            exists = getattr(conversations, "message_exists", None)
            if exists is not None and await exists(message_id):
                return
            if text is None:
                payload = job.get("payload") or {}
                text = FAILED_REPLY
                if resolve_lang(str(payload.get("text") or ""), payload.get("lang")) == "en":
                    text = english_text(text)
            await conversations.create_message(ent.Message(
                id=message_id, user_id=job["user_id"], conversation_id=job["conversation_id"],
                role="ASSISTANT", text=text, attachments=[], operation_id=None,
                created_at=utcnow()))
            return
        except Exception:
            if last:
                logging.getLogger(__name__).exception("failed reply save failed")


IDLE_MIN_S = 1.0
IDLE_MAX_S = 60.0
# shortcut: 60s claim keeps Neon compute warm (suspend needs 5 min quiet), raise IDLE_MAX_S past 300 when a lost wake may wait that long
STALE_SWEEP_S = 15 * 60
MAX_INFLIGHT_JOBS = 4


def next_idle_delay(current: float, *, reset: bool) -> float:
    if reset:
        return IDLE_MIN_S
    doubled = current * 2
    if doubled > IDLE_MAX_S:
        return IDLE_MAX_S
    return doubled


def _loop_time() -> float:
    return asyncio.get_running_loop().time()


async def _wait(event: asyncio.Event, delay: float) -> bool:
    try:
        await asyncio.wait_for(event.wait(), delay)
    except TimeoutError:
        return False
    event.clear()
    return True


class ConversationService:
    def __init__(
        self,
        db: DB,
        ai: AIGate,
        checkpointer: Any = None,
        document_svc: DocumentService | None = None,
        job_svc: JobService | None = None,
        application_svc: ApplicationService | None = None,
    ):
        self.db = db
        self.conversations = ConversationStore(db)
        self.applications = ApplicationStore(db)
        self.documents = DocumentStore(db)
        self.evidence = EvidenceStore(db)
        self.ops = OperationStore(db)
        self.ai = ai
        self.usage = AiUsageStore(db)
        self.jobs = ChatJobStore(db)
        self.nodes = RagNodeStore(db)
        self.document_svc = document_svc
        self.job_svc = job_svc
        self.application_svc = application_svc
        self.interviews = InterviewService(db, ai)
        self._sem = asyncio.Semaphore(MAX_INFLIGHT_JOBS)
        self._worker_task: asyncio.Task[None] | None = None
        self._inflight: set[asyncio.Task[None]] = set()
        self._wake = asyncio.Event()
        self._scheduler_installed = False
        self._prev_scheduler: Scheduler | None = None
        self._checkpointer = checkpointer

    @property
    def graph(self) -> HarnessRuntime:
        # LangGraph compile is the heavy import. Health and auth requests
        # never touch it; the first local chat message in an isolate does.
        from app.harness.runtime import HarnessRuntime

        runtime = getattr(self, "_harness_runtime", None)
        if runtime is None:
            runtime = HarnessRuntime(self)
            self._harness_runtime = runtime
        return runtime

    def wake(self) -> None:
        event = getattr(self, "_wake", None)
        if event is not None:
            event.set()

    async def _idle_pause(self, delay: float) -> float:
        woke = await _wait(self._wake, delay)
        return next_idle_delay(delay, reset=woke)

    async def start_worker(self) -> None:
        # A restarted process has no live Workflow. Age 0 recovers immediately.
        # The cron path keeps the long threshold so it cannot steal a run
        # that is still inside its step timeout.
        if getattr(self, "_wake", None) is None:
            self._wake = asyncio.Event()
        self._prev_scheduler = get_job_scheduler()

        async def _schedule(job_id: str, claim: str = "") -> None:
            self.wake()

        set_job_scheduler(_schedule)
        self._scheduler_installed = True
        try:
            recovered = await self.jobs.reset_stale(0)
            if recovered:
                logging.getLogger(__name__).info("requeued %d stale chat jobs", recovered)
            self._worker_task = spawn(self._worker_loop(), name="conversation.worker_loop")
        except Exception:
            set_job_scheduler(self._prev_scheduler)
            self._scheduler_installed = False
            raise

    async def stop_worker(self) -> None:
        try:
            if task := self._worker_task:
                task.cancel()
                await asyncio.wait({task})
                if not task.cancelled() and (error := task.exception()):
                    logging.getLogger(__name__).warning(
                        "chat worker ended with %s", type(error).__name__)
                self._worker_task = None
            if self._inflight:
                await asyncio.gather(*self._inflight, return_exceptions=True)
        finally:
            if getattr(self, "_scheduler_installed", False):
                set_job_scheduler(getattr(self, "_prev_scheduler", None))
                self._scheduler_installed = False

    async def _worker_loop(self) -> None:
        log = logging.getLogger(__name__)
        if getattr(self, "_sem", None) is None:  # built with __new__ by idle_db_probe
            self._sem = asyncio.Semaphore(MAX_INFLIGHT_JOBS)
        delay = IDLE_MIN_S
        last_stale = _loop_time()
        while True:
            if _loop_time() - last_stale >= STALE_SWEEP_S:
                try:
                    await self.jobs.reset_stale()
                except Exception:
                    log.exception("chat job stale sweep failed")
                try:
                    from app.queue.admin import AdminJobs

                    await AdminJobs(self.db.q()).expire_approvals(utcnow())
                except Exception:
                    log.exception("approval expiry sweep failed")
                last_stale = _loop_time()
            # Claim only with a free run slot. A claimed job that waits for one
            # ages toward the stale sweep and would be requeued and run twice.
            await self._sem.acquire()
            try:
                job = await self.jobs.claim()
            except BaseException as err:
                self._sem.release()
                if not isinstance(err, Exception):
                    raise
                log.exception("chat job claim failed")
                delay = await self._idle_pause(delay)
                continue
            if job is None:
                self._sem.release()
                delay = await self._idle_pause(delay)
                continue
            delay = IDLE_MIN_S
            t = spawn(self._run_claimed(job), name="conversation.run_claimed")
            self._inflight.add(t)
            t.add_done_callback(self._inflight.discard)

    async def _run_claimed(self, job: dict[str, Any]) -> None:
        try:
            await self._run_job(job)
        finally:
            self._sem.release()

    async def _notify_ai_done(self, job: dict[str, Any], result: dict[str, Any] | None, outcome: str | None = None) -> None:
        try:
            from app.queue.done_notices import core_from_env, notify_turn_done

            core = getattr(self, "core", None)
            if core is None:
                core = core_from_env()
            if isinstance(job, dict) and "type" not in job:
                job = {**job, "type": "chat"}
            await notify_turn_done(core, job, result, outcome)
        except Exception:
            logging.getLogger(__name__).exception("AI_DONE insert failed")

    async def _store_failed_reply(self, job: dict[str, Any]) -> None:
        await store_failed_reply(self, job)

    async def _run_job(self, job: dict[str, Any]) -> None:
        log = logging.getLogger(__name__)
        job_id = job["id"]
        p = job["payload"]
        terminal = False
        operation_seen = False
        awaiting = None
        streamed = False
        try:
            async for mode, chunk in self.graph.astream(
                {
                    "user_id": job["user_id"],
                    "conversation_id": job["conversation_id"],
                    "text": p.get("text") or "",
                    "lang": p.get("lang"),
                    "system_note": bool(p.get("system_note")),
                    "context": p.get("context") or {},
                    "ai": with_managed_default(p.get("ai")),
                    "access_mode": p.get("access_mode") or "SUGGEST",
                    "operation": None,
                    "job_id": str(job_id),
                    "event_id": 0,
                    **turn_from_payload(p),
                    **({"resume": p["resume"]} if p.get("resume") else {}),
                },
                config={"configurable": {"thread_id": str(job["conversation_id"])}},
                stream_mode=["custom", "values"],
            ):
                if mode == "custom" and isinstance(chunk, dict):
                    if await self.jobs.status(job_id) == "CANCELLED":
                        terminal = True
                        break
                    if chunk.get("type") == "done" and chunk.get("awaiting"):
                        awaiting = chunk["awaiting"]
                    if "token" in chunk:
                        streamed = True
                        await self.jobs.emit(job_id, "token", {"text": chunk["token"]})
                    else:
                        live = _live_event(chunk, job_id)
                        if live is not None:
                            await self.jobs.emit(job_id, live[0], live[1])
                elif mode == "values" and chunk.get("operation"):
                    operation_seen = True
                    if await self.jobs.status(job_id) == "CANCELLED":
                        terminal = True
                        break
                    await self.jobs.emit(job_id, "done", done_payload(chunk))
            if not terminal:
                if await self.jobs.status(job_id) == "CANCELLED":
                    terminal = True
                else:
                    await self.jobs.finish(job_id, "DONE")
                    done = {"operationId": ""} if operation_seen else {}
                    if awaiting:
                        done = {"awaiting": awaiting}
                    await self._notify_ai_done(job, done)
                    terminal = True
        except DomainError as e:
            report_job(log, job, e)
            await self._drop_enqueued_user_message(job_id)
            await self.jobs.emit(
                job_id,
                "error",
                {"error": {"code": e.code, "message": e.message, "details": e.details}},
            )
            await self.jobs.finish(job_id, "FAILED", e.code)
            if not streamed:
                await self._store_failed_reply(job)
            await self._notify_ai_done(job, None, "failed")
            terminal = True
        except Exception as e:
            if missing_provider_key(e):
                report_job(log, job, e)
                await self.jobs.emit(
                    job_id,
                    "error",
                    {
                        "error": {
                            "code": "NOT_CONFIGURED",
                            "message": "managed AI is not configured",
                        }
                    },
                )
                await self.jobs.finish(job_id, "FAILED", "NOT_CONFIGURED")
                if not streamed:
                    await self._store_failed_reply(job)
                await self._notify_ai_done(job, None, "failed")
                terminal = True
            elif job["attempt"] < 3:
                log.warning("job retries type=chat id=%s attempt=%s: %s", job_id, job["attempt"], error_name(e))
                await self.jobs.requeue(job_id, 2.0 * job["attempt"])
            else:
                # The cause can hold SQL or provider text; only the job row keeps it.
                report_job(log, job, e)
                await self.jobs.emit(
                    job_id, "error", {"error": {"code": "INTERNAL", "message": "internal error"}}
                )
                await self.jobs.finish(job_id, "FAILED", str(e)[:500])
                if not streamed:
                    await self._store_failed_reply(job)
                await self._notify_ai_done(job, None, "failed")
                terminal = True

    async def _drop_enqueued_user_message(self, job_id: UUID) -> None:
        """A rejected chat must not keep the USER row written at enqueue."""
        from app.infrastructure.store_chat_jobs import user_message_id

        try:
            await self.conversations.delete_unlinked_user_message(user_message_id(job_id))
        except Exception:
            logging.getLogger(__name__).exception("user message rollback failed")
