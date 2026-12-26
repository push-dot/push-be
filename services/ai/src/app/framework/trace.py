"""The job id as the trace id of the work one queue job does.

A worker binds it around the job; HTTP clients and log_event read it, so a turn's core calls,
pushes and logs share one id. Outside a job nothing is bound and callers keep their previous
behaviour.
"""
from __future__ import annotations

from contextvars import ContextVar
from typing import Literal

_trace_id: ContextVar[str | None] = ContextVar("trace_id", default=None)


class _TraceBinding:
    """Sets the id now; used as a context manager, restores the previous id on exit."""

    def __init__(self, value: str | None):
        self.value = value
        self._token = _trace_id.set(value)

    def __enter__(self) -> str | None:
        return self.value

    def __exit__(self, *_exc: object) -> Literal[False]:
        _trace_id.reset(self._token)
        return False


def bind_trace_id(trace_id: str | None) -> _TraceBinding:
    """Binds ``trace_id`` (None clears it). Call it bare or as ``with bind_trace_id(job_id):``."""
    return _TraceBinding(None if trace_id is None else str(trace_id))


def current_trace_id() -> str | None:
    return _trace_id.get()


def trace_headers() -> dict[str, str]:
    """The outbound header for the bound trace, empty when there is none."""
    trace_id = current_trace_id()
    return {"X-Trace-Id": trace_id} if trace_id else {}
