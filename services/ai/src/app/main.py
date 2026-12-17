from __future__ import annotations

import asyncio
import os
from collections.abc import AsyncIterator
from contextlib import AsyncExitStack, asynccontextmanager
from dataclasses import dataclass, field
from typing import Any

from fastapi import FastAPI
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException

from app.api.errors import (
    BodyLimitMiddleware,
    RequestIDMiddleware,
    domain_error_handler,
    http_error_handler,
    unhandled_error_handler,
    validation_error_handler,
)
from app.api.gateway_secret import SharedSecretMiddleware
from app.api.middleware import ApiMiddleware
from app.api.routers import (
    ai,
    applications,
    approvals,
    bots,
    conversations,
    documents,
    evidence,
    internal,
    interviews,
    jobs,
    me,
    operations,
    projects,
)
from app.api.routers.evidence import MAX_SOURCE_BYTES
from app.config import Config, load_config, require_core_notify
from app.db import DB, NotFoundError, create_pool, migrations_dir, run_migrations
from app.domain.errors import DomainError
from app.domain.services.ai import AIGate, AIService
from app.domain.services.application import ApplicationService
from app.domain.services.approval import ApprovalService
from app.domain.services.auth import AuthService
from app.domain.services.conversation import ConversationService
from app.domain.services.document import DocumentService
from app.domain.services.evidence import EvidenceService
from app.domain.services.experiment import ExperimentService
from app.domain.services.interview import InterviewService
from app.domain.services.job import JobService
from app.domain.services.operation import OperationService
from app.domain.services.project import ProjectService
from app.domain.services.resume_workflow import ResumeWorkflowService
from app.harness.personal.site_tools import BROWSER as SITE_BROWSER
from app.infrastructure.openai_client import OpenAIClient
from app.infrastructure.store_auth import IdempotencyStore, UserStore
from app.infrastructure.store_evidence import SourceStore
from app.jobs import runs_local_chat_worker
from app.observability import (
    init_observability,
    instrument_fastapi_app,
    shutdown_observability,
)


@dataclass(slots=True, frozen=True)
class ConfigView:
    gmail_beta: bool = False
    managed_ai: bool = False
    job_site_adapters: dict[str, Any] = field(default_factory=dict)


@dataclass(slots=True)
class Deps:
    auth: AuthService
    evidence: EvidenceService
    jobs: JobService
    applications: ApplicationService
    documents: DocumentService
    projects: ProjectService
    interviews: InterviewService
    conversations: ConversationService
    resume_workflow: ResumeWorkflowService
    approvals: ApprovalService
    operations: OperationService
    ai: AIService
    experiments: ExperimentService
    sources: SourceStore
    idem: IdempotencyStore
    cfg: ConfigView
    config: Config
    storage_dir: str


def _healthz() -> JSONResponse:
    return JSONResponse(content={"data": {"status": "ok"}}, status_code=200)


async def ensure_ready(app: FastAPI, cfg: Config | None = None) -> None:
    if getattr(app.state, "deps", None) is not None:
        return
    lock = getattr(app.state, "_ready_lock", None)
    if lock is None:
        lock = app.state._ready_lock = asyncio.Lock()
    async with lock:
        if getattr(app.state, "deps", None) is not None:
            return
        cfg = cfg or load_config()
        require_core_notify(cfg)
        await _bootstrap(app, cfg)


async def _bootstrap(app: FastAPI, cfg: Config) -> None:
    # Everything opened here is closed in reverse order by _shutdown, or
    # right away if a later step (migrations, seeding) raises.
    async with AsyncExitStack() as stack:
        pool = await create_pool(cfg.database_url)
        stack.push_async_callback(pool.close)
        db = DB(pool)
        migrations = migrations_dir()
        if migrations.is_dir() and os.environ.get("RUN_MIGRATIONS", "1") != "0":
            await run_migrations(pool, str(migrations))
        if cfg.app_env == "development" and cfg.dev_auth_token:
            try:
                await UserStore(db).get(cfg.dev_user_id)
            except NotFoundError:
                await UserStore(db).upsert_dev_user(cfg.dev_user_id)

        openai = OpenAIClient(base_url=cfg.ai_base_url, config=cfg)
        stack.push_async_callback(openai.aclose)

        gate = AIGate(db, cfg.managed_ai_key, openai, config=cfg)
        auths = AuthService(db, cfg.app_env, cfg.dev_auth_token, cfg.dev_user_id)
        approvals = ApprovalService(db)
        evidence_svc = EvidenceService(db)
        applications = ApplicationService(db, approvals,
                                          cfg.job_site_adapters)
        jobs_svc = JobService(db, approvals, gate)
        documents = DocumentService(db, approvals, gate)
        projects = ProjectService(db, approvals, gate)
        interviews = InterviewService(db, gate)
        ai_svc = AIService(db, gate)
        operations = OperationService(db, evidence_svc)
        experiments_svc = ExperimentService(db)
        await experiments_svc.seed(cfg.experiments)

        conversations = ConversationService(
            db, gate, await _chat_checkpointer(cfg, stack), documents,
            jobs_svc, applications)
        conversations.jobs.audience = getattr(app.state, "audience", None)
        if runs_local_chat_worker():
            await conversations.start_worker()
            stack.push_async_callback(conversations.stop_worker)
        resume_workflow = ResumeWorkflowService(
            db, applications, jobs_svc, documents, evidence_svc, approvals)
        view = ConfigView(
            gmail_beta=cfg.gmail_beta, managed_ai=bool(cfg.managed_ai_key),
            job_site_adapters=cfg.job_site_adapters)
        app.state.deps = Deps(
            auth=auths, evidence=evidence_svc, jobs=jobs_svc,
            applications=applications, documents=documents,
            projects=projects, interviews=interviews,
            conversations=conversations, resume_workflow=resume_workflow,
            approvals=approvals,
            operations=operations, ai=ai_svc, experiments=experiments_svc,
            sources=SourceStore(db),
            idem=IdempotencyStore(db), cfg=view, config=cfg,
            storage_dir=cfg.storage_dir)
        app.state.db = db
        app.state.exit_stack = stack.pop_all()


async def _chat_checkpointer(cfg: Config, stack: AsyncExitStack) -> Any:
    if os.environ.get("CHECKPOINTER") == "memory":
        from langgraph.checkpoint.memory import MemorySaver
        return MemorySaver()
    from app.db import open_chat_checkpointer
    saver, saver_pool = await open_chat_checkpointer(cfg.database_url)
    stack.push_async_callback(saver_pool.close)
    return saver


async def _shutdown(app: FastAPI) -> None:
    try:
        await SITE_BROWSER.close()
    finally:
        stack: AsyncExitStack | None = getattr(app.state, "exit_stack", None)
        app.state.exit_stack = None
        if stack is not None:
            await stack.aclose()


API_ROUTERS = (
    evidence.router, jobs.router, applications.router, documents.router, projects.router,
    interviews.router, conversations.router, bots.router, approvals.router, operations.router,
    ai.router, me.router,
)


def create_app(
    cfg: Config | None = None, *, routers=API_ROUTERS, audience: str | None = None,
) -> FastAPI:
    """`routers` are the /api/v1 routes this service answers. `audience` is whose chat jobs its
    in-process worker claims ("personal", "company"); None claims every one."""
    init_observability(
        os.environ.get("OTEL_SERVICE_NAME", "").strip() or "push-be-ai", fastapi=True
    )

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        await ensure_ready(app, cfg)
        try:
            yield
        finally:
            await _shutdown(app)
            shutdown_observability()

    app = FastAPI(lifespan=lifespan)
    app.state.audience = audience
    app.add_exception_handler(DomainError, domain_error_handler)
    app.add_exception_handler(RequestValidationError, validation_error_handler)
    app.add_exception_handler(HTTPException, http_error_handler)
    app.add_exception_handler(Exception, unhandled_error_handler)

    app.add_middleware(ApiMiddleware)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=[
            "tauri://localhost", "http://tauri.localhost",
            "https://tauri.localhost"],
        allow_origin_regex=r"https?://(localhost|127\.0\.0\.1)(:\d+)?",
        allow_credentials=True,
        allow_headers=["Origin", "Content-Type", "Accept", "Authorization",
                       "Idempotency-Key", "X-Request-Id"],
        allow_methods=["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"])
    app.add_middleware(BodyLimitMiddleware, limit=MAX_SOURCE_BYTES)
    app.add_middleware(SharedSecretMiddleware)
    app.add_middleware(RequestIDMiddleware)

    for r in routers:
        app.include_router(r, prefix="/api/v1")
    app.include_router(internal.router)

    app.get("/healthz")(_healthz)
    app.get("/api/v1/healthz")(_healthz)
    instrument_fastapi_app(app)
    return app


app = create_app()
