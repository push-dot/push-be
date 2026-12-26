"""The rule of core-api's apply route, asked before the approval card is shown."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any
from uuid import UUID

from app.harness.tools import SAID_TO_MODEL

if TYPE_CHECKING:
    from app.db import DB

# True when a send would be refused: past the last day in Korea, no accepted offer for it, and not applied already.
LATE_SQL = (
    "SELECT EXISTS (SELECT 1 FROM job_postings p WHERE p.id = $1 AND p.deadline < (now() AT TIME ZONE 'Asia/Seoul')::date "
    "AND NOT EXISTS (SELECT 1 FROM offers o WHERE o.profile_user_id = $2 AND o.posting_id = p.id AND o.status = 'ACCEPTED') "
    "AND NOT EXISTS (SELECT 1 FROM applications a JOIN jobs j ON j.id = a.job_id "
    "WHERE a.user_id = $2 AND j.source_posting_id = p.id))"
)


async def apply_refusal(db: DB | None, user_id: str, posting_id: UUID | None) -> dict[str, Any] | None:
    if db is None or posting_id is None or await db.q().fetchval(LATE_SQL, posting_id, UUID(user_id)) is not True:
        return None
    code = "POSTING_DEADLINE_PASSED"
    return {"error": code, "message": SAID_TO_MODEL[code]}
