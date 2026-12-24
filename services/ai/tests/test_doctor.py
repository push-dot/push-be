import asyncio
from datetime import UTC, datetime

import httpx
import pytest
from fastapi.testclient import TestClient

from app.queue import doctor
from app.queue.dispatcher import Dispatcher, kick_app
from app.queue.streams import StreamQueue

NOW = datetime(2026, 10, 22, 12, 0, tzinfo=UTC)
TOKEN = "admin-secret"
DSN = "postgresql://user:pw@db.test/push"


class FakeDb:
    def __init__(self, error=None, delay=0):
        self.conn = self
        self.error = error
        self.delay = delay
        self.closed = 0
        self.access = []

    async def fetchval(self, sql):
        assert sql == "SELECT 1"
        if self.delay:
            await asyncio.sleep(self.delay)
        if self.error:
            raise self.error
        return 1

    async def close(self):
        self.closed += 1

    async def log_admin_access(self, operator, method, path, status, detail):
        self.access.append((operator, method, path, status))


class FakeRedis:
    def __init__(self, error=None):
        self.error = error

    async def ping(self):
        if self.error:
            raise self.error
        return True


def make_dispatcher(db=None, redis=None, client=None):
    db = db or FakeDb()

    async def open_db():
        return db

    dispatcher = Dispatcher(StreamQueue(redis or FakeRedis()), open_db, "kick",
                            admin_token=TOKEN, client=client, now=lambda: NOW)
    return dispatcher, db


def transport(*, resend=200, sms=200, model=200):
    def handler(request):
        if request.url.host == "api.resend.com":
            assert request.url.path == "/domains"
            assert request.headers["authorization"] == "Bearer re_test_key"
            return httpx.Response(resend)
        if request.url.host == "dispatch.test":
            assert request.url.path == "/sms-api/healthz"
            return httpx.Response(sms)
        if request.url.host == "openrouter.ai":
            assert request.url.path == "/api/v1/key"
            assert request.headers["authorization"] == "Bearer or_test_key"
            return httpx.Response(model)
        raise AssertionError(f"unexpected URL {request.url}")

    return httpx.MockTransport(handler)


@pytest.fixture
def doctor_env(monkeypatch):
    monkeypatch.setenv("RESEND_API_KEY", "re_test_key")
    monkeypatch.setenv("DISPATCH_HOST", "dispatch.test")
    monkeypatch.setenv("OPENROUTER_API_KEY", "or_test_key")
    monkeypatch.setenv("DATABASE_URL", DSN)


async def test_all_checks_run_together_and_are_ok(doctor_env):
    async with httpx.AsyncClient(transport=transport()) as client:
        dispatcher, db = make_dispatcher(client=client)
        result = await doctor.run_doctor(dispatcher, client)
    assert result == {"checks": {"db": "ok", "queue": "ok", "mail": "ok",
                                 "sms": "ok", "r2": "ok", "model": "ok"}, "ok": True}
    assert db.closed == 1


def test_doctor_endpoint_answers_data_and_is_access_logged(doctor_env):
    client = httpx.AsyncClient(transport=transport())
    dispatcher, db = make_dispatcher(client=client)
    http = TestClient(kick_app(dispatcher))
    res = http.get("/admin/doctor", headers={"authorization": f"Bearer {TOKEN}"})
    assert res.status_code == 200
    assert res.json() == {"data": {"checks": {"db": "ok", "queue": "ok", "mail": "ok",
                                               "sms": "ok", "r2": "ok", "model": "ok"},
                                   "ok": True}}
    assert db.access[-1] == ("owner", "GET", "/admin/doctor", 200)


@pytest.mark.parametrize("broken", ["db", "queue", "mail", "sms", "r2", "model"])
async def test_one_broken_dependency_fails_alone(doctor_env, monkeypatch, broken):
    db = FakeDb(error=RuntimeError("db down")) if broken == "db" else FakeDb()
    redis = FakeRedis(error=RuntimeError("redis down")) if broken == "queue" else FakeRedis()
    if broken == "r2":
        async def r2_down(*args, **kwargs):
            raise RuntimeError("r2 down")

        monkeypatch.setattr(doctor.files, "_request", r2_down)
    statuses = {"resend": 200, "sms": 200, "model": 200}
    if broken == "mail":
        statuses["resend"] = 500
    elif broken == "sms":
        statuses["sms"] = 503
    elif broken == "model":
        statuses["model"] = 401
    async with httpx.AsyncClient(transport=transport(**statuses)) as client:
        dispatcher, _ = make_dispatcher(db=db, redis=redis, client=client)
        result = await doctor.run_doctor(dispatcher, client)
    assert result["checks"][broken] == "fail"
    assert [name for name, state in result["checks"].items() if state == "fail"] == [broken]
    assert result["ok"] is False


async def test_a_check_slower_than_the_limit_fails(doctor_env, monkeypatch):
    monkeypatch.setattr(doctor, "TIMEOUT_S", 0.5)
    async with httpx.AsyncClient(transport=transport()) as client:
        dispatcher, _ = make_dispatcher(db=FakeDb(delay=5), client=client)
        result = await doctor.run_doctor(dispatcher, client)
    assert result["checks"]["db"] == "fail"
    assert all(state == "ok" for name, state in result["checks"].items() if name != "db")


async def test_missing_env_is_skipped(monkeypatch):
    for name in ("RESEND_API_KEY", "DISPATCH_HOST", "OPENROUTER_API_KEY",
                 "R2_ENDPOINT", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_FILES_BUCKET"):
        monkeypatch.delenv(name, raising=False)
    dispatcher, _ = make_dispatcher()
    result = await doctor.run_doctor(dispatcher, None)
    assert result == {"checks": {"db": "ok", "queue": "ok", "mail": "skipped",
                                 "sms": "skipped", "r2": "skipped", "model": "skipped"},
                      "ok": True}


def test_response_never_contains_tokens_keys_dsn_or_exception_text(doctor_env, monkeypatch):
    monkeypatch.setenv("DATABASE_URL", DSN)
    db = FakeDb(error=RuntimeError(f"could not connect to {DSN}"))
    client = httpx.AsyncClient(transport=transport(resend=500, model=401))
    dispatcher, _ = make_dispatcher(db=db, client=client)
    http = TestClient(kick_app(dispatcher))
    res = http.get("/admin/doctor", headers={"authorization": f"Bearer {TOKEN}"})
    assert res.status_code == 200
    assert res.json()["data"]["checks"] == {"db": "fail", "queue": "ok", "mail": "fail",
                                            "sms": "ok", "r2": "ok", "model": "fail"}
    assert res.json()["data"]["ok"] is False
    for secret in (TOKEN, "re_test_key", "or_test_key", DSN, "could not connect"):
        assert secret not in res.text


def test_doctor_requires_an_operator_token(doctor_env):
    client = httpx.AsyncClient(transport=transport())
    dispatcher, _ = make_dispatcher(client=client)
    http = TestClient(kick_app(dispatcher))
    assert http.get("/admin/doctor").status_code == 401
    assert http.get("/admin/doctor",
                    headers={"authorization": "Bearer wrong"}).status_code == 401
