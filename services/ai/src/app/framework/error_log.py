"""What an error may look like in a log or in Sentry: its type, our own code, the file and line of each frame and
the trace id. Never its text: that can hold the value that caused it (a phone number, a line of a resume, a token).

``install`` sits where every log record of the process is made, so every handler, Sentry and libraries are covered.
Messages of our own loggers stay; an exception among their arguments prints as its type and code.
Every record and every Sentry event also passes the rule of sensitive numbers (``masked_log``).
"""

from __future__ import annotations

import json
import logging
import re
import sys
import threading
import traceback
import warnings
from typing import TYPE_CHECKING, Any, Final, cast
from urllib.parse import urlsplit

from app.domain.sensitive_numbers import mask_sensitive_numbers
from app.framework.trace import current_trace_id

if TYPE_CHECKING:
    from types import TracebackType
    from typing import TextIO

_OWN: Final = frozenset({"app", "push_agent", "push_bot", "provider_check", "__main__"})
_CODE: Final = re.compile(r"[A-Z][A-Z0-9_]{2,63}")
_SQLSTATE: Final = re.compile(r"[0-9A-Z]{5}")
_MAX_FRAMES: Final = 40
_MAX_CHAIN: Final = 5
# An outside service that refuses or does not answer: one log line, no Sentry event.
_OUTSIDE: Final = frozenset({402, 429, 502})
# A trace or commit id in hex: its digit runs can read as a card or a registration number.
_HEX_ID: Final = re.compile(r"(?<![0-9A-Za-z])(?=[0-9]*[a-f])[0-9a-f]{16,}(?![0-9A-Za-z])")


def masked_log(text: str) -> str:
    """A log or report line with its sensitive numbers hidden and its ids as they were."""
    found = mask_sensitive_numbers(text)
    if found == text or len(found) != len(text):
        return found
    for hex_id in _HEX_ID.finditer(text):
        found = found[:hex_id.start()] + hex_id.group() + found[hex_id.end():]
    return found


def _masked_values(value: Any) -> Any:
    if isinstance(value, str):
        return masked_log(value)
    if isinstance(value, dict):
        for key, item in value.items():
            value[key] = _masked_values(item)
    elif isinstance(value, list):
        value[:] = [_masked_values(item) for item in value]
    elif isinstance(value, tuple):
        return tuple(_masked_values(item) for item in value)
    return value


def _root(name: str | None) -> str:
    return (name or "").partition(".")[0]


def error_code(exc: BaseException) -> str:
    """The SQLSTATE, the code of an error of ours, or the HTTP status of an answer; else empty."""
    sqlstate = getattr(exc, "sqlstate", None)
    if isinstance(sqlstate, str) and _SQLSTATE.fullmatch(sqlstate):
        return sqlstate
    code = getattr(exc, "code", None)
    if isinstance(code, str) and _root(type(exc).__module__) in _OWN and _CODE.fullmatch(code):
        return code
    try:
        status = getattr(exc, "status_code", None) or getattr(getattr(exc, "response", None), "status_code", None)
    except Exception:  # a property of a foreign error may itself fail
        return ""
    return str(status) if isinstance(status, int) and 100 <= status <= 599 else ""


def failure_level(exc: BaseException, status: int | None = None) -> int:
    """WARNING for a refusal of an outside service; ERROR, which Sentry reports, for everything else."""
    found = (status or getattr(exc, "status_code", None) or getattr(exc, "status", None)
             or getattr(getattr(exc, "response", None), "status_code", None))
    return logging.WARNING if found in _OUTSIDE else logging.ERROR


def error_name(exc: BaseException) -> str:
    code = error_code(exc)
    return type(exc).__name__ + (f" {code}" if code else "")


def _place(path: str, line: int | None) -> str:
    for root in ("/site-packages/", "/src/"):
        if root in path:
            return f"{path.rpartition(root)[2]}:{line}"
    return f"{path.rpartition('/')[2]}:{line}"


def _described(exc: BaseException) -> dict[str, Any]:
    out: dict[str, Any] = {"error_type": type(exc).__name__}
    if code := error_code(exc):
        out["code"] = code
    at = [_place(frame.f_code.co_filename, line) for frame, line in traceback.walk_tb(exc.__traceback__)]
    if at:
        out["at"] = at[-_MAX_FRAMES:]
    return out


def _parents(exc: BaseException) -> list[BaseException]:
    parents = list(exc.exceptions) if isinstance(exc, BaseExceptionGroup) else []
    cause = exc.__cause__ or (None if exc.__suppress_context__ else exc.__context__)
    return [*parents, cause] if cause is not None else parents


def chain(exc: BaseException) -> list[BaseException]:
    """The error, then what caused it, at most _MAX_CHAIN of them."""
    found: list[BaseException] = [exc]
    for item in found:
        found += [parent for parent in _parents(item) if all(parent is not seen for seen in found)]
        if len(found) >= _MAX_CHAIN:
            break
    return found[:_MAX_CHAIN]


def error_line(exc: BaseException) -> str:
    first, *rest = (_described(item) for item in chain(exc))
    line: dict[str, Any] = {"event": "error", **first}
    if rest:
        line["caused_by"] = rest
    if trace_id := current_trace_id():
        line["trace_id"] = trace_id
    return json.dumps(line, ensure_ascii=False, separators=(",", ":"))


def _safe_arg(value: Any) -> Any:
    return error_name(value) if isinstance(value, BaseException) else value


def _clean(record: logging.LogRecord) -> None:
    if record.exc_info and record.exc_info[1] is not None:
        # Every Formatter prints exc_text when it is set. exc_info stays: Sentry needs it to group the event.
        record.exc_text = error_line(record.exc_info[1])
    record.stack_info = None
    root = _root(record.name)
    if root != "uvicorn" and root not in _OWN:
        # A library writes what it likes into its message, also the text of an error.
        record.msg, record.args = f"library message of {record.name} at {_place(record.pathname, record.lineno)}", ()
        return
    # uvicorn writes start, stop, "Exception in ASGI application" and the request lines with their paths.
    record.msg = _safe_arg(record.msg)
    if isinstance(record.args, dict):
        record.args = {key: _safe_arg(value) for key, value in record.args.items()}
    elif record.args:
        record.args = tuple(_safe_arg(value) for value in record.args)
    _mask_message(record, keep_args=root == "uvicorn")


def _mask_message(record: logging.LogRecord, *, keep_args: bool) -> None:
    try:
        written = record.getMessage()
    except Exception:  # a wrong format string: the handler reports it, and prints the arguments
        record.msg, record.args = _masked_values(record.msg), _masked_values(record.args)
        return
    if (found := masked_log(written)) == written:
        return
    if keep_args:  # uvicorn's formatter takes the arguments apart
        record.args = _masked_values(record.args)
    else:
        record.msg, record.args = found, ()


class _SafeRecord(logging.LogRecord):
    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        _clean(self)


def _uncaught(kind: type[BaseException], exc: BaseException | None, tb: TracebackType | None) -> None:
    logging.getLogger("app").critical("uncaught error", exc_info=(kind, cast("BaseException", exc), tb))


def _warned(_message: Warning | str, category: type[Warning], filename: str, lineno: int, file: TextIO | None = None, line: str | None = None) -> None:
    logging.getLogger("app").warning("python warning %s at %s", category.__name__, _place(filename, lineno))


def install() -> None:
    """Once per process, before anything logs. Safe to call again."""
    logging.setLogRecordFactory(_SafeRecord)
    sys.excepthook = _uncaught
    threading.excepthook = lambda args: _uncaught(args.exc_type, args.exc_value, args.exc_traceback)
    sys.unraisablehook = lambda args: _uncaught(args.exc_type, args.exc_value, args.exc_traceback)
    warnings.showwarning = cast("Any", _warned)


def host_of(url: str) -> str:
    """An outgoing address without its path, query and login: a link of a user can name a person."""
    parts = urlsplit(url)
    return f"{parts.scheme}://{parts.netloc.rpartition('@')[2]}"


def sentry_values(event: dict[str, Any], hint: dict[str, Any] | None) -> None:
    """Takes the values out of a Sentry event. The event itself always goes out, with its types and frames."""
    info = (hint or {}).get("exc_info")
    codes = {type(item).__name__: error_code(item) for item in chain(info[1])} if info and info[1] is not None else {}
    for value in (event.get("exception") or {}).get("values") or []:
        if isinstance(value, dict):
            value["value"] = codes.get(str(value.get("type")), "")
            for frame in (value.get("stacktrace") or {}).get("frames") or []:
                frame.pop("vars", None)
    crumbs = event.get("breadcrumbs")
    for crumb in (crumbs.get("values") or [] if isinstance(crumbs, dict) else crumbs or []):
        data = crumb.get("data")
        if isinstance(data, dict):
            data.pop("http.query", None)
            data.pop("http.fragment", None)
            if isinstance(data.get("url"), str):
                data["url"] = host_of(data["url"])
        # A log line is clean already; other messages are SQL text or a command line.
        if crumb.get("type") != "log":
            crumb.pop("message", None)
    _masked_values(event)
