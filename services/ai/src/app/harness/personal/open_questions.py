"""O-60: choice cards a new message passed by stay visible as open questions.

They are not rejections: the user never answered them. The next turn carries up to three so the
model can pick one up when the user comes back to it.
"""

from __future__ import annotations

import logging
import json
from typing import Any

from app.framework.untrusted import as_data

OPEN_QUESTIONS_NOTE = "아직 답이 없는 질문이에요. 사용자가 이어서 물으면 그때 답해요."

_OPEN = """
SELECT id, kind, title, options, tool_args, status, created_at
FROM approvals
WHERE conversation_id = $1
  AND status IN ('PENDING', 'SUPERSEDED')
  AND kind IN ('RESUME_GATE', 'EMPLOYER_GATE')
ORDER BY created_at DESC, id DESC
LIMIT 3
"""


def _labels(raw: Any) -> list[str]:
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except ValueError:
            return []
    if not isinstance(raw, list):
        return []
    labels = []
    for item in raw:
        if isinstance(item, dict) and isinstance(item.get("label"), str):
            labels.append(item["label"])
    return labels


async def open_questions(db: Any, conversation_id: Any) -> str | None:
    if db is None or conversation_id is None:
        return None
    try:
        rows = list(await db.q().fetch(_OPEN, conversation_id) or [])
    except Exception as exc:
        logging.getLogger(__name__).warning("open cards not read: %s", type(exc).__name__)
        return None
    lines = []
    for row in rows:
        try:
            title = str(row["title"] or "").strip()
            labels = _labels(row["options"])
        except (KeyError, IndexError, TypeError):
            continue
        if not title:
            continue
        lines.append(f"- {title}" + (f" ({' / '.join(labels)})" if labels else ""))
    if not lines:
        return None
    return OPEN_QUESTIONS_NOTE + "\n" + as_data("\n".join(lines), "open_questions", None)
