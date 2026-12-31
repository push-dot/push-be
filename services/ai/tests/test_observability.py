"""Behavior of the optional Sentry/Datadog wiring: no-op when unset, masked when on."""

from __future__ import annotations

import gzip
import json
import logging
import os
import subprocess
import sys
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from unittest.mock import patch

import httpx
import pytest
import sentry_sdk
from sentry_sdk.envelope import Envelope
from sentry_sdk.transport import Transport

from app.api.errors import RequestIDMiddleware
from app.observability import (
    _mask_span_paths,
    get_datadog_trace_context,
    init_observability,
    sanitize_event,
    shutdown_observability,
    trace_span,
)

_SECRET_KEYS = (
    "SENTRY_DSN",
    "DD_TRACES_SAMPLE_RATE",
    "SENTRY_ENVIRONMENT",
    "SENTRY_RELEASE",
    "DD_API_KEY",
    "DD_SITE",
    "DD_ENV",
    "OTEL_EXPORTER_OTLP_ENDPOINT",
)


@pytest.fixture(autouse=True)
def clean_observability(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    shutdown_observability()
    for key in _SECRET_KEYS:
        monkeypatch.delenv(key, raising=False)
    yield
    shutdown_observability()


class _RecordingServer(ThreadingHTTPServer):
    def __init__(self, address: tuple[str, int]) -> None:
        super().__init__(address, _RecordingHandler)
        self.requests: list[tuple[str, dict[str, str], bytes]] = []


class _RecordingHandler(BaseHTTPRequestHandler):
    server: _RecordingServer

    def do_POST(self) -> None:
        length = int(self.headers.get("content-length") or 0)
        body = self.rfile.read(length)
        self.server.requests.append((self.path, dict(self.headers.items()), body))
        self.send_response(200)
        self.send_header("content-type", "application/x-protobuf")
        self.end_headers()

    def log_message(self, *_args: object) -> None:
        pass


@contextmanager
def otlp_server() -> Iterator[_RecordingServer]:
    server = _RecordingServer(("127.0.0.1", 0))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def test_unset_settings_are_a_noop_and_init_is_idempotent() -> None:
    first = init_observability("svc")
    assert first.service == "svc"
    assert first.sentry_dsn == ""
    assert first.dd_api_key == ""
    assert first.datadog_enabled is False
    assert init_observability("other") is first
    assert get_datadog_trace_context() == {}


@pytest.mark.parametrize(
    ("fastapi", "expected"),
    [(False, False), (True, True)],
)
def test_sentry_fastapi_integration_follows_the_process_role(
    monkeypatch: pytest.MonkeyPatch, fastapi: bool, expected: bool
) -> None:
    captured: dict[str, object] = {}
    monkeypatch.setattr(
        "app.observability.sentry_sdk.init", lambda **kwargs: captured.update(kwargs)
    )
    monkeypatch.setenv("SENTRY_DSN", "https://public@o0.ingest.sentry.io/0")

    init_observability("svc", fastapi=fastapi)

    integrations = captured["integrations"]
    assert isinstance(integrations, list)
    names = [type(integration).__name__ for integration in integrations]
    assert ("FastApiIntegration" in names) is expected
    assert captured["auto_enabling_integrations"] is expected


def _run_observability_probe(code: str) -> None:
    root = Path(__file__).resolve().parents[1]
    env = {
        **os.environ,
        "PYTHONPATH": os.pathsep.join((str(root / "src"), str(root))),
        "SENTRY_DSN": "https://public@o0.ingest.sentry.io/0",
        "DD_API_KEY": "test-key",
    }
    subprocess.run([sys.executable, "-c", code], cwd=root, env=env, check=True)


def test_worker_init_does_not_import_fastapi_instrumentation() -> None:
    _run_observability_probe(
        "import sys\n"
        "from app.observability import init_observability\n"
        "init_observability('worker')\n"
        "loaded = {'sentry_sdk.integrations.fastapi',"
        " 'opentelemetry.instrumentation.fastapi'} & set(sys.modules)\n"
        "assert not loaded, loaded\n"
    )


def test_fastapi_process_loads_fastapi_instrumentation() -> None:
    _run_observability_probe(
        "import sys\n"
        "from app.observability import init_observability, instrument_fastapi_app\n"
        "init_observability('api', fastapi=True)\n"
        "from fastapi import FastAPI\n"
        "instrument_fastapi_app(FastAPI())\n"
        "assert 'sentry_sdk.integrations.fastapi' in sys.modules\n"
        "assert 'opentelemetry.instrumentation.fastapi' in sys.modules\n"
    )


def test_model_call_integrations_are_disabled(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict[str, object] = {}
    monkeypatch.setattr(
        "app.observability.sentry_sdk.init", lambda **kwargs: captured.update(kwargs)
    )
    monkeypatch.setenv("SENTRY_DSN", "https://public@o0.ingest.sentry.io/0")

    init_observability("svc")

    disabled = captured["disabled_integrations"]
    assert isinstance(disabled, list)
    names = {type(integration).__name__ for integration in disabled}
    assert {"OpenAIIntegration", "LangchainIntegration", "LanggraphIntegration"} <= names


def test_push_bot_runs_no_sentry_callback_for_a_model_call() -> None:
    _run_observability_probe(
        "from app.observability import init_observability\n"
        "init_observability('push-bot', fastapi=True)\n"
        "from langchain_core.callbacks.manager import AsyncCallbackManager, CallbackManager\n"
        "for manager in (CallbackManager, AsyncCallbackManager):\n"
        "    names = [type(handler).__name__ for handler in manager.configure().handlers]\n"
        "    assert not [name for name in names if 'Sentry' in name], names\n"
    )


def test_sanitize_event_still_sends_errors() -> None:
    event = {"exception": {"values": [{"type": "RuntimeError", "value": "x"}]}}
    assert isinstance(sanitize_event(event), dict)


def test_sentry_before_send_masks_headers_body_and_credentials() -> None:
    event = {
        "request": {
            "headers": {
                "authorization": "Bearer top-secret",
                "x-api-key": "api-secret",
                "x-internal-secret": "internal-secret",
                "x-push-internal-secret": "push-internal-secret",
                "x-push-internal-sig": "push-internal-sig",
                "x-push-ai-secret": "push-ai-secret",
                "x-hub-signature-256": "sha256=hub-signature",
                "cf-connecting-ip": "203.0.113.7",
                "x-forwarded-for": "198.51.100.9",
                "user-agent": "pytest",
            },
            "data": "resume body",
            "query_string": "token=abc",
        },
        "exception": {
            "values": [
                {
                    "value": "connect postgres://user:pass@db.example/app password=hunter2",
                }
            ]
        },
    }

    sanitized = sanitize_event(event)

    headers = sanitized["request"]["headers"]
    assert headers["authorization"] == "[REDACTED]"
    assert headers["x-api-key"] == "[REDACTED]"
    assert headers["x-internal-secret"] == "[REDACTED]"
    assert headers["x-push-internal-secret"] == "[REDACTED]"
    assert headers["x-push-internal-sig"] == "[REDACTED]"
    assert headers["x-push-ai-secret"] == "[REDACTED]"
    assert headers["x-hub-signature-256"] == "[REDACTED]"
    assert headers["cf-connecting-ip"] == "[REDACTED]"
    assert headers["x-forwarded-for"] == "[REDACTED]"
    assert headers["user-agent"] == "pytest"
    assert "data" not in sanitized["request"]
    assert "query_string" not in sanitized["request"]
    value = sanitized["exception"]["values"][0]["value"]
    assert "hunter2" not in value
    assert "user:pass" not in value


@pytest.mark.asyncio
async def test_request_log_carries_request_id_and_datadog_trace_ids(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    with otlp_server() as server:
        monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", f"http://127.0.0.1:{server.server_port}")
        monkeypatch.setenv("DD_API_KEY", "test-key")
        monkeypatch.setenv("DD_TRACES_SAMPLE_RATE", "1")
        init_observability("svc")

        async def app(scope: Any, receive: Any, send: Any) -> None:
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b"ok"})

        middleware = RequestIDMiddleware(app)
        scope = {
            "type": "http",
            "method": "GET",
            "path": "/api/v1/jobs",
            "headers": [(b"x-request-id", b"req_test")],
            "state": {},
        }

        async def receive() -> Any:
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(_message: Any) -> None:
            return None

        caplog.set_level(logging.INFO, logger="app.api.errors")
        with trace_span("http.request") as span:
            await middleware(scope, receive, send)
            context = span.get_span_context()

    line = json.loads(caplog.records[-1].getMessage())
    assert line["event"] == "http_request"
    assert line["requestId"] == "req_test"
    assert line["dd.trace_id"] == str(context.trace_id & ((1 << 64) - 1))
    assert line["dd.span_id"] == str(context.span_id)
    assert line["dd.service"] == "svc"
    assert line["dd.env"] == "production"


def test_otlp_export_posts_traces_and_logs_with_datadog_headers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with otlp_server() as server:
        monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", f"http://127.0.0.1:{server.server_port}")
        monkeypatch.setenv("DD_API_KEY", "test-key")
        monkeypatch.setenv("DD_TRACES_SAMPLE_RATE", "1")
        init_observability("svc")

        with trace_span("test.span", {"key": "value"}):
            logging.getLogger("obs.test").warning("hello datadog")
        shutdown_observability()

    requests = {path: headers for path, headers, _body in server.requests}
    assert "/v1/traces" in requests
    assert "/v1/logs" in requests
    assert requests["/v1/traces"]["dd-api-key"] == "test-key"
    assert requests["/v1/traces"]["compute_stats"] == "true"
    assert requests["/v1/logs"]["dd-api-key"] == "test-key"
    assert all(body for _path, _headers, body in server.requests)


@pytest.mark.asyncio
async def test_audit_event_is_exported_as_one_otlp_log_record() -> None:
    from opentelemetry.sdk._logs import LoggerProvider, LoggingHandler
    from opentelemetry.sdk._logs.export import InMemoryLogExporter, SimpleLogRecordProcessor

    from app.audit import AuditActor, record_audit_event
    from tests.cov_fakes import USER, fake_db

    exporter = InMemoryLogExporter()
    provider = LoggerProvider()
    provider.add_log_record_processor(SimpleLogRecordProcessor(exporter))
    handler = LoggingHandler(level=logging.INFO, logger_provider=provider)
    logger = logging.getLogger("app.events")
    previous_level = logger.level
    logger.addHandler(handler)
    logger.setLevel(logging.INFO)
    try:
        db, _ = fake_db()
        await record_audit_event(
            db,
            event_code="memory.cross_bot_read",
            trigger="bot_turn",
            step="tool.execute",
            actor=AuditActor("bot_turn", user_id=USER),
            target_id="bot-2",
            args={"query": "비밀"},
        )
    finally:
        logger.removeHandler(handler)
        logger.setLevel(previous_level)
        provider.shutdown()

    logs = exporter.get_finished_logs()
    assert len(logs) == 1
    record = logs[0].log_record
    assert "audit.recorded" in str(record.body) or any(
        "audit.recorded" in str(value) for value in record.attributes.values()
    )


def test_sentry_gets_errors_and_no_span_even_from_a_caller_that_asks(monkeypatch: pytest.MonkeyPatch) -> None:
    sent: list[str | None] = []

    class Recorder(Transport):
        def capture_envelope(self, envelope: Envelope) -> None:
            sent.extend(item.type for item in envelope.items)

    monkeypatch.setenv("SENTRY_DSN", "https://key@127.0.0.1/1")
    with patch("sentry_sdk.client.make_transport", lambda options: Recorder(options)):
        init_observability("svc")

    sentry_sdk.continue_trace({"sentry-trace": f"{'a' * 32}-{'b' * 16}-1"})
    with sentry_sdk.start_span(name="request"):
        pass
    sentry_sdk.capture_message("failed", level="error")
    sentry_sdk.flush()

    assert "event" in sent
    assert not {"span", "transaction"} & set(sent)


@pytest.mark.parametrize("path", [
    "/api/v1/me/devices/", "/api/v1/auth/email/password-reset/", "/api/v1/companies/invites/", "https://web.example/invite/",
    "/api/v1/conversations/shared/", "/api/v1/documents/shared/"])
def test_a_token_in_a_path_reaches_no_event_and_no_span(path: str) -> None:
    url = f"https://ai.example{path}s3cret"
    event = sanitize_event({"request": {"url": url}, "exception": {"values": [{"value": f"failed at {url}"}]}})
    assert "s3cret" not in json.dumps(event)

    class Span:
        def __init__(self) -> None:
            self.attributes: dict[str, str] = {
                "http.target": f"{path}s3cret?code=hidden", "http.url": url, "url.path": f"{path}s3cret",
                "url.full": url, "url.query": "code=hidden", "http.method": "GET"}

        def set_attribute(self, key: str, value: str) -> None:
            self.attributes[key] = value

    span = Span()
    _mask_span_paths(span, {})
    assert "s3cret" not in str(span.attributes) and "hidden" not in str(span.attributes)
    assert span.attributes["url.path"] == f"{path}***"
    assert span.attributes["http.method"] == "GET"


def test_logs_keep_request_urls_and_database_values_out():
    import types

    from app.observability import quiet_logs

    # asyncpg is not installed in every CI job; its errors print DETAIL in __str__, as this one does.
    class PostgresError(Exception):
        detail = "Key (email)=(someone@mail.test) already exists."

        def __str__(self):
            return super().__str__() + "\nDETAIL:  " + self.detail

    err = PostgresError("duplicate key value")
    assert "someone@mail.test" in str(err)
    with patch.dict(sys.modules, {"asyncpg": types.SimpleNamespace(PostgresError=PostgresError)}):
        quiet_logs()
    assert not logging.getLogger("httpx").isEnabledFor(logging.INFO)
    assert str(err) == "duplicate key value"


def test_an_exported_span_keeps_the_host_of_a_call_and_the_type_of_an_error(monkeypatch: pytest.MonkeyPatch) -> None:
    with otlp_server() as server:
        base = f"127.0.0.1:{server.server_port}"
        monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", f"http://{base}")
        monkeypatch.setenv("DD_TRACES_SAMPLE_RATE", "1")
        init_observability("svc")
        httpx.post(f"http://{base}/people/kim-link?q=kim-query")
        with pytest.raises(ValueError), trace_span("work", {"key": "kept"}):
            raise ValueError("kim-text")
        shutdown_observability()

    bodies = [body for path, _headers, body in server.requests if path == "/v1/traces"]
    traces = b"".join(gzip.decompress(b) if b[:2] == b"\x1f\x8b" else b for b in bodies)
    assert f"http://{base}".encode() in traces
    assert b"ValueError" in traces and b"kept" in traces
    assert b"kim-" not in traces


def test_a_sentry_breadcrumb_of_a_call_keeps_the_host_only() -> None:
    crumb = {"type": "http", "data": {"url": "https://u:p@blog.example:8443/kim?x=1", "status_code": 200}}
    event = sanitize_event({"breadcrumbs": {"values": [crumb]}})
    assert event["breadcrumbs"]["values"][0]["data"] == {"url": "https://blog.example:8443", "status_code": 200}
