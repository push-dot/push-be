from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Any
from uuid import UUID

from app.claimctx import ends_the_run
from app.domain.posting_match import (
    FIT_FLOOR,
    SCORE_CAP,
    present_match,
    rank_postings,
    render_matches,
)

if TYPE_CHECKING:
    from app.db import DB

_SCORING = 4


def _uuid(value: object) -> UUID | None:
    if value in (None, ""):
        return None
    try:
        return UUID(str(value))
    except ValueError:
        return None


async def find_matching_postings(postings: list[dict[str, Any]], user_vectors: list[list[float]] | None, conditions: dict[str, Any] | None, *, score_fit: Callable[[dict[str, Any], Any], Awaitable[dict[str, Any] | None]], cap: int = SCORE_CAP) -> dict[str, Any]:
    ranked = rank_postings(postings, user_vectors, conditions or {})
    chosen = ranked[:cap]
    limit = asyncio.Semaphore(_SCORING)

    async def score(row: dict[str, Any]) -> dict[str, Any]:
        async with limit:
            try:
                view = await score_fit(row, (conditions or {}).get("documentId"))
            except Exception as err:
                if ends_the_run(err):
                    raise
                # One unreadable judge answer must not fail the match and orphan the other scores.
                logging.getLogger(__name__).warning(
                    "fit score failed posting=%s", row.get("id"), exc_info=True)
                view = None
            return present_match(row, view)

    # gather keeps the ranked order; the sort below decides the final one.
    items = list(await asyncio.gather(*(score(row) for row in chosen)))
    if (conditions or {}).get("minFit"):
        items = [
            item for item in items
            if item.get("fitScore") is not None and float(item["fitScore"]) >= FIT_FLOOR
        ]
    items.sort(key=lambda item: (
        -(item["fitScore"] if item.get("fitScore") is not None else -1),
        -item["similarity"],
        item["postingId"],
    ))
    header = None
    if (conditions or {}).get("minFit") and len(items) < cap:
        header = f"7점 이상인 공고가 {len(items)}개예요."
    return {"items": items, "scored": len(chosen), "text": render_matches(items, header=header)}


async def run_quick_match(db: DB | None, user_id: UUID | str | None, inputs: dict[str, Any] | None, job_id: UUID | str | None = None) -> dict[str, Any]:
    from app.harness.binding import current_ai_gate
    from app.infrastructure.posting_fit_cache import load_fit
    from app.infrastructure.posting_match import (
        latest_document_id,
        load_corpus,
        require_live_document,
    )

    conditions = dict(inputs or {})
    user = _uuid(user_id)
    document_id = _uuid(conditions.get("documentId"))
    query = None if db is None else db.q()
    if query is not None and document_id is not None and user is not None:
        await require_live_document(query, user, document_id)
    if query is not None and document_id is None and user is not None:
        document_id = await latest_document_id(query, user)
        if document_id is not None:
            conditions["documentId"] = str(document_id)
    postings, user_vectors = await load_corpus(query, user, document_id)
    gate = current_ai_gate()

    async def score_fit(row: dict[str, Any], doc: Any) -> dict[str, Any] | None:
        parsed = _uuid(doc)
        if query is None or user is None or parsed is None:
            return None
        return await load_fit(
            query, user, row["id"], parsed, gate=gate, job_id=job_id)

    return await find_matching_postings(
        postings, user_vectors, conditions, score_fit=score_fit)
