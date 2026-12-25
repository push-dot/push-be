"""What only the first turn of a process would do, done before the worker says it is up."""

from __future__ import annotations

import logging
from typing import Any

logger = logging.getLogger(__name__)


async def warm_start(svc: Any) -> None:
    """Imports, the model client and the graphs. No database read and no request to the provider."""
    try:
        from app.framework.models import chat_model
        from app.framework.permit import AiPermit
        from app.harness.registry import REGISTRY

        config = svc.ai.config
        # Building one imports the SDK's request and answer types and makes the shared client.
        chat_model(permit=AiPermit(None, None), api_key=config.managed_ai_key or "start",
                   model=config.model_free, base_url=config.ai_base_url)
        for spec in REGISTRY.values():
            svc.graph._graph(spec)
    except Exception:
        # A first turn that is slow is better than a worker that does not start.
        logger.warning("warm start failed", exc_info=True)
