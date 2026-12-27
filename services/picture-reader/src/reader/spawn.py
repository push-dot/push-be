"""Start the child with posix_spawn. start_new_session forks, and this process has threads."""
from __future__ import annotations

import os
import signal
import threading
import time
from pathlib import Path


class Child:
    def __init__(self, pid: int, stdin, stdout, grouped: bool) -> None:
        self.pid = pid
        self.stdin = stdin
        self.stdout = stdout
        self.grouped = grouped
        self.dead = threading.Event()
        self._lock = threading.Lock()
        self._rc: int | None = None
        self._waited = False

    def alive(self) -> bool:
        if self._waited:
            return False
        try:
            os.kill(self.pid, 0)
        except ProcessLookupError:
            return False
        return True

    def wait(self, timeout: float) -> int | None:
        """Reap. Only the supervisor calls this. None means it was still there."""
        with self._lock:
            if self._waited:
                return self._rc
            end = time.monotonic() + timeout
            while True:
                try:
                    pid, status = os.waitpid(self.pid, os.WNOHANG)
                except ChildProcessError:
                    self._waited = True
                    return self._rc
                if pid:
                    self._rc = os.waitstatus_to_exitcode(status)
                    self._waited = True
                    return self._rc
                if time.monotonic() >= end:
                    return None
                time.sleep(0.01)

    def close_stdio(self) -> None:
        for stream in (self.stdin, self.stdout):
            try:
                stream.close()
            except OSError:
                continue

    def kill(self) -> None:
        try:
            if self.grouped:
                os.killpg(self.pid, signal.SIGKILL)
            else:
                os.kill(self.pid, signal.SIGKILL)
        except ProcessLookupError:
            return


def child_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    """src for this service, and the AI tree when the number rule is not copied beside it."""
    here = Path(__file__).resolve()
    paths = [str(here.parents[1])]
    ai = here.parents[2].parent / "ai" / "src"
    if ai.is_dir():
        paths.append(str(ai))
    prior = os.environ.get("PYTHONPATH", "")
    if prior:
        paths.append(prior)
    env = dict(os.environ)
    env["PYTHONPATH"] = os.pathsep.join(paths)
    if extra:
        env.update(extra)
    return env


def _actions(stdin_r: int, stdin_w: int, stdout_r: int, stdout_w: int) -> list[tuple]:
    actions: list[tuple] = [
        (os.POSIX_SPAWN_DUP2, stdin_r, 0),
        (os.POSIX_SPAWN_DUP2, stdout_w, 1),
    ]
    if hasattr(os, "POSIX_SPAWN_CLOSEFROM"):
        actions.append((os.POSIX_SPAWN_CLOSEFROM, 3))
        return actions
    skip = {stdin_r, stdin_w, stdout_r, stdout_w}
    for fd in (stdin_r, stdin_w, stdout_r, stdout_w):
        actions.append((os.POSIX_SPAWN_CLOSE, fd))
    for fd in range(3, 1024):
        if fd in skip:
            continue
        try:
            os.fstat(fd)
        except OSError:
            continue
        actions.append((os.POSIX_SPAWN_CLOSE, fd))
    return actions


def spawn_child(command: list[str], env: dict[str, str]) -> Child:
    stdin_r, stdin_w = os.pipe()
    stdout_r, stdout_w = os.pipe()
    try:
        pid = os.posix_spawn(
            command[0], command, env,
            file_actions=_actions(stdin_r, stdin_w, stdout_r, stdout_w),
            setsid=True,
        )
    except Exception:
        for fd in (stdin_r, stdin_w, stdout_r, stdout_w):
            os.close(fd)
        raise
    os.close(stdin_r)
    os.close(stdout_w)
    try:
        grouped = os.getsid(pid) == pid
    except ProcessLookupError:
        grouped = False
    return Child(
        pid,
        os.fdopen(stdin_w, "wb", buffering=0),
        os.fdopen(stdout_r, "rb", buffering=0),
        grouped,
    )
