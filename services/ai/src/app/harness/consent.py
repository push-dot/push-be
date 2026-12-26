from __future__ import annotations

from typing import TYPE_CHECKING
from uuid import UUID

from app.framework.permit import CONSENT_REQUIRED, AiPermit

if TYPE_CHECKING:
    from app.db import DB

AI_TRANSFER_UPDATE_REQUIRED = "AI_TRANSFER_UPDATE_REQUIRED"
TRANSFER_CODES = frozenset({CONSENT_REQUIRED, AI_TRANSFER_UPDATE_REQUIRED})


def transfer_error(agreed: bool, needs: str | None) -> str | None:
    """Why material may not go to a company only the current notice names; None when it may."""
    if not agreed:
        return CONSENT_REQUIRED
    return AI_TRANSFER_UPDATE_REQUIRED if needs is not None else None


async def require_consent(db: DB, user_id: UUID | str | None) -> None:
    """core-api refuses a send without consent.

    This stops a job queued before the user withdrew it.
    """
    await AiPermit(db.q, user_id).check()
