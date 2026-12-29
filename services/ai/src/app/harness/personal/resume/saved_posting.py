from __future__ import annotations

import json
import logging
from typing import TYPE_CHECKING, Any, cast
from uuid import UUID, uuid4

from app.domain.ui_text import text_lang
from app.infrastructure.store_jobs import stored_source_text

if TYPE_CHECKING:
    from app.db import DB

_log = logging.getLogger(__name__)

_URL_DEDUPE_SQL = (
    "SELECT id FROM jobs WHERE user_id = $1 AND source_url = $2 AND archived = false "
    "ORDER BY created_at DESC LIMIT 1"
)
_TEXT_DEDUPE_SQL = (
    "SELECT id FROM jobs WHERE user_id = $1 AND source_kind = 'TEXT' AND source_text = $2 "
    "AND archived = false LIMIT 1"
)
_INSERT_SQL = (
    "INSERT INTO jobs (id, user_id, revision, company, title, source_kind, source_url, "
    "source_text, requirements, preferred, keywords, risks, deadline, language, archived, "
    "created_at, updated_at) VALUES ($1, $2, 1, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, "
    "$10::jsonb, '[]'::jsonb, NULL, $11, false, now(), now())"
)


async def save_posting(db: DB | None, user_id: str, pages: dict[str, Any], body: dict[str, Any]) -> str | None:
    try:
        if db is None or not pages:
            return None
        company = body.get("company")
        title = body.get("title")
        if not str(company or "").strip() or not str(title or "").strip():
            return None
        url, text = next(iter(pages.items()))
        url = str(url)
        text = str(text)[:200_000]
        if not text.strip():
            return None
        source_url = url if url.startswith(("http://", "https://")) else None
        source_kind = "URL" if source_url else "TEXT"
        owner = UUID(user_id)
        if source_url:
            row = await db.q().fetchrow(_URL_DEDUPE_SQL, owner, source_url)
        else:
            row = await db.q().fetchrow(_TEXT_DEDUPE_SQL, owner, text)
        if row:
            return str(row["id"])
        job_id = uuid4()
        await db.q().execute(
            _INSERT_SQL,
            job_id,
            owner,
            cast("str", company)[:200],
            cast("str", title)[:300],
            source_kind,
            source_url,
            stored_source_text(source_kind, text),
            json.dumps(body.get("required") or [], ensure_ascii=False),
            json.dumps(body.get("preferred") or [], ensure_ascii=False),
            json.dumps(body.get("keywords") or [], ensure_ascii=False),
            text_lang(text),
        )
        return str(job_id)
    except Exception as exc:
        _log.warning("save_posting failed: %s", type(exc).__name__)
        return None
