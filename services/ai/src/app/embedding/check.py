"""Live checks of the configured embedder and reranker, for the daily provider check."""

from __future__ import annotations

import math

import httpx

from app.embedding.factory import get_embedder, get_reranker

EMBED_TEXTS = (
    "결제 시스템 장애 대응 시간을 40% 줄였습니다.",
    "PostgreSQL 쿼리 튜닝으로 응답 속도를 개선했습니다.",
)
RERANK_QUERY = "백엔드 개발자 채용 공고"
RERANK_TEXTS = (
    "Python과 PostgreSQL을 사용하는 백엔드 개발자를 찾습니다.",
    "마케팅 콘텐츠 제작 경험이 필요합니다.",
    "결제 시스템 운영 경험이 있습니다.",
)


class SchemaError(ValueError):
    """The provider answered 200 with a body this check cannot use."""


async def check_embedding(client: httpx.AsyncClient) -> None:
    embedder = get_embedder(client)
    try:
        vectors = await embedder.embed(list(EMBED_TEXTS))
    except (KeyError, IndexError, TypeError):
        raise SchemaError("embedding payload") from None
    if len(vectors) != len(EMBED_TEXTS):
        raise SchemaError("embedding count")
    dim = getattr(embedder, "dim", None)
    for vector in vectors:
        if (
            not isinstance(vector, list)
            or len(vector) != dim
            or not all(isinstance(value, (int, float)) for value in vector)
        ):
            raise SchemaError("embedding vector")


async def check_rerank(client: httpx.AsyncClient) -> None:
    reranker = get_reranker(client)
    try:
        scores = await reranker.rerank(RERANK_QUERY, list(RERANK_TEXTS))
    except (KeyError, IndexError, TypeError):
        raise SchemaError("rerank payload") from None
    if len(scores) != len(RERANK_TEXTS) or not all(
        isinstance(score, (int, float)) and math.isfinite(score) for score in scores
    ):
        raise SchemaError("rerank scores")


CHECKS = {"embedding": check_embedding, "rerank": check_rerank}
