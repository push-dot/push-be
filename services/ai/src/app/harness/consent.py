from __future__ import annotations

from app.framework.permit import CONSENT_REQUIRED, AiPermit

__all__ = ["CONSENT_REQUIRED", "require_consent"]


async def require_consent(db, user_id) -> None:
    """core-api refuses a send without consent.

    This stops a job queued before the user withdrew it.
    """
    await AiPermit(db.q, user_id).check()
