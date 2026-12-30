"""Hand a finished thread summary to whichever process answers the next turn.

In the container /tmp is a tmpfs of the one container (compose.yaml, x-bot-image),
so the text stays in memory, no other container sees it, and it is gone with the
container, exactly as the dict today.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import logging
import os
import tempfile
import time
from pathlib import Path
from uuid import uuid4

_log = logging.getLogger(__name__)

# Tests point this at their own folder. The running service keeps the default.
ROOT = Path(tempfile.gettempdir()) / "push-summaries"

_tokens: dict[str, str] = {}
_swept_at = float("-inf")
_SWEEP_EVERY = 10 * 60
_KEEP_FOR = 24 * 60 * 60


def _warn() -> None:
    _log.warning("summary store unavailable")


def _digest(thread: str) -> str:
    return hashlib.sha256(thread.encode()).hexdigest()


def _ensure() -> Path:
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(ROOT, 0o700)
    return ROOT


def _create(path: Path, token: str) -> None:
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    try:
        os.fchmod(fd, 0o600)
        os.write(fd, token.encode())
    finally:
        os.close(fd)


def _busy_limit() -> float:
    from app.harness.memory import SUMMARY_DEADLINE_SECONDS

    return SUMMARY_DEADLINE_SECONDS * 2 + 30


def _made(path: Path, token: str) -> bool:
    try:
        _create(path, token)
    except FileExistsError:
        return False
    return True


def _claim(path: Path, token: str) -> bool:
    """True when this process owns the busy file. An old one belonged to a process that died."""
    if _made(path, token):
        return True
    try:
        age = time.time() - path.stat().st_mtime
    except FileNotFoundError:
        return _made(path, token)
    if age < _busy_limit():
        return False
    path.unlink(missing_ok=True)
    return _made(path, token)


def _sweep(directory: Path) -> None:
    global _swept_at
    now = time.monotonic()
    if now - _swept_at < _SWEEP_EVERY:
        return
    _swept_at = now
    cutoff = time.time() - _KEEP_FOR
    for child in directory.iterdir():
        try:
            if child.stat().st_mtime < cutoff:
                child.unlink()
        except OSError:
            continue


def put_ready(thread: str, ids: list[str], base: str, text: str) -> None:
    temporary: Path | None = None
    try:
        directory = _ensure()
        digest = _digest(thread)
        temporary = directory / f".{digest}.{os.getpid()}.tmp"
        payload = json.dumps({"ids": ids, "base": base, "text": text}).encode()
        fd = os.open(temporary, os.O_CREAT | os.O_TRUNC | os.O_WRONLY, 0o600)
        try:
            os.fchmod(fd, 0o600)
            os.write(fd, payload)
        finally:
            os.close(fd)
        os.replace(temporary, directory / f"{digest}.json")
        temporary = None
    except OSError:
        _warn()
        if temporary is not None:
            with contextlib.suppress(OSError):  # the sweep deletes the left-over file later
                temporary.unlink()


def take_ready(thread: str) -> tuple[list[str], str, str] | None:
    mine: Path | None = None
    moved = False
    try:
        digest = _digest(thread)
        mine = ROOT / f".{digest}.{os.getpid()}.{time.time_ns()}.taken"
        try:
            os.rename(ROOT / f"{digest}.json", mine)
        except FileNotFoundError:
            return None
        moved = True
        data = json.loads(mine.read_text())
        ids = data["ids"]
        base = data["base"]
        text = data["text"]
        if not isinstance(ids, list) or not isinstance(base, str) or not isinstance(text, str):
            return None
        ready: list[str] = []
        for item in ids:
            if not isinstance(item, str):
                return None
            ready.append(item)
        return ready, base, text
    except FileNotFoundError:
        return None
    except OSError:
        _warn()
        return None
    except (json.JSONDecodeError, KeyError, TypeError):
        return None
    finally:
        if moved and mine is not None:
            try:
                mine.unlink()
            except OSError:
                _warn()


def begin(thread: str) -> bool:
    token = f"{os.getpid()} {uuid4()}"
    try:
        directory = _ensure()
        if not _claim(directory / f"{_digest(thread)}.busy", token):
            return False
    except OSError:
        _warn()
        return False
    _tokens[thread] = token
    try:
        _sweep(directory)
    except OSError:
        _warn()
    return True


def end(thread: str) -> None:
    token = _tokens.pop(thread, None)
    if token is None:
        return
    path = ROOT / f"{_digest(thread)}.busy"
    try:
        held = path.read_text()
    except FileNotFoundError:
        return
    except OSError:
        _warn()
        return
    if held != token:
        return
    try:
        path.unlink()
    except OSError:
        _warn()


def note_failed(thread: str) -> None:
    try:
        path = _ensure() / f"{_digest(thread)}.failed"
        fd = os.open(path, os.O_CREAT | os.O_TRUNC | os.O_WRONLY, 0o600)
        try:
            os.fchmod(fd, 0o600)
        finally:
            os.close(fd)
    except OSError:
        _warn()


def backed_off(thread: str) -> bool:
    from app.harness.memory import RETRY_AFTER_SECONDS

    try:
        age = time.time() - (ROOT / f"{_digest(thread)}.failed").stat().st_mtime
    except FileNotFoundError:
        return False
    except OSError:
        _warn()
        return False
    return age < RETRY_AFTER_SECONDS
