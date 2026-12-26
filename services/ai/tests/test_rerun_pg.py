"""A job that runs again after a stop does not do its saved step twice, on a migrated Postgres.

CI test-db sets BILLING_PG_URL; elsewhere these tests skip.
"""

import contextlib
import os
from types import SimpleNamespace
from uuid import uuid4

import pytest

from app.browser.gateway import BrowserGateway
from app.domain.services.document import DocumentService
from app.harness.binding import bound_services
from app.harness.personal.resume.profile_document import save_edited_file, save_profile_document
from app.harness.personal.site_args import SiteSubmitArgs
from app.harness.personal.site_submit import site_submit
from app.workers.handlers.document import make_document
from app.workers.handlers.ingest import make_ingest
from tests.test_browser_gateway import URL as PAGE_URL
from tests.test_browser_gateway import FakeBrowser, session_for, wire

asyncpg = pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")


@pytest.fixture
async def db():
    from app.db import DB, _init_conn

    pool = await asyncpg.create_pool(URL, init=_init_conn, min_size=0, max_size=4)
    try:
        yield DB(pool)
    finally:
        await pool.close()


async def seed_user(db):
    user = uuid4()
    await db.q().execute(
        "INSERT INTO users (id, provider, provider_subject, display_name, plan) VALUES ($1, 'test', $2, 'a', 'PRO')",
        user, str(user))
    return user


def job_ctx(user, payload, job_id=None):
    async def heartbeat():
        pass

    return SimpleNamespace(job={"id": job_id or uuid4(), "user_id": str(user), "payload": payload}, heartbeat=heartbeat)


async def count(db, sql, *args) -> int:
    return await db.q().fetchval(sql, *args)


async def test_a_profile_fill_run_again_keeps_its_version_and_parses_no_second_draft(db):
    user = await seed_user(db)
    source, document = uuid4(), uuid4()
    await db.q().execute(
        "INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, ocr_text, text_quality) "
        "VALUES ($1, $2, 'a.pdf', 'application/pdf', 1, $3, 'p', $4, 'READABLE')",
        source, user, str(source), "경력\n결제 서버 장애를 줄인 백엔드 엔지니어입니다. " * 5)
    await db.q().execute(
        "INSERT INTO documents (id, user_id, title, kind, template, status) VALUES ($1, $2, 't', 'HUB_PROFILE', 'SIMPLE', 'DRAFT')",
        document, user)
    parsed = []

    async def parse_draft(text, **_kwargs):
        parsed.append(text)
        return {}

    ingest = make_ingest(db.q, None, None, parse_draft=parse_draft)
    ctx = job_ctx(user, {"sourceId": str(source), "profileDocumentId": str(document)})
    # The first run's result is dropped, as when the worker stops before it ends the job.
    await ingest(ctx)
    assert await ingest(ctx) == {"documentId": str(document)}
    assert len(parsed) == 1
    assert await count(db, "SELECT count(*) FROM document_versions WHERE document_id = $1", document) == 1


async def test_a_document_job_run_again_answers_the_saved_version_and_asks_for_its_ingest_again(db):
    user = await seed_user(db)
    document, evidence = uuid4(), uuid4()
    await db.q().execute(
        "INSERT INTO documents (id, user_id, title, kind, template, status) VALUES ($1, $2, 't', 'RESUME', 'SIMPLE', 'DRAFT')",
        document, user)
    await db.q().execute(
        "INSERT INTO career_evidence (id, user_id, kind, title, source_text) VALUES ($1, $2, 'PROJECT', 'p', '결제 서버를 고쳤어요')",
        evidence, user)
    ingests, checks = [], []

    class Gate:
        async def check(self, *_args):
            checks.append(1)

    class Core:
        async def call(self, method, path, **kwargs):
            ingests.append((path, kwargs["json"]))
            return {}

    class Approvals:
        async def require_evidence_use(self, *_args):
            pass

    documents = DocumentService(db, Approvals(), Gate())
    documents.core = Core()
    body = {"expectedRevision": 1, "evidenceIds": [str(evidence)]}
    ctx = job_ctx(user, {"documentId": str(document), "body": body})
    handle = make_document(documents)
    first = await handle(ctx)
    again = await handle(ctx)
    assert (again["operationId"], again["version"]["id"]) == (first["operationId"], first["version"]["id"])
    assert await count(db, "SELECT count(*) FROM document_versions WHERE document_id = $1", document) == 1
    assert ingests == [("/api/v1/internal/ingest", {"documentId": str(document)})] * 2
    assert len(checks) == 1


async def test_resume_saves_run_again_keep_one_document_and_file_each(db):
    user = await seed_user(db)

    class Gate:
        async def check(self, *_args):
            pass

    documents = DocumentService(db, None, Gate())
    state = {"user_id": str(user), "job_id": str(uuid4()), "draft_version": 1,
             "drafts": {"markdown": "# 이력서\n\n결제 서버를 고쳤어요."}}
    token = bound_services.set(SimpleNamespace(document_svc=documents, db=db))
    try:
        # Each run starts from the same state: the first one's ids never reached a checkpoint.
        first = await save_edited_file(db, dict(state), "이력서_수정.pdf")
        again = await save_edited_file(db, dict(state), "이력서_수정.pdf")
        assert (again["documentId"], again["stored"]) == (first["documentId"], True)
        assert await count(db, "SELECT count(*) FROM documents WHERE user_id = $1", user) == 1
        assert await count(db, "SELECT count(*) FROM document_versions WHERE user_id = $1", user) == 1
        assert await count(db, "SELECT count(*) FROM sources WHERE user_id = $1", user) == 1
        profile = await save_profile_document(dict(state))
        assert await save_profile_document(dict(state)) == profile
        assert profile != first["documentId"]
        assert await count(db, "SELECT count(*) FROM documents WHERE user_id = $1", user) == 2
        assert await count(db, "SELECT count(*) FROM document_versions WHERE user_id = $1", user) == 2
    finally:
        bound_services.reset(token)


class Stopped(BaseException):
    """The process ends: no handler of the code under test sees it."""


@pytest.mark.parametrize("stopped", [True, False])
async def test_a_submit_run_again_never_clicks_again(db, monkeypatch, stopped):
    monkeypatch.setenv("BOT_SITE_ACTIONS_ENABLED", "true")
    user = await seed_user(db)
    session = wire(monkeypatch, session_for())
    gateway = BrowserGateway(FakeBrowser(session))
    snap = await gateway.snapshot(session)

    def stop():
        if stopped:
            raise Stopped

    session._locators[2].on_click = stop
    ctx = SimpleNamespace(user_id=str(user), conversation_id=None, job_id="job-1", db=db)
    call = {"snapshot_id": snap["snapshot_id"], "label": "제출",
            "expected_form_hash": snap["form_hash"], "approval_id": str(uuid4())}
    with contextlib.suppress(Stopped):
        await gateway.submit_form(ctx, **call)
    # A restart has no open page.
    again = await BrowserGateway(SimpleNamespace(session_of=lambda _: None)).submit_form(ctx, **call)

    assert session._locators[2].clicks == 1
    assert again.get("error") == ("RESULT_UNKNOWN" if stopped else None)
    assert again.get("submitted") == (None if stopped else True)


async def test_a_site_submit_run_again_after_a_stop_does_not_click(db, monkeypatch):
    user = await seed_user(db)
    session = wire(monkeypatch, session_for())
    session._filled = {0: {"label": "이름", "value": "홍길동", "kind": "text"}}

    def stop():
        raise Stopped

    session._locators[2].on_click = stop
    ctx = SimpleNamespace(user_id=str(user), conversation_id=None, job_id="job-1", tool_call_id="call-1", db=db)
    args = SiteSubmitArgs(i=2, label="제출", url=PAGE_URL, fields=[{"label": "이름", "value": "홍길동", "kind": "text"}])
    with pytest.raises(Stopped):
        await site_submit(ctx, args)

    assert (await site_submit(ctx, args))["error"] == "RESULT_UNKNOWN"
    assert session._locators[2].clicks == 1
