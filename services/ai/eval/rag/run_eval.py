"""Retrieval quality on the synthetic set in fixtures/.

    cd services/ai
    python eval/rag/run_eval.py

Runs in memory on the llamaindex chunker. No database writes. Prints one
JSON line with recall@k, MRR and grounded_rate (share of queries whose
top-k text contains an expected answer term). The fixtures are made up;
never add real user data.

    --offline    hashed-bigram embedder, no embedding service needed (proxy
                 for bge-m3; compare engines with it, do not read absolute numbers)
    --fusion     max (old: best raw score) | rrf (reciprocal rank fusion)
    --no-rerank  score the fused order itself, without the reranker
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import math
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))

FIXTURES = Path(__file__).resolve().parent / "fixtures"


def load(fixtures: Path = FIXTURES) -> tuple[list[dict], list[dict]]:
    docs = json.loads((fixtures / "docs.json").read_text())
    queries = json.loads((fixtures / "queries.json").read_text())
    return docs, queries


def recall_at_k(ranked: list[str], relevant: list[str], k: int) -> float:
    return len(set(ranked[:k]) & set(relevant)) / len(relevant)


def reciprocal_rank(ranked: list[str], relevant: list[str]) -> float:
    for rank, doc_id in enumerate(ranked, 1):
        if doc_id in relevant:
            return 1 / rank
    return 0.0


def grounded(texts: list[str], terms: list[str]) -> bool:
    return any(term in text for text in texts for term in terms)


def _cosine(a: list[float], b: list[float]) -> float:
    norm = math.sqrt(sum(x * x for x in a)) * math.sqrt(sum(y * y for y in b))
    return sum(x * y for x, y in zip(a, b, strict=False)) / norm if norm else 0.0


def _trigrams(text: str) -> set[str]:
    padded = "  " + text.lower() + " "
    return {padded[i:i + 3] for i in range(len(padded) - 2)}


def word_similarity(query: str, text: str) -> float:
    q = _trigrams(query)
    return len(q & _trigrams(text)) / len(q) if q else 0.0


class HashEmbedder:
    model = "hash-bigram"
    dim = 256

    async def embed(self, texts: list[str]) -> list[list[float]]:
        out = []
        for text in texts:
            vector = [0.0] * self.dim
            for i in range(len(text) - 1):
                vector[int(hashlib.md5(text[i:i + 2].encode()).hexdigest(), 16) % self.dim] += 1.0
            out.append(vector)
        return out


def llamaindex_chunks(text: str) -> list[str]:
    from app.rag.pipeline import split_nodes
    return [n.get_content() for n in split_nodes(text, {})]


def max_score_fusion(dense: list[tuple[int, float]], keyword: list[tuple[int, float]]) -> list[int]:
    best: dict[int, float] = {}
    for key, score in [*dense, *keyword]:
        best[key] = max(score, best.get(key, score))
    return sorted(best, key=best.__getitem__, reverse=True)


def rrf_fusion(dense: list[tuple[int, float]], keyword: list[tuple[int, float]]) -> list[int]:
    from app.rag.fusion import reciprocal_rank_fusion

    rankings = [[str(key) for key, _ in dense], [str(key) for key, _ in keyword]]
    fused = reciprocal_rank_fusion(rankings)
    return [int(key) for key, _ in fused]


FUSIONS = {"max": max_score_fusion, "rrf": rrf_fusion}
CANDIDATES = 30


class Engine:
    def __init__(self, embedder, reranker, fusion: str = "rrf", rerank: bool = True):
        self.embedder = embedder
        self.reranker = reranker
        self.fuse = FUSIONS[fusion]
        self.fusion = fusion
        self.rerank = rerank
        self.chunks: list[dict] = []

    async def index(self, docs: list[dict]) -> None:
        for doc in docs:
            texts = llamaindex_chunks(doc["text"])
            vectors = await self.embedder.embed(texts) if texts else []
            self.chunks.extend(
                {"doc": doc["id"], "tenant": doc["tenant"], "text": t, "vector": v}
                for t, v in zip(texts, vectors, strict=False))

    async def search(self, query: str, tenant: str, k: int) -> list[dict]:
        pool = [c for c in self.chunks if c["tenant"] == tenant]
        vector = (await self.embedder.embed([query]))[0]
        by_id = dict(enumerate(pool))
        dense = sorted(
            ((i, _cosine(vector, c["vector"])) for i, c in by_id.items()),
            key=lambda item: item[1], reverse=True)[:CANDIDATES]
        keyword = sorted(
            ((i, word_similarity(query, c["text"])) for i, c in by_id.items()),
            key=lambda item: item[1], reverse=True)
        keyword = [item for item in keyword if item[1] >= 0.3][:CANDIDATES]
        merged = [by_id[i] for i in self.fuse(dense, keyword)[:CANDIDATES]]
        if not merged:
            return []
        if not self.rerank:
            return merged[:k]
        scores = await self.reranker.rerank(query, [c["text"] for c in merged])
        return [c for _, c in sorted(zip(scores, merged, strict=False), key=lambda p: p[0], reverse=True)][:k]


async def evaluate(engine: Engine, docs: list[dict], queries: list[dict], k: int = 5) -> dict:
    await engine.index(docs)
    recall = rr = hits = 0.0
    for q in queries:
        top = await engine.search(q["query"], q["tenant"], k)
        ranked = list(dict.fromkeys(c["doc"] for c in top))
        recall += recall_at_k(ranked, q["relevant"], k)
        rr += reciprocal_rank(ranked, q["relevant"])
        hits += grounded([c["text"] for c in top], q["answerTerms"])
    n = len(queries)
    return {
        "engine": "llamaindex",
        "fusion": engine.fusion,
        "rerank": engine.rerank,
        "queries": n,
        f"recall@{k}": round(recall / n, 4),
        "mrr": round(rr / n, 4),
        "grounded_rate": round(hits / n, 4),
    }


async def main() -> None:
    import httpx

    from app.embedding.factory import get_embedder, get_reranker

    parser = argparse.ArgumentParser()
    parser.add_argument("--k", type=int, default=5)
    parser.add_argument("--fusion", choices=sorted(FUSIONS), default="rrf")
    parser.add_argument("--no-rerank", action="store_true")
    parser.add_argument("--offline", action="store_true")
    args = parser.parse_args()
    docs, queries = load()
    async with httpx.AsyncClient(timeout=120) as client:
        if args.offline:
            from app.embedding.api import SimilarityReranker
            embedder = HashEmbedder()
            reranker = SimilarityReranker(embedder)
        else:
            embedder = get_embedder(client)
            reranker = get_reranker(client)
        engine = Engine(embedder, reranker, args.fusion, not args.no_rerank)
        print(json.dumps(await evaluate(engine, docs, queries, args.k)))


if __name__ == "__main__":
    asyncio.run(main())
