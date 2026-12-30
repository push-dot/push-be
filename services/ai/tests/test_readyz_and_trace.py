"""M-90 readiness split and O-272 job_id trace propagation."""
from __future__ import annotations

import json
import logging
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient

from app.config import Config
from app.framework.log_event import TURN_DONE, log_event
from app.framework.trace import bind_trace_id, current_trace_id
from app.harness.core_client import CoreClient
from app.main import REQUIRED_ENV, create_app
from app.queue.streams import Message, StreamQueue
from app.queue.worker import Worker
from app.workers.handlers.notify import expo_push
from tests.queue_redis import GroupCheckedRedis as FakeRedis


class _Query:
    def __init__(self, fail: bool = False):
        self.fail = fail

    async def fetchval(self, sql):
        if self.fail:
            raise RuntimeError("postgres://user:secret@db.internal/push")
        return 1


class _DB:
    def __init__(self, fail: bool = False):
        self._query = _Query(fail)

    def q(self):
        return self._query


class _Redis:
    def __init__(self, fail: bool = False):
        self.fail = fail

    async def ping(self):
        if self.fail:
            raise RuntimeError("redis://:secret@redis.internal:6379/0")
        return True


def _app(*, db=True, redis=True, db_fails=False, redis_fails=False):
    app = create_app(Config())
    if db:
        app.state.db = _DB(db_fails)
    if redis:
        app.state.redis = _Redis(redis_fails)
    return app


@pytest.fixture
def ready_env(monkeypatch):
    for name in REQUIRED_ENV:
        monkeypatch.setenv(name, "set")
    monkeypatch.delenv("AI_SHARED_SECRET", raising=False)


def test_healthz_is_liveness_only_when_db_and_redis_are_down():
    client = TestClient(_app(db_fails=True, redis_fails=True))
    for path in ("/healthz", "/api/v1/healthz"):
        response = client.get(path)
        assert response.status_code == 200
        assert response.json() == {"ok": True}


def test_readyz_reports_every_check_ok(ready_env):
    response = TestClient(_app()).get("/readyz")
    assert response.status_code == 200
    assert response.json() == {"ok": True, "checks": {"db": "ok", "redis": "ok", "env": "ok"}}


def test_readyz_names_only_the_failed_db(ready_env):
    response = TestClient(_app(db_fails=True)).get("/readyz")
    assert response.status_code == 503
    assert response.json() == {"ok": False, "failed": ["db"]}
    assert "postgres://" not in response.text
    assert "secret" not in response.text
    assert "Traceback" not in response.text


def test_readyz_names_only_the_failed_redis(ready_env):
    response = TestClient(_app(redis_fails=True)).get("/readyz")
    assert response.status_code == 503
    assert response.json() == {"ok": False, "failed": ["redis"]}
    assert "redis://" not in response.text
    assert "secret" not in response.text


def test_readyz_fails_env_without_leaking_values(ready_env, monkeypatch):
    monkeypatch.delenv("CORE_ORIGIN")
    response = TestClient(_app()).get("/readyz")
    assert response.status_code == 503
    assert response.json() == {"ok": False, "failed": ["env"]}
    assert "set" not in response.text


def test_readyz_without_a_db_handle_is_not_ready(ready_env):
    response = TestClient(_app(db=False)).get("/readyz")
    assert response.status_code == 503
    assert response.json() == {"ok": False, "failed": ["db"]}


def test_bind_trace_id_sets_and_restores_the_current_id():
    assert current_trace_id() is None
    with bind_trace_id("job-1"):
        assert current_trace_id() == "job-1"
    assert current_trace_id() is None


def test_bind_trace_id_can_be_called_without_with():
    bind_trace_id("job-2")
    try:
        assert current_trace_id() == "job-2"
    finally:
        bind_trace_id(None)
    assert current_trace_id() is None


def test_log_event_adds_the_bound_trace_id(caplog):
    with caplog.at_level(logging.INFO, logger="app.events"), bind_trace_id("job-3"):
        payload = log_event(TURN_DONE, jobId="job-3")
    assert payload["trace_id"] == "job-3"
    record = json.loads(caplog.records[-1].message)
    assert record["trace_id"] == "job-3"


def test_log_event_keeps_an_explicit_trace_id_and_omits_it_when_unbound():
    with bind_trace_id("job-bound"):
        assert log_event(TURN_DONE, trace_id="explicit")["trace_id"] == "explicit"
    assert "trace_id" not in log_event(TURN_DONE)


async def test_core_client_sends_the_bound_trace_id():
    seen: dict[str, httpx.Headers] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["headers"] = request.headers
        return httpx.Response(200, json={"data": {}})

    client = CoreClient("https://core.example", "secret", transport=httpx.MockTransport(handler))
    with bind_trace_id("job-4"):
        await client.call(
            "POST",
            "/api/v1/internal/notifications/ai-done",
            user_id=str(uuid4()),
            json={},
        )
    assert seen["headers"]["x-trace-id"] == "job-4"


async def test_a_core_call_without_a_transport_uses_the_shared_tls_context(monkeypatch):
    from app.framework.tls import tls_context

    opened: list[dict] = []

    class Fake:
        def __init__(self, **kwargs):
            opened.append(kwargs)

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return None

        def build_request(self, method, url, headers, content):
            return httpx.Request(method, url, headers=headers, content=content)

        async def send(self, request):
            return httpx.Response(204, request=request)

    monkeypatch.setattr("app.framework.tls.httpx.AsyncClient", Fake)
    await CoreClient("https://core.example", "secret").call(
        "POST", "/api/v1/internal/notifications/ai-done", user_id=str(uuid4()), json={})
    assert opened[0]["verify"] is tls_context()
    assert "transport" not in opened[0]
    assert tls_context() is tls_context()


async def test_core_client_omits_the_header_without_a_binding():
    seen: dict[str, httpx.Headers] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["headers"] = request.headers
        return httpx.Response(200, json={"data": {}})

    client = CoreClient("https://core.example", "secret", transport=httpx.MockTransport(handler))
    await client.call(
        "POST",
        "/api/v1/internal/notifications/ai-done",
        user_id=str(uuid4()),
        json={},
    )
    assert "x-trace-id" not in seen["headers"]


class _ExpoResponse:
    status_code = 200

    def json(self):
        return {"data": [{"status": "ok", "id": "ticket-1"}]}


class _ExpoClient:
    def __init__(self):
        self.headers: dict = {}

    async def post(self, url, json=None, headers=None):
        self.headers = headers or {}
        return _ExpoResponse()


async def test_expo_push_sends_and_logs_the_bound_trace_id(caplog):
    client = _ExpoClient()
    push = expo_push("token", client)
    with caplog.at_level(logging.INFO), bind_trace_id("job-5"):
        assert await push([{"app": "push", "to": "device"}]) == 1
    assert client.headers["X-Trace-Id"] == "job-5"
    logged = [json.loads(r.message) for r in caplog.records if r.message.startswith("{")]
    assert any(row.get("event") == "expo.push" and row.get("trace_id") == "job-5" for row in logged)


async def test_worker_binds_the_job_id_for_handlers_and_log_event():
    job_id = uuid4()
    job = {
        "id": job_id,
        "type": "test",
        "user_id": uuid4(),
        "queue": "q:test",
        "payload": {},
        "attempts": 0,
        "status": "QUEUED",
    }

    class Jobs:
        async def claim(self, claimed_id, now):
            return dict(job)

        async def finish(self, finished_id, result, now):
            return None

        async def touch(self, touched_id, now):
            return True

        async def emit(self, emitted_id, kind, payload):
            return None

    seen: dict = {}

    async def handler(ctx):
        seen["trace_id"] = current_trace_id()
        seen["event"] = log_event(TURN_DONE, jobId=str(job_id))
        return {"operationId": "op"}

    worker = Worker(
        StreamQueue(FakeRedis(decode_responses=True)),
        Jobs(),
        "group",
        "consumer",
        ["q:test"],
        {"test": handler},
        1,
    )
    await worker.process(Message("q:test", "1-1", job_id))
    assert seen["trace_id"] == str(job_id)
    assert seen["event"]["trace_id"] == str(job_id)
    assert current_trace_id() is None
