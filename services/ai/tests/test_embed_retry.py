"""A slow embedding server: a save is tried again, a recall is not."""

import asyncio
from uuid import uuid4

import httpx
import pytest
from langchain_core.messages import HumanMessage

from app.embedding import tei
from app.harness.personal import conversation_memory as cm


@pytest.fixture(autouse=True)
def _no_pause(monkeypatch):
    monkeypatch.setattr(tei, "_SLOW_AFTER_S", (0, 0))


def _embedder(failures: list, calls: list) -> tei.TeiEmbedder:
    def handler(request):
        calls.append(request)
        if failures:
            raise failures.pop(0)("slow", request=request)
        return httpx.Response(200, json=[[0.0] * 1024])

    return tei.TeiEmbedder(
        "http://embed", httpx.AsyncClient(transport=httpx.MockTransport(handler))
    )


class Db:
    def __init__(self):
        self.inserts = 0

    def q(self):
        return self

    async def execute(self, *args):
        self.inserts += 1
        return "INSERT 0 1"

    async def fetchval(self, *args):
        return True


def _consented(monkeypatch):
    async def yes(db, user_id):
        return True

    monkeypatch.setattr(cm, "consented", yes)


async def _remember(db, embedder) -> bool:
    return await cm.remember_turn(db, embedder, uuid4(), uuid4(), uuid4(), "질문", "답")


@pytest.mark.asyncio
@pytest.mark.parametrize("slow", [httpx.ReadTimeout, httpx.PoolTimeout])
async def test_a_slow_first_try_saves_the_memory_once(monkeypatch, slow):
    _consented(monkeypatch)
    db, calls = Db(), []

    assert await _remember(db, _embedder([slow], calls))
    assert (len(calls), db.inserts, tei.saving.get()) == (2, 1, False)


@pytest.mark.asyncio
async def test_a_save_stops_after_three_tries_and_writes_nothing(monkeypatch):
    _consented(monkeypatch)
    db, calls = Db(), []

    with pytest.raises(httpx.ReadTimeout):
        await _remember(db, _embedder([httpx.ReadTimeout] * 5, calls))
    assert (len(calls), db.inserts) == (3, 0)


@pytest.mark.asyncio
async def test_the_recall_gives_up_after_one_try(monkeypatch):
    calls: list = []
    monkeypatch.setattr(cm, "shared_embedder", lambda: _embedder([httpx.ReadTimeout] * 5, calls))
    _consented(monkeypatch)
    state = {
        "user_id": uuid4(),
        "conversation_id": uuid4(),
        "messages": [HumanMessage(content="q")],
    }

    assert await cm.recall_lines(Db(), state) == []
    assert len(calls) == 1


@pytest.mark.asyncio
async def test_the_slot_is_free_during_the_pause(monkeypatch):
    monkeypatch.setenv("EMBED_AT_ONCE", "1")
    monkeypatch.setattr(tei, "_gate", None)
    pauses: list[bool] = []
    sleep = asyncio.sleep

    async def pause(seconds):
        pauses.append(tei._places().locked())
        await sleep(0)

    monkeypatch.setattr(tei.asyncio, "sleep", pause)
    token = tei.saving.set(True)
    try:
        await _embedder([httpx.ReadTimeout] * 2, []).embed(["a"])
    finally:
        tei.saving.reset(token)
    assert pauses == [False, False]
