"""Sentry and Datadog (OpenTelemetry) wiring for the AI services.

Every setting is optional. With no ``SENTRY_DSN`` and no ``DD_API_KEY`` /
``OTEL_EXPORTER_OTLP_ENDPOINT`` this module is a no-op: init does not touch the
global loggers and nothing is exported. Datadog is reached agentless over OTLP;
set ``OTEL_EXPORTER_OTLP_ENDPOINT`` to point the same code at a local Agent.
"""

from __future__ import annotations

import copy
import logging
import os
import re
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any, Final

import sentry_sdk
from opentelemetry import trace as trace_api
from opentelemetry.exporter.otlp.proto.http._log_exporter import OTLPLogExporter
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.instrumentation.httpx import HTTPXClientInstrumentor
from opentelemetry.sdk._logs import LoggerProvider, LoggingHandler
from opentelemetry.sdk._logs.export import BatchLogRecordProcessor
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import Event, ReadableSpan, TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from opentelemetry.sdk.trace.sampling import TraceIdRatioBased
from opentelemetry.trace import Status

from app.framework import error_log

DEFAULT_DD_SITE: Final = "datadoghq.com"
DEFAULT_SAMPLE_RATE: Final = 0.1
TRACE_ID_MASK: Final = (1 << 64) - 1
# Small queues keep lightweight workers within their memory limit; excess spans/logs are dropped.
BATCH_MAX_QUEUE_SIZE: Final = 256
BATCH_MAX_EXPORT_BATCH_SIZE: Final = 64
_SENSITIVE_HEADER: Final = re.compile(
    r"(?i)^(authorization|cookie|proxy-authorization|x-api-key|x-push-ai-secret"
    r"|x-push-.*secret|x-push-internal-|x-hub-signature|cf-connecting-ip"
    r"|x-forwarded-for|x-real-ip|x-internal-)"
)


@dataclass(frozen=True, slots=True)
class ObservabilitySettings:
    service: str
    environment: str
    release: str
    sentry_dsn: str
    dd_traces_sample_rate: float
    dd_api_key: str
    dd_site: str
    otlp_endpoint: str

    @property
    def datadog_enabled(self) -> bool:
        return bool(self.dd_api_key or self.otlp_endpoint)


_lock = threading.Lock()
_settings: ObservabilitySettings | None = None
_tracer_provider: TracerProvider | None = None
_logger_provider: LoggerProvider | None = None
_log_handler: logging.Handler | None = None
_tracer: trace_api.Tracer | None = None
_httpx_instrumented = False


def _env(key: str, default: str = "") -> str:
    return (os.environ.get(key) or "").strip() or default


def settings_from_env(service_name: str) -> ObservabilitySettings:
    raw = _env("DD_TRACES_SAMPLE_RATE")
    try:
        rate = float(raw) if raw else DEFAULT_SAMPLE_RATE
    except ValueError:
        rate = DEFAULT_SAMPLE_RATE
    return ObservabilitySettings(
        service=service_name,
        environment=_env("SENTRY_ENVIRONMENT") or _env("DD_ENV") or _env("APP_ENV", "production"),
        release=_env("SENTRY_RELEASE"),
        sentry_dsn=_env("SENTRY_DSN"),
        dd_traces_sample_rate=min(max(rate, 0.0), 1.0),
        dd_api_key=_env("DD_API_KEY"),
        dd_site=_env("DD_SITE", DEFAULT_DD_SITE),
        otlp_endpoint=_env("OTEL_EXPORTER_OTLP_ENDPOINT"),
    )


def quiet_logs() -> None:
    """Keeps user data out of every log sink (framework/error_log.py). httpx writes each request URL at INFO, and
    asyncpg prints the values of the failing row (DETAIL) as part of the error, which other code may store."""
    error_log.install()
    logging.getLogger("httpx").setLevel(logging.WARNING)
    try:
        from asyncpg import PostgresError
    except ImportError:
        return
    PostgresError.__str__ = Exception.__str__


def init_observability(service_name: str, *, fastapi: bool = False) -> ObservabilitySettings:
    """Initializes Sentry and the Datadog OTLP pipeline once per process.

    ``fastapi`` must be true only in processes that serve a FastAPI app, so the
    worker entrypoints never import the FastAPI integrations.
    """
    global _settings
    quiet_logs()
    with _lock:
        if _settings is not None:
            return _settings
        settings = settings_from_env(service_name)
        _settings = settings
        if settings.sentry_dsn:
            _init_sentry(settings, fastapi=fastapi)
        if settings.datadog_enabled:
            _init_otel(settings)
        return settings


def _init_sentry(settings: ObservabilitySettings, *, fastapi: bool) -> None:
    from sentry_sdk.integrations import DidNotEnable
    from sentry_sdk.integrations.httpx import HttpxIntegration
    from sentry_sdk.integrations.logging import LoggingIntegration

    # openai ships only with the `local` extra; without it there is nothing to disable.
    disabled_integrations: list[Any] = []
    try:
        from sentry_sdk.integrations.openai import OpenAIIntegration
    except (ImportError, DidNotEnable):
        integration = None
    else:
        integration = OpenAIIntegration()
    if integration:
        disabled_integrations.append(integration)

    integrations = [
        HttpxIntegration(),
        LoggingIntegration(level=logging.INFO, event_level=logging.ERROR),
    ]
    if fastapi:
        from sentry_sdk.integrations.fastapi import FastApiIntegration

        integrations.insert(0, FastApiIntegration())
    sentry_sdk.init(
        dsn=settings.sentry_dsn,
        environment=settings.environment,
        release=settings.release or None,
        # Errors only. A sampler, because no rate and a rate of 0 both still follow a caller's sampled trace header.
        traces_sampler=lambda _context: 0,
        max_request_body_size="never",
        data_collection={
            "user_info": False,
            "cookies": {"mode": "off"},
            "http_headers": {"request": {"mode": "off"}},
            "http_bodies": [],
            "url_query_params": {"mode": "off"},
            "gen_ai": {"inputs": False, "outputs": False},
            "database_query_data": False,
            "queues": False,
            "stack_frame_variables": False,
        },
        before_send=sanitize_event,  # type: ignore[arg-type]  # the SDK types the event as its own TypedDict
        integrations=integrations,
        # The app handles model-call errors itself (MODEL_FALLBACK retry, provider_failure logs a
        # real failure once); the OpenAI integration would report every handled 429/5xx.
        # LangChain keeps spans.
        disabled_integrations=disabled_integrations,
        # Auto-enabling imports every installed integration (including FastAPI),
        # so leave it off in the lightweight workers.
        auto_enabling_integrations=fastapi,
    )
    _leave_model_errors_to_the_app()


def _signal_endpoint(settings: ObservabilitySettings, signal: str) -> str:
    if settings.otlp_endpoint:
        base = settings.otlp_endpoint.rstrip("/")
        return base if base.endswith(f"/v1/{signal}") else f"{base}/v1/{signal}"
    return f"https://otlp.{settings.dd_site}/v1/{signal}"


def _text_only(record: logging.LogRecord) -> logging.LogRecord:
    """The exporter would read the text and the stack of an error from exc_info; it gets the clean line instead."""
    if not record.exc_info:
        return record
    out = copy.copy(record)
    out.msg, out.args, out.exc_info, out.exc_text = f"{record.getMessage()}\n{record.exc_text or ''}", (), None, None
    return out


def _exception_type(event: Event) -> str:
    return str((event.attributes or {}).get("exception.type", ""))


class _CleanSpans(BatchSpanProcessor):
    """Takes values out of a span before export: an outgoing call keeps its host, an exception its type."""

    # shortcut: private fields (a finished span has no public setter); test_observability pins them.
    def on_end(self, span: ReadableSpan) -> None:
        if span.kind is trace_api.SpanKind.CLIENT:
            span._attributes = {
                key: error_log.host_of(str(value)) if key in ("http.url", "url.full") else value
                for key, value in (span.attributes or {}).items()
            }
        if span.events:
            span._events = [
                Event("exception", {"exception.type": _exception_type(event)}, event.timestamp)
                if event.name == "exception"
                else event
                for event in span.events
            ]
        span._status = Status(span.status.status_code)
        super().on_end(span)


def _init_otel(settings: ObservabilitySettings) -> None:
    global _tracer_provider, _logger_provider, _log_handler, _tracer, _httpx_instrumented

    resource = Resource.create(
        {
            "service.name": settings.service,
            "deployment.environment": settings.environment,
            **({"service.version": settings.release} if settings.release else {}),
        }
    )
    headers: dict[str, str] = {}
    if settings.dd_api_key:
        headers = {"dd-api-key": settings.dd_api_key, "compute_stats": "true"}

    tracer_provider = TracerProvider(
        sampler=TraceIdRatioBased(settings.dd_traces_sample_rate), resource=resource
    )
    tracer_provider.add_span_processor(
        _CleanSpans(
            OTLPSpanExporter(endpoint=_signal_endpoint(settings, "traces"), headers=headers),
            max_queue_size=BATCH_MAX_QUEUE_SIZE,
            max_export_batch_size=BATCH_MAX_EXPORT_BATCH_SIZE,
        )
    )

    logger_provider = LoggerProvider(resource=resource)
    logger_provider.add_log_record_processor(
        BatchLogRecordProcessor(
            OTLPLogExporter(endpoint=_signal_endpoint(settings, "logs"), headers=headers),
            max_queue_size=BATCH_MAX_QUEUE_SIZE,
            max_export_batch_size=BATCH_MAX_EXPORT_BATCH_SIZE,
        )
    )
    handler = LoggingHandler(level=logging.INFO, logger_provider=logger_provider)
    handler.addFilter(_text_only)
    logging.getLogger().addHandler(handler)

    _tracer_provider = tracer_provider
    _logger_provider = logger_provider
    _log_handler = handler
    _tracer = tracer_provider.get_tracer("app")
    if not _httpx_instrumented:
        HTTPXClientInstrumentor().instrument(tracer_provider=tracer_provider)
        _httpx_instrumented = True


def _mask_span_paths(span: Any, _scope: dict[str, Any]) -> None:
    """A token in a request path, and the whole query string, stay out of the exported span."""
    from app.api.errors import redact

    for key, value in dict(getattr(span, "attributes", None) or {}).items():
        if key in ("http.target", "http.url", "url.path", "url.full"):
            span.set_attribute(key, redact(str(value)).partition("?")[0])
        elif key == "url.query":
            span.set_attribute(key, "")


def instrument_fastapi_app(app: Any) -> None:
    """Traces FastAPI requests, except the health checks."""
    if _tracer_provider is None or getattr(app.state, "_otel_instrumented", False):
        return
    from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor

    FastAPIInstrumentor.instrument_app(
        app, tracer_provider=_tracer_provider, excluded_urls="healthz,/api/v1/healthz,readyz",
        server_request_hook=_mask_span_paths,
    )
    app.state._otel_instrumented = True


@contextmanager
def trace_span(name: str, attributes: dict[str, Any] | None = None) -> Iterator[Any]:
    """A span when OTel is configured; otherwise a null context."""
    tracer = _tracer
    if tracer is None:
        yield None
        return
    with tracer.start_as_current_span(name, attributes=attributes or {}) as span:
        yield span


def get_datadog_trace_context() -> dict[str, str]:
    """Datadog reserved log attributes for the active span, empty when there is none."""
    settings = _settings
    context = trace_api.get_current_span().get_span_context()
    if settings is None or not context.is_valid:
        return {}
    return {
        "dd.trace_id": str(context.trace_id & TRACE_ID_MASK),
        "dd.span_id": str(context.span_id),
        "dd.service": settings.service,
        "dd.env": settings.environment,
    }


def _leave_model_errors_to_the_app() -> None:
    """The app retries a failed model call on MODEL_FALLBACK and cancels slow ones on purpose
    (thread summary cap, subagent limits); a call that really fails is reported by
    provider_failure. So the LangChain integration keeps its spans but captures no errors."""
    try:
        from sentry_sdk.integrations.langchain import LangchainIntegration
    except Exception:
        return
    # shortcut: private SDK set (no public option); test_observability pins it, so an SDK
    # upgrade that drops it fails CI instead of silently reporting handled errors again.
    LangchainIntegration._ignored_exceptions.add(BaseException)  # type: ignore[arg-type]  # typed for Exception only


def sanitize_event(event: dict[str, Any], hint: Any = None) -> dict[str, Any]:
    """Sentry before_send: drop bodies, query strings and the text of errors, mask credentials and headers."""
    from app.api.errors import redact

    request = event.get("request")
    if isinstance(request, dict):
        request.pop("data", None)
        request.pop("query_string", None)
        if isinstance(request.get("url"), str):
            request["url"] = redact(request["url"])
        headers = request.get("headers")
        if isinstance(headers, dict):
            request["headers"] = {
                key: "[REDACTED]" if _SENSITIVE_HEADER.match(str(key)) else redact(str(value))
                for key, value in headers.items()
            }
    error_log.sentry_values(event, hint)
    return event


def shutdown_observability() -> None:
    """Flushes both SDKs and detaches the OTel log handler. Safe when never initialized."""
    global _settings, _tracer_provider, _logger_provider, _log_handler, _tracer, _httpx_instrumented
    with _lock:
        handler, logger_provider, tracer_provider = _log_handler, _logger_provider, _tracer_provider
        sentry_on = bool(_settings and _settings.sentry_dsn)
        _settings = None
        _tracer_provider = None
        _logger_provider = None
        _log_handler = None
        _tracer = None
        if handler is not None:
            logging.getLogger().removeHandler(handler)
        if _httpx_instrumented:
            HTTPXClientInstrumentor().uninstrument()
            _httpx_instrumented = False
        if logger_provider is not None:
            logger_provider.shutdown()
        if tracer_provider is not None:
            tracer_provider.shutdown()
        if sentry_on:
            sentry_sdk.flush(timeout=2)
