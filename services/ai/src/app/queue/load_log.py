"""What the container used while jobs ran, one line at a time."""

from __future__ import annotations

import asyncio
import ctypes
import json
import logging
import time
from collections.abc import Callable
from pathlib import Path

# The name the worker's lines have always had.
logger = logging.getLogger("app.queue.worker")

LOAD_EVERY_S = 15
CGROUP = Path("/sys/fs/cgroup")
MEMORY_FULL = 0.9


def _find_malloc_trim() -> Callable[[int], int] | None:
    try:
        return ctypes.CDLL(None).malloc_trim
    except (AttributeError, OSError):
        return None


_MALLOC_TRIM = _find_malloc_trim()


def give_back_memory() -> None:
    if _MALLOC_TRIM is not None:
        _MALLOC_TRIM(0)


def memory_tight() -> bool:
    # File pages can be taken back at any time, so they do not count.
    try:
        current = int((CGROUP / "memory.current").read_text())
        limit_text = (CGROUP / "memory.max").read_text().strip()
        inactive = dict(line.split() for line in (CGROUP / "memory.stat").read_text().splitlines())
        if limit_text == "max":
            return False
        return current - int(inactive["inactive_file"]) >= MEMORY_FULL * int(limit_text)
    except (OSError, ValueError, KeyError):
        return False


def _container_load() -> tuple[float, int, int | None] | None:
    """Processor seconds so far, memory and memory limit in bytes from cgroup v2, or None."""
    try:
        stat = dict(line.split() for line in (CGROUP / "cpu.stat").read_text().splitlines())
        memory = int((CGROUP / "memory.current").read_text())
        limit = (CGROUP / "memory.max").read_text().strip()
        return int(stat["usage_usec"]) / 1e6, memory, None if limit == "max" else int(limit)
    except (OSError, ValueError, KeyError):
        return None


async def load_loop(jobs: Callable[[], int]) -> None:
    last = log_load(None, jobs())
    while True:
        await asyncio.sleep(LOAD_EVERY_S)
        last = log_load(last, jobs())
        # The C library keeps freed memory, and the container's limit counts it.
        give_back_memory()


def log_load(last: tuple[float, float] | None, jobs: int) -> tuple[float, float] | None:
    """Log what the container used since `last` while a job runs; return this reading."""
    load = _container_load()
    if load is None:
        return None
    cpu, memory, limit = load
    now = time.monotonic()
    if last is not None and jobs:
        # The log format prints the message only, so the numbers go in it.
        logger.info(json.dumps({
            "event": "worker.load",
            "jobs": jobs,
            "cpuSeconds": round(cpu - last[0], 2),
            "seconds": round(now - last[1], 1),
            "memoryMb": memory // 2**20,
            "memoryLimitMb": None if limit is None else limit // 2**20,
        }))
    return cpu, now
