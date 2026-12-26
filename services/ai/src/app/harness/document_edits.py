from __future__ import annotations

import json
import os
from typing import Any
from uuid import NAMESPACE_URL, UUID, uuid5

import httpx

from app.domain.errors import DomainError
from app.harness.core_client import CoreClient, CoreError


def env_core() -> CoreClient:
    return CoreClient(os.environ.get("CORE_ORIGIN", ""), os.environ.get("INTERNAL_API_SECRET", ""))


async def apply_edit(core: CoreClient, user_id: str, diff: dict[str, Any], target: dict[str, Any] | None = None) -> dict[str, Any]:
    """Apply chat diff hunks through core (POST /documents/{id}/edits), the only writer of document versions."""
    try:
        document_id = UUID(str(diff.get("documentId")))
    except ValueError:
        raise DomainError(400, "VALIDATION_ERROR", "documentId must be a UUID") from None
    key_material = (
        "push:doc-edit:" + str(user_id) + ":"
        + json.dumps(diff, sort_keys=True, ensure_ascii=False)
    )
    body = {"revisionId": diff.get("revisionId"), "hunks": diff.get("hunks") or []}
    if target is not None:
        key_material += json.dumps(target, sort_keys=True)
        body = {**body, **target}
    key = str(uuid5(NAMESPACE_URL, key_material))
    try:
        return await core.call(
            "POST", f"/api/v1/documents/{document_id}/edits", user_id=str(user_id),
            json=body,
            idempotency_key=key)
    except CoreError as err:
        raise DomainError(err.status, err.code, err.message) from err
    except httpx.HTTPError as err:
        raise DomainError(502, "PROVIDER_ERROR", "core request failed") from err
