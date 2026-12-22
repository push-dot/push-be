"""A named, agreed user for a test that builds a model itself (conftest.agreed_user answers yes)."""

from uuid import UUID

from app.framework.permit import AiPermit

PERMIT = AiPermit(lambda: None, UUID(int=1))
