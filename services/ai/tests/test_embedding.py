import asyncio
import hashlib
import json

import httpx
import pytest
from fakeredis.aioredis import FakeRedis

from app.embedding.api import SimilarityReranker
from app.embedding.cache import CachedEmbedder, cache_key
from app.embedding.factory import get_embedder, get_reranker
from app.embedding.tei import TeiEmbedder, TeiReranker


def client_for(handler):
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


@pytest.mark.asyncio
async def test_tei_embed_batches_by_32():
    batches = []

    def handler(request):
        body = json.loads(request.content)
        batches.append(len(body["inputs"]))
        assert str(request.url) == "http://embed/embed"
        return httpx.Response(200, json=[[float(len(t)), 0.0] for t in body["inputs"]])

    async with client_for(handler) as client:
        out = await TeiEmbedder("http://embed", client).embed(["x" * i for i in range(70)])
    assert batches == [32, 32, 6]
    assert [v[0] for v in out] == [float(i) for i in range(70)]


@pytest.mark.asyncio
async def test_cache_hits_skip_remote():
    calls = []

    class Inner:
        model = "BAAI/bge-m3"
        dim = 2

        async def embed(self, texts):
            calls.append(list(texts))
            return [[1.0, float(len(t))] for t in texts]

    redis = FakeRedis(decode_responses=True)
    cached = CachedEmbedder(Inner(), redis)
    first = await cached.embed(["a", "bb"])
    second = await cached.embed(["bb", "a", "ccc"])
    assert calls == [["a", "bb"], ["ccc"]]
    assert first == [[1.0, 1.0], [1.0, 2.0]]
    assert second == [[1.0, 2.0], [1.0, 1.0], [1.0, 3.0]]
    key = cache_key("BAAI/bge-m3", "a")
    assert key.endswith(hashlib.sha256("BAAI/bge-m3\na".encode()).hexdigest())
    assert 0 < await redis.ttl(key) <= 2_592_000


@pytest.mark.asyncio
async def test_cache_dedupes_misses_and_rejects_short_replies():
    calls = []

    class Inner:
        model = "m"
        dim = 1

        async def embed(self, texts):
            calls.append(list(texts))
            return [[1.0]] * (len(texts) - (1 if "drop" in texts else 0))

    cached = CachedEmbedder(Inner(), FakeRedis(decode_responses=True))
    assert await cached.embed(["x", "x", "y"]) == [[1.0], [1.0], [1.0]]
    assert calls == [["x", "y"]]
    with pytest.raises(ValueError, match="vectors"):
        await cached.embed(["z", "drop"])


@pytest.mark.asyncio
async def test_embeddings_never_go_to_an_outside_provider(monkeypatch):
    monkeypatch.setenv("EMBEDDING_PROVIDER", "api")
    async with client_for(lambda r: httpx.Response(200, json={})) as client:
        with pytest.raises(RuntimeError):
            get_embedder(client)
        monkeypatch.setenv("EMBEDDING_PROVIDER", "tei")
        assert isinstance(get_reranker(client), SimilarityReranker)
        monkeypatch.setenv("RERANK_PROVIDER", "tei")
        assert isinstance(get_embedder(client), TeiEmbedder)
        assert isinstance(get_reranker(client), TeiReranker)
        cached = get_embedder(client, FakeRedis(decode_responses=True))
        assert isinstance(cached, CachedEmbedder)
        assert cached.model == "BAAI/bge-m3"


@pytest.mark.asyncio
async def test_rerank_returns_scores_in_input_order():
    def handler(request):
        body = json.loads(request.content)
        assert body["query"] == "q"
        ranked = [{"index": i, "score": float(i) / 10} for i in range(len(body["texts"]))]
        return httpx.Response(200, json=sorted(ranked, key=lambda r: -r["score"]))

    async with client_for(handler) as client:
        scores = await TeiReranker("http://rerank", client).rerank("q", [str(i) for i in range(40)])
    assert scores[:3] == [0.0, 0.1, 0.2]
    assert scores[32:34] == [0.0, 0.1]
    assert len(scores) == 40


@pytest.mark.asyncio
async def test_similarity_reranker_scores_by_cosine():
    class Fixed:
        model = "m"
        dim = 2

        async def embed(self, texts):
            table = {"q": [1.0, 0.0], "same": [2.0, 0.0], "other": [0.0, 1.0]}
            return [table[t] for t in texts]

    scores = await SimilarityReranker(Fixed()).rerank("q", ["other", "same"])
    assert scores == [0.0, 1.0]


@pytest.mark.asyncio
async def test_rerank_defaults_to_similarity_and_tei_is_opt_in(monkeypatch):
    monkeypatch.setenv("EMBEDDING_PROVIDER", "tei")
    monkeypatch.delenv("RERANK_PROVIDER", raising=False)
    async with client_for(lambda r: httpx.Response(200, json={})) as client:
        assert isinstance(get_reranker(client), SimilarityReranker)
        monkeypatch.setenv("RERANK_PROVIDER", "tei")
        assert isinstance(get_reranker(client), TeiReranker)


async def _embed_all(texts_per_call: list[list[str]]):
    """Runs the calls at once. Returns the vectors, the request sizes and the most requests open."""
    sizes, open_now, most = [], 0, 0

    async def handler(request):
        nonlocal open_now, most
        inputs = json.loads(request.content)["inputs"]
        sizes.append(len(inputs))
        open_now += 1
        most = max(most, open_now)
        await asyncio.sleep(0.01)
        open_now -= 1
        return httpx.Response(200, json=[[float(len(t)), 0.0] for t in inputs])

    async with client_for(handler) as client:
        embedder = TeiEmbedder("http://embed", client)
        out = await asyncio.gather(*(embedder.embed(texts) for texts in texts_per_call))
    return out, sizes, most


@pytest.mark.asyncio
async def test_with_one_place_calls_reach_the_server_one_after_another(monkeypatch):
    monkeypatch.setenv("EMBED_AT_ONCE", "1")
    _, sizes, most = await _embed_all([["a"]] * 5)
    assert (len(sizes), most) == (5, 1)


@pytest.mark.asyncio
async def test_a_small_batch_setting_splits_the_texts_and_keeps_their_order(monkeypatch):
    monkeypatch.setenv("EMBED_BATCH", "4")
    out, sizes, _ = await _embed_all([["x" * i for i in range(10)]])
    assert sizes == [4, 4, 2]
    assert [v[0] for v in out[0]] == [float(i) for i in range(10)]


@pytest.mark.asyncio
@pytest.mark.parametrize("value", ["", "0", "-1", "99", "1.5", "two"])
async def test_a_wrong_setting_gives_the_default(monkeypatch, value):
    monkeypatch.setenv("EMBED_AT_ONCE", value)
    monkeypatch.setenv("EMBED_BATCH", value)
    _, sizes, most = await _embed_all([["a"] * 40] + [["a"]] * 5)
    assert (max(sizes), most) == (32, 3)
