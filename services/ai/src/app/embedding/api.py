import math

from app.embedding.port import EmbeddingPort


def _cosine(a: list[float], b: list[float]) -> float:
    norm = math.sqrt(sum(x * x for x in a)) * math.sqrt(sum(y * y for y in b))
    return sum(x * y for x, y in zip(a, b, strict=False)) / norm if norm else 0.0


class SimilarityReranker:
    def __init__(self, embedder: EmbeddingPort):
        self.embedder = embedder

    async def rerank(self, query: str, texts: list[str]) -> list[float]:
        vectors = await self.embedder.embed([query, *texts])
        return [_cosine(vectors[0], v) for v in vectors[1:]]
