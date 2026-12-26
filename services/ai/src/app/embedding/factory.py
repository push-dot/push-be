from __future__ import annotations

import os
from typing import TYPE_CHECKING, Any

import httpx

from app.embedding.api import SimilarityReranker
from app.embedding.cache import CachedEmbedder
from app.embedding.tei import TeiEmbedder, TeiReranker

if TYPE_CHECKING:
    from app.embedding.port import EmbeddingPort


def _env(name: str, default: str) -> str:
    return os.environ.get(name, "").strip() or default


def _provider() -> str:
    return _env("EMBEDDING_PROVIDER", "tei").lower()


def get_embedder(client: httpx.AsyncClient, redis: Any = None) -> EmbeddingPort:
    # Embeddings are made on our own server. Users' texts never go to an outside provider for this.
    if _provider() != "tei":
        raise RuntimeError("EMBEDDING_PROVIDER must be tei")
    inner = TeiEmbedder(_env("TEI_EMBED_URL", "http://embed:80"), client,
                        model=_env("TEI_EMBED_MODEL", "BAAI/bge-m3"))
    return CachedEmbedder(inner, redis) if redis is not None else inner


def get_reranker(client: httpx.AsyncClient, redis: Any = None) -> TeiReranker | SimilarityReranker:
    if _env("RERANK_PROVIDER", "similarity").lower() == "tei":
        return TeiReranker(_env("TEI_RERANK_URL", "http://rerank:80"), client)
    return SimilarityReranker(get_embedder(client, redis))
