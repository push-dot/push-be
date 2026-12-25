"""What the container used while jobs ran, one line at a time."""

from __future__ import annotations

import asyncio
import json
import logging
import time
from collections.abc import Callable
from pathlib import Path

# The name the worker's lines have always had.
logger = logging.getLogger("app.queue.worker")

LOAD_EVERY_S = 15
CGROUP = Path("/sys/fs/cgroup")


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
