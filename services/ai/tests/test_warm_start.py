"""What only a first turn would do is done when the worker starts."""

from __future__ import annotations

import gc
import logging
import os
import subprocess
import sys
from types import SimpleNamespace

from app.queue import worker as queue_worker
from app.workers import ai_worker_main, warm_start
from tests.worker_fakes import FakeWorker

# A process of its own: in this one the SDK is imported long ago.
_FRESH = """
import asyncio, socket, sys
from types import SimpleNamespace

def refuse(*_args):
    raise AssertionError("the start reached the network")

socket.socket.connect = socket.socket.connect_ex = refuse
from langgraph.checkpoint.memory import MemorySaver
from app.config import Config
from app.harness.registry import REGISTRY
from app.harness.runtime import HarnessRuntime
from app.workers.warm_start import warm_start

SDK = ("langchain_openai", "openai.types.chat", "openai.resources.chat")
assert not [name for name in SDK if name in sys.modules]
# db=None: a read of the database would fail.
svc = SimpleNamespace(db=None, _checkpointer=MemorySaver(),
                      ai=SimpleNamespace(config=Config(managed_ai_key="")))
svc.graph = HarnessRuntime(svc)
asyncio.run(warm_start(svc))
assert not [name for name in SDK if name not in sys.modules]
assert REGISTRY and set(svc.graph._compiled) == {spec.id for spec in REGISTRY.values()}
print("warm")
"""


def test_the_start_imports_the_sdk_and_builds_the_graphs_without_database_or_network():
    done = subprocess.run(
        [sys.executable, "-c", _FRESH], capture_output=True, text=True, timeout=120,
        env={**os.environ, "PYTHONPATH": "src"})
    assert done.stdout.strip().endswith("warm"), done.stdout + done.stderr
    assert "warm start failed" not in done.stderr


async def test_a_failed_warm_start_does_not_stop_the_worker(caplog):
    with caplog.at_level(logging.WARNING):
        await warm_start.warm_start(SimpleNamespace())
    assert "warm start failed" in caplog.text


async def test_the_worker_warms_up_before_it_takes_work(worker_env, monkeypatch):
    import app.main

    order = []
    svc = SimpleNamespace(jobs=None)
    state = SimpleNamespace(
        deps=SimpleNamespace(conversations=svc, config=None),
        db=SimpleNamespace(pool=None, q=None))

    async def nothing(*_args):
        return None

    async def warmed(given):
        assert given is svc
        order.append("warm")

    async def serve(_self):
        order.append("work")

    monkeypatch.setattr(app.main, "ensure_ready", nothing)
    monkeypatch.setattr(app.main, "_shutdown", nothing)
    monkeypatch.setattr(ai_worker_main, "build_chat", nothing)
    monkeypatch.setattr(warm_start, "warm_start", warmed)
    monkeypatch.setattr(queue_worker.Worker, "run_forever", serve)
    monkeypatch.setattr(ai_worker_main, "serve_api", nothing)
    before = gc.get_threshold()
    try:
        await ai_worker_main.run(
            SimpleNamespace(state=state), queues=["q:chat"], handlers=lambda _deps, _q: {},
            group="ai", consumer="c")
        assert order == ["warm", "work"]
    finally:
        gc.unfreeze()
        gc.set_threshold(*before)
    assert isinstance(worker_env["worker"], FakeWorker)


def test_quiet_gc_freezes_long_lived_objects_and_puts_them_back():
    before = gc.get_threshold()
    try:
        ai_worker_main.quiet_gc()
        assert gc.get_freeze_count() > 0
        assert gc.get_threshold() == (50_000, 20, 20)
    finally:
        gc.unfreeze()
        gc.set_threshold(*before)
    assert gc.get_threshold() == before
    assert gc.get_freeze_count() == 0
