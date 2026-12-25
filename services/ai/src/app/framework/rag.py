from __future__ import annotations

import logging
import os

_DIST = 0.6


def accepted_hits(hits: list[dict], seen: set) -> list[dict]:
    return [hit for hit in hits
            if str(hit.get("evidence_id")) not in seen
            and (hit.get("dist") or 0) < _DIST]


def format_section(hits: list[dict]) -> str:
    if not hits:
        return ""
    return "[관련 근거]\n" + "\n\n".join(
        "- " + hit["title"] + "\n" + hit["text"] for hit in hits)


async def _index_evidence(svc, state) -> None:
    try:
        user_id = state["user_id"]
        store = svc.nodes
        embedder = _retriever(svc).embedder
        missing = await store.evidence_ids_missing_for_user(
            user_id, embedder.model, limit=10)
    except Exception as exc:
        logging.getLogger(__name__).warning("unindexed evidence not listed: %s", type(exc).__name__)
        return
    from app.rag.pipeline import Ingestor
    from app.rag.tenant import Tenant

    ingestor = Ingestor(store, embedder)
    for evidence_id in missing:
        try:
            evidence = await svc.evidence.get(user_id, evidence_id)
            text = (getattr(evidence, "source_text", "") or "").strip()
            if not text:
                continue
            await ingestor.ingest_text(
                Tenant(user_id=user_id), "evidence", evidence_id, text)
        except Exception as exc:
            logging.getLogger(__name__).warning("evidence not indexed: %s", type(exc).__name__)
            continue


_shared: dict = {}


def _retriever(svc):
    if "retriever" not in _shared:
        import httpx

        from app.embedding.factory import get_embedder, get_reranker
        from app.rag.retriever import Retriever

        client = httpx.AsyncClient(timeout=60)
        redis = None
        if os.environ.get("REDIS_URL"):
            from redis.asyncio import Redis
            redis = Redis.from_url(os.environ["REDIS_URL"], decode_responses=True)
        _shared["retriever"] = Retriever(svc.db, get_embedder(client, redis), get_reranker(client, redis))
    return _shared["retriever"]


async def search_career_context(svc, state, seen: set) -> str:
    from app.rag.tenant import Tenant

    await _index_evidence(svc, state)
    hits = await _retriever(svc)._search_llamaindex(
        (state.get("text") or "")[:2000], Tenant(user_id=state["user_id"]), 6, None)
    return format_section([
        {"title": hit.citation_id, "text": hit.text}
        for hit in hits if str(hit.source_id) not in seen])


async def collect_evidence(svc, state, seen: set) -> str:
    return await search_career_context(svc, state, seen)
