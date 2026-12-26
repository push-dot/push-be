"""Whose data a request to an AI provider carries, and whether that person agreed to it.

chat_model() cannot be called without an AiPermit, and the model it returns asks the permit before every request.
So a new caller has to name a user, and an agreement taken back stops a running job at its next request.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any, cast
from uuid import UUID

from app.domain.employer_chat import current_employer_plan
from app.domain.errors import DomainError

CONSENT_REQUIRED = "CONSENT_REQUIRED"

# $2: a company's Bot turn. The switch for the user's own files is about the personal side only.
_AGREED = (
    "SELECT EXISTS (SELECT 1 FROM user_consents c WHERE c.user_id = $1 AND c.ai_transfer_at IS NOT NULL) "
    "AND ($2::boolean OR COALESCE((SELECT s.allow_ai_read_my_files FROM user_settings s "
    "WHERE s.user_id = $1), true)) AS given"
)


def consent_required(
    message: str = "AI overseas transfer acknowledgment is required", details: dict[str, Any] | None = None
) -> DomainError:
    return DomainError(403, CONSENT_REQUIRED, message, details)


class AiPermit:
    """`query` gives the connection to ask on (DB.q). No user or no database means no request."""

    def __init__(self, query: Callable[[], Any] | None, user_id: UUID | str | None):
        self._query = query
        self._user_id = user_id

    async def check(self) -> None:
        if self._query is None or not self._user_id:
            raise consent_required()
        if not await self._agreed():
            raise consent_required()

    async def _agreed(self) -> bool:
        row = await cast("Callable[[], Any]", self._query)().fetchrow(
            _AGREED, UUID(str(self._user_id)), current_employer_plan() is not None
        )
        return row is not None and bool(row["given"])
