"""O-107: exactly one result card and one doc-done push per background job.

The card and the notification row are written in the same transaction as the
DONE transition. Core then turns that notification into a push exactly once
(dedupe key doc-done:<job>, notification id derived from the job).
"""

from __future__ import annotations

from datetime import datetime
from typing import Any
from uuid import NAMESPACE_URL, UUID, uuid5

from app.domain.a2ui import surfaces

BACKGROUND_TYPES = frozenset({"document", "ingest"})


def result_card(job: dict[str, Any], result: dict[str, Any]) -> dict[str, Any]:
    payload = job.get("payload") or {}
    document_id = result.get("documentId") or payload.get("documentId")
    if job["type"] == "document":
        heading = "서류를 저장했어요"
        title = result.get("title") or result.get("fileName") or "서류"
    else:
        heading = "자료를 읽었어요"
        title = result.get("title") or "자료"
    card: dict[str, Any] = {
        "type": "result",
        "source": "document",
        "heading": heading,
        "title": str(title),
        "sid": str(uuid5(NAMESPACE_URL, f"doc-result:{job['id']}")),
    }
    if document_id:
        card["documentId"] = str(document_id)
    projection = surfaces("result", card)
    if projection is not None:
        card["a2ui"] = projection
    return card


def doc_done_payload(
    job: dict[str, Any], result: dict[str, Any], now: datetime
) -> tuple[UUID, dict[str, Any]]:
    job_id = str(job["id"])
    payload = job.get("payload") or {}
    document_id = result.get("documentId") or payload.get("documentId")
    title = "서류가 준비됐어요" if job["type"] == "document" else "자료 수집이 끝났어요"
    body = str(result.get("title") or result.get("fileName") or "")
    target = (
        {"kind": "document", "id": str(document_id)}
        if document_id
        else {"kind": "job", "id": job_id}
    )
    note_id = uuid5(NAMESPACE_URL, f"doc-done-notification:{job_id}")
    created = now.isoformat().replace("+00:00", "Z")
    return note_id, {
        "notificationId": str(note_id),
        "userId": str(job["user_id"]),
        "kind": "AI_DONE",
        "title": title,
        "body": body,
        "target": target,
        "createdAt": created,
        "source": "bot",
    }


async def insert_completion(
    conn: Any, job: dict[str, Any], result: dict[str, Any], now: datetime
) -> None:
    """Run inside the DONE transaction. The ai_jobs update is the idempotency gate."""
    if job["type"] not in BACKGROUND_TYPES:
        return
    await conn.execute(
        "INSERT INTO chat_events (job_id, type, payload) VALUES ($1, 'result', $2)",
        job["id"],
        result_card(job, result),
    )
    note_id, payload = doc_done_payload(job, result, now)
    # Core sends the push for this row; the notify worker sees the existing id
    # and only delivers it, so there is one notification and one push.
    await conn.execute(
        "INSERT INTO notifications (id, user_id, type, title, body, target, read_at, "
        "created_at, conversation_id, source) "
        "VALUES ($1, $2, 'AI_DONE', $3, $4, $5, NULL, $6, $7, 'bot') "
        "ON CONFLICT (id) DO NOTHING",
        note_id,
        job["user_id"],
        payload["title"],
        payload["body"],
        payload["target"],
        now,
        job.get("conversation_id"),
    )
