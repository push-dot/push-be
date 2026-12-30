"""Start one or more copies of a worker module in this one container.

``WORKER_PROCESSES`` defaults to 1. One process replaces this one, so the container
is the worker. More than one starts that many children. Only the first keeps
``SERVE_API``, so only it opens port 8080. This process does not import the app.
"""

from __future__ import annotations

import contextlib
import os
import signal
import subprocess
import sys
import time

# Each child takes an equal share, rounded up. An unset value stays unset.
_SPLIT = ("QUEUE_CONCURRENCY", "DB_POOL_MAX_SIZE")


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if len(args) != 1 or not args[0] or args[0].startswith("-"):
        print("usage: python -m app.workers.processes <module>", file=sys.stderr)
        return 2
    module = args[0]
    count = _count()
    if count == 1:
        os.execv(sys.executable, [sys.executable, "-m", module])
    return _run(module, count)


def _count() -> int:
    raw = os.environ.get("WORKER_PROCESSES", "1").strip() or "1"
    try:
        count = int(raw)
    except ValueError:
        print(f"WORKER_PROCESSES must be a whole number, got {raw!r}", file=sys.stderr)
        raise SystemExit(2) from None
    return max(count, 1)


def _child_env(number: int, count: int) -> dict[str, str]:
    env = os.environ.copy()
    # ai_worker_main adds the host name, so the number keeps two processes on one host apart.
    env["QUEUE_CONSUMER"] = f"{env.get('QUEUE_CONSUMER') or 'ai-worker'}-{number}"
    if number != 1:
        env["SERVE_API"] = "0"
    for key in _SPLIT:
        raw = env.get(key)
        if not raw:
            continue
        env[key] = str((int(raw) + count - 1) // count)
    return env


def _signal_all(children: list[subprocess.Popen[bytes]], signum: int) -> None:
    for child in children:
        if child.poll() is not None:
            continue
        with contextlib.suppress(OSError):  # the child ended between the look and the signal
            child.send_signal(signum)


def _run(module: str, count: int) -> int:
    children: list[subprocess.Popen[bytes]] = []
    asked = False
    signum: int = signal.SIGTERM
    blame: int | None = None

    def on_stop(number: int, _frame: object) -> None:
        nonlocal asked, signum
        asked = True
        signum = number

    signal.signal(signal.SIGTERM, on_stop)
    signal.signal(signal.SIGINT, on_stop)
    for number in range(1, count + 1):
        children.append(subprocess.Popen([sys.executable, "-m", module], env=_child_env(number, count)))
    forwarded = False
    while any(child.poll() is None for child in children):
        if asked and not forwarded:
            # Docker sends SIGKILL after stop_grace_period. This process only forwards the stop.
            _signal_all(children, signum)
            forwarded = True
        elif blame is None and not asked:
            for child in children:
                code = child.poll()
                if code is None:
                    continue
                # Not started again. A clean exit would leave the container up, so it becomes 1.
                blame = _exit_code(code)
                _signal_all(children, signal.SIGTERM)
                forwarded = True
                break
        time.sleep(0.05)
    if asked:
        return 0
    if blame is not None:
        return blame
    for child in children:
        code = child.returncode
        if code not in (None, 0):
            return _exit_code(code)
    return 1


def _exit_code(code: int) -> int:
    """A child ended by signal n reports 128 + n. A clean exit becomes 1."""
    if code < 0:
        return 128 + (-code)
    return code or 1


if __name__ == "__main__":
    raise SystemExit(main())
