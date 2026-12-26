"""One turn's shared primitives: the model in flight, the tool cap, flow moves and the notes reset.

The graph builder and the tool packages both import these here. A tool package importing
app.harness.graph would close a cycle, because graph imports the personal prompt at module load.
"""

from __future__ import annotations

import contextvars
import re
from typing import TYPE_CHECKING, Any
from urllib.parse import unquote, urlsplit
from uuid import UUID

from langgraph.types import Command

from app.harness.policy import Exposure

if TYPE_CHECKING:
    from app.db import DB

_CAP = 8

turn_model: contextvars.ContextVar[Any] = contextvars.ContextVar("harness_turn_model", default=None)


def enter_flow(name: str, **update: Any) -> Command[Any]:
    return Command(update=update, goto=name)


async def drop_flow_notes(db: DB, conversation_id: UUID | str | None) -> None:
    """The notes ledger and stage entries live per conversation, a flow per posting: a flow that
    starts without the last flow's inputs must not read its evidence, ask slot or steer."""
    from app.harness.evidence_loop.workspace import NOTES_FILE

    if db is None or not conversation_id:
        return
    await db.q().execute(
        "DELETE FROM workspace_files WHERE conversation_id = $1 "
        "AND (name = $2 OR starts_with(name, '01_agent_'))",
        conversation_id,
        NOTES_FILE,
    )


# shortcut: a hyphenated slug, a Hangul name or short pieces split by `/` pass as titles, so data
# hidden there is not caught; card every granted-host path the thread did not hold if that matters.
_CARRIES_DATA = re.compile(r"@|%25|%40|[A-Za-z0-9_]{20,}|\d[\d\s().-]{7,}\d")


def _dictated(url: str, exposure: Exposure, seen: str, granted: bool) -> bool:
    """Whether untrusted text could have built this address to carry the user's data out. Right
    after such text, any address the thread does not hold; with such text only earlier in the
    thread, one with a query string, an `@` or a long opaque token in its path, or off a granted
    host, so a bot still opens other pages of a granted site."""
    if exposure is Exposure.NONE or url in seen:
        return False
    if exposure is Exposure.RUN or not granted:
        return True
    parts = urlsplit(url)
    return bool(parts.query) or any(
        _CARRIES_DATA.search(path) for path in (parts.path, unquote(parts.path))
    )
