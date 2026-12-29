from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

from langchain_core.messages import AIMessage
from langgraph.checkpoint.memory import MemorySaver
from langgraph.types import Command

from app.harness import chat_turn
from app.harness.personal.resume.graph import build_resume_graph
from app.harness.personal.resume.posting_input import _remember_pasted_posting
from app.harness.personal.resume.saved_posting import save_posting
from app.harness.registry import REGISTRY
from app.harness.runtime import HarnessRuntime
from app.infrastructure.store_jobs import stored_source_text
from tests.harness_fakes import CONV, USER, Rows, service
from tests.test_harness_resume import _Approvals, _base, _config
from tests.test_read_failure import _VALID_POSTING, _Reread
from tests.test_resume_flow_decisions import _events


class _FakeQuery:
    def __init__(self, db: _FakeDb):
        self.db = db

    async def fetchrow(self, sql, *args):
        self.db.fetchrows.append((sql, args))
        if self.db.error is not None:
            raise self.db.error
        return self.db.row

    async def execute(self, sql, *args):
        self.db.executed.append((sql, args))
        return "INSERT 0 1"


class _FakeDb:
    def __init__(self, row=None, error: Exception | None = None):
        self.row = row
        self.error = error
        self.fetchrows: list[tuple[str, tuple]] = []
        self.executed: list[tuple[str, tuple]] = []

    def q(self):
        return _FakeQuery(self)


def _body(**overrides):
    body = {
        "company": "예시랩",
        "title": "백엔드 개발자",
        "required": ["Python 3년"],
        "preferred": ["Kafka"],
        "keywords": ["Python", "Kafka"],
    }
    body.update(overrides)
    return body


async def test_url_page_inserts_once_with_url_source():
    db = _FakeDb()
    user_id = str(uuid4())

    job_id = await save_posting(db, user_id, {"https://jobs.example/1": "공고 본문"}, _body())

    assert job_id is not None
    assert str(UUID(job_id)) == job_id
    assert len(db.fetchrows) == 1
    assert "source_url = $2" in db.fetchrows[0][0]
    assert len(db.executed) == 1
    sql, args = db.executed[0]
    assert "INSERT INTO jobs" in sql
    assert str(args[0]) == job_id
    assert args[1] == UUID(user_id)
    assert args[2:7] == ("예시랩", "백엔드 개발자", "URL", "https://jobs.example/1", "공고 본문")


def test_url_source_text_is_capped_and_pasted_text_is_not():
    assert stored_source_text("URL", "가" * 5000) == "가" * 2000
    assert stored_source_text("DOM", "가" * 5000) == "가" * 2000
    assert stored_source_text("TEXT", "가" * 5000) == "가" * 5000


async def test_url_posting_stores_at_most_2000_characters():
    db = _FakeDb()
    text = "가" * 5000

    job_id = await save_posting(db, str(uuid4()), {"https://jobs.example/1": text}, _body())

    assert job_id is not None
    _, args = db.executed[0]
    assert args[4] == "URL"
    assert args[6] == "가" * 2000


async def test_pasted_text_posting_is_not_capped():
    db = _FakeDb()
    text = "가" * 5000

    job_id = await save_posting(db, str(uuid4()), {"붙여넣은 공고": text}, _body())

    assert job_id is not None
    _, args = db.executed[0]
    assert args[4] == "TEXT"
    assert args[6] == text


async def test_same_url_with_existing_row_returns_it_without_insert():
    existing = uuid4()
    db = _FakeDb(row={"id": existing})

    job_id = await save_posting(db, str(uuid4()), {"https://jobs.example/1": "공고 본문"}, _body())

    assert job_id == str(existing)
    assert db.executed == []


async def test_pasted_text_inserts_text_source_without_url():
    db = _FakeDb()

    job_id = await save_posting(db, str(uuid4()), {"붙여넣은 공고": "공고 텍스트"}, _body())

    assert job_id is not None
    assert len(db.executed) == 1
    _, args = db.executed[0]
    assert args[4] == "TEXT"
    assert args[5] is None
    assert args[6] == "공고 텍스트"
    dedupe_sql, dedupe_args = db.fetchrows[0]
    assert "source_kind = 'TEXT'" in dedupe_sql
    assert dedupe_args[1] == "공고 텍스트"


async def test_body_without_company_returns_none_and_runs_no_sql():
    db = _FakeDb()
    body = _body()
    del body["company"]

    assert await save_posting(db, str(uuid4()), {"https://jobs.example/1": "공고"}, body) is None
    assert db.fetchrows == []
    assert db.executed == []


async def test_db_raising_on_fetchrow_returns_none():
    db = _FakeDb(error=RuntimeError("boom"))

    assert await save_posting(db, str(uuid4()), {"https://jobs.example/1": "공고"}, _body()) is None
    assert db.executed == []


class _JobsDb:
    """The jobs table's two dedupe lookups, so a second save of one text finds the first row."""

    def __init__(self):
        self.jobs: list[dict] = []
        self.executed: list[tuple[str, tuple]] = []

    def q(self):
        return self

    async def fetchrow(self, sql, *args):
        if "source_url = $2" in sql:
            found = next((row for row in self.jobs if row["source_url"] == args[1]), None)
        else:
            found = next(
                (row for row in self.jobs
                 if row["source_kind"] == "TEXT" and row["source_text"] == args[1]),
                None,
            )
        return {"id": found["id"]} if found else None

    async def execute(self, sql, *args):
        self.executed.append((sql, args))
        self.jobs.append({
            "id": args[0],
            "source_kind": args[4],
            "source_url": args[5],
            "source_text": args[6],
        })
        return "INSERT 0 1"


async def test_pasted_text_uses_the_first_line_as_title():
    db = _JobsDb()
    text = "예시랩 백엔드 채용\n주요 업무\n- 결제 API"

    job_id = await _remember_pasted_posting(
        db, str(uuid4()), {"inputs": {}, "analysis": {}}, text
    )

    assert job_id is not None
    _, args = db.executed[0]
    assert args[3] == "예시랩 백엔드 채용"
    assert args[4:7] == ("TEXT", None, text)


async def test_pasted_text_with_posting_id_is_not_saved():
    db = _JobsDb()
    state = {"inputs": {"postingId": str(uuid4())}, "analysis": {}}

    assert await _remember_pasted_posting(db, str(uuid4()), state, "공고\n본문") is None
    assert db.executed == []


async def test_same_pasted_text_twice_inserts_one_row():
    db = _JobsDb()
    user_id = str(uuid4())
    state = {"inputs": {}, "analysis": {}}
    text = "예시랩 백엔드 채용\n주요 업무"

    first = await _remember_pasted_posting(db, user_id, state, text)
    second = await _remember_pasted_posting(db, user_id, state, text)

    assert first == second
    assert len(db.executed) == 1


async def _steer_rows(monkeypatch, *, resume: dict, text: str) -> Rows:
    snapshot = SimpleNamespace(
        values={"resume": resume, "messages": [AIMessage(content="답")]}, tasks=(), next=())

    class FakeGraph:
        async def aget_state(self, config, subgraphs=False):
            return snapshot

    async def stream(self, graph, state, config, stream_mode):
        return
        yield

    async def persist(self, *args, **kwargs):
        return None

    monkeypatch.setattr(HarnessRuntime, "_stream_graph", stream)
    monkeypatch.setattr(HarnessRuntime, "_persist", persist)
    rows = Rows({"company_id": None, "resume_state": resume})
    runtime = HarnessRuntime(service(rows))
    payload = {
        "text": text,
        "user_id": str(USER),
        "conversation_id": str(CONV),
        "job_id": str(uuid4()),
        "access_mode": "ALWAYS_ASK",
        "ai": None,
        "context": {},
    }
    _ = [
        item
        async for item in chat_turn.chat_turn(
        runtime, FakeGraph(), payload, {"resume_state": resume}, {}, None, None, {},
            REGISTRY["personal"],
        )
    ]
    return rows


async def test_first_message_pasted_posting_is_saved_once(monkeypatch):
    monkeypatch.setattr("app.harness.chat_turn.about_flow", AsyncMock(return_value=True))
    text = "예시랩 백엔드 채용\n주요 업무\n- 결제 API\n이 공고로 이력서 분석해 줘"
    rows = await _steer_rows(
        monkeypatch,
        resume={"status": "active", "phase": "analyze", "inputs": {}},
        text=text,
    )

    inserts = [(sql, args) for sql, args in rows.executed if "INSERT INTO jobs" in sql]
    assert len(inserts) == 1
    _, args = inserts[0]
    assert args[4:7] == ("TEXT", None, text)


async def test_pasted_answer_to_read_failed_gate_is_saved_once():
    db = _Approvals()
    graph = build_resume_graph(MemorySaver(), model=_Reread(), db=db)
    config = _config()
    user_id = str(uuid4())
    state = _base(
        phase="analyze",
        inputs={"pages": {"https://moapay.kr/jobs/1": "blocked"}},
        user_id=user_id,
    )
    await _events(graph, state, config)

    await _events(graph, Command(resume={"text": _VALID_POSTING}), config)

    inserts = [(sql, args) for sql, args in db.calls if "INSERT INTO jobs" in sql]
    assert len(inserts) == 1
    _, args = inserts[0]
    assert args[1] == UUID(user_id)
    assert args[2:7] == ("모아페이", "백엔드 엔지니어", "TEXT", None, _VALID_POSTING)


async def test_posting_language_follows_the_text_on_an_english_turn():
    from app.harness.reply_lang import turn_lang

    token = turn_lang.set("en")
    try:
        db = _FakeDb()
        await save_posting(
            db, str(uuid4()), {"https://jobs.example/en": "Backend engineer"}, _body())
        assert db.executed[-1][1][-1] == "en"
        await save_posting(db, str(uuid4()), {"pasted": "백엔드 개발자"}, _body())
        assert db.executed[-1][1][-1] == "ko"
    finally:
        turn_lang.reset(token)
