from __future__ import annotations

from uuid import UUID

from app.domain.errors import DomainError

CONSENT_REQUIRED = "CONSENT_REQUIRED"
AI_TRANSFER_UPDATE_REQUIRED = "AI_TRANSFER_UPDATE_REQUIRED"
TRANSFER_CODES = frozenset({CONSENT_REQUIRED, AI_TRANSFER_UPDATE_REQUIRED})


def transfer_error(agreed: bool, needs: str | None) -> str | None:
    """Why material may not go to a company only the current notice names; None when it may."""
    if not agreed:
        return CONSENT_REQUIRED
    return AI_TRANSFER_UPDATE_REQUIRED if needs is not None else None


_SQL = (
    "SELECT COALESCE((SELECT c.ai_transfer_at IS NOT NULL FROM user_consents c "
    "WHERE c.user_id = $1), false) "
    "AND COALESCE((SELECT s.allow_ai_read_my_files FROM user_settings s "
    "WHERE s.user_id = $1), true) "
    "AS given"
)


async def require_consent(db, user_id) -> None:
    """core-api refuses a send without consent.

    This stops a job queued before the user withdrew it.
    """
    row = await db.q().fetchrow(_SQL, UUID(str(user_id)))
    if row is not None and not row["given"]:
        raise DomainError(403, CONSENT_REQUIRED, "AI overseas transfer acknowledgment is required")
