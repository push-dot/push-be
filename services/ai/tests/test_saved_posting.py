from __future__ import annotations

from uuid import UUID, uuid4

from app.harness.personal.resume.saved_posting import save_posting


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
