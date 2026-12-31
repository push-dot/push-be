"""What a turn saves: the flow state, the messages, the memory and the usage."""
from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import Coroutine
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any
from uuid import UUID

from app.domain import entities as ent
from app.framework.tasks import spawn
from app.harness.runtime_state import (
    _RESUME_KEYS,
    _stable_ids,
    _user_message,
    _user_text,
)
from app.harness.sources import listed
from app.jsonutil import to_jsonable

if TYPE_CHECKING:
    from app.db import DB

_PLACEHOLDER_TITLES = {"새 채팅", "New chat", ""}


async def _shield_settle_turn(coro: Coroutine[Any, Any, object]) -> None:
    """Finish usage settle/release when the stream generator is torn down on shutdown."""
    task = spawn(coro, name="runtime.settle_turn")
    try:
        await asyncio.shield(task)
    except asyncio.CancelledError:
        await task
        raise


async def _save_resume_state(db: DB, conversation_id: UUID | str, values: dict[str, Any]) -> None:
    saved = {key: values.get(key) for key in _RESUME_KEYS if key in values}
    await db.q().execute(
        "UPDATE conversations SET resume_state = $2::jsonb WHERE id = $1",
        conversation_id,
        json.dumps(to_jsonable(saved), ensure_ascii=False),
    )


async def _remember_turn(db: DB, payload: dict[str, Any], reply: str) -> None:
    from app.harness.personal.conversation_memory import (
        SAVE_TIMEOUT_S,
        busy,
        note_failed_save,
        remember_turn,
        self_hosted,
        shared_embedder,
    )
    if not self_hosted():
        return
    if busy():
        note_failed_save()  # the look for missed turns saves it later
        return
    try:
        await asyncio.wait_for(remember_turn(
            db, shared_embedder(), payload.get("user_id"), payload.get("conversation_id"),
            _stable_ids(payload.get("job_id"))[1], _user_text(payload), reply), SAVE_TIMEOUT_S)
    except Exception:
        # The reply is already saved; a turn left out of memory only recalls less later.
        logging.getLogger(__name__).warning("conversation memory save failed", exc_info=True)
        note_failed_save()


async def _persist_user_text(svc: Any, payload: dict[str, Any]) -> None:
    if not _user_text(payload):
        return
    conversation = await svc.conversations.get(payload["user_id"], payload["conversation_id"])
    now = datetime.now(UTC)
    await svc.conversations.upsert_user_message(_user_message(payload, conversation, now))


async def _persist(svc: Any, payload: dict[str, Any], reply: str, ai: ent.AiOptions | None, turn: dict[str, Any],
    error: ent.OperationError | None = None) -> ent.Operation:
    from app.domain.services.ai_service import record_usage
    user_id = payload["user_id"]
    conversation = await svc.conversations.get(user_id, payload["conversation_id"])
    now = datetime.now(UTC)
    user_msg_id, assistant_msg_id, op_id = _stable_ids(payload.get("job_id"))
    text = _user_text(payload)
    user_msg = _user_message(payload, conversation, now)
    assistant_msg = ent.Message(
        id=assistant_msg_id, user_id=user_id, conversation_id=conversation.id,
        role="ASSISTANT", text=reply, attachments=[], operation_id=op_id, created_at=now)
    # Ids only: the turn's text lives in messages alone, so an erase of the thread leaves no copy.
    value = {"assistantMessageId": str(assistant_msg_id), "approvalIds": []}
    if text:
        value["userMessageId"] = str(user_msg_id)
    op = ent.Operation(
        id=op_id, user_id=user_id, type=ent.OP_CHAT_MESSAGE,
        application_id=conversation.application_id,
        status=ent.OP_FAILED if error is not None else ent.OP_SUCCEEDED,
        result=(None if error is not None
                else ent.OperationResult(kind=ent.OP_CHAT_MESSAGE, value=value)),
        error=error,
        created_at=now, updated_at=now)
    completion = ent.AICompletion(
        text=reply, input_tokens=turn.get("input_tokens", 0),
        output_tokens=turn.get("output_tokens", 0))

    found = listed()

    async def work() -> None:
        if text:
            await svc.conversations.upsert_user_message(user_msg)
        await svc.conversations.create_message(assistant_msg)
        if found:
            await svc.db.q().execute(
                "UPDATE messages SET attachments = $2::jsonb WHERE id = $1",
                assistant_msg_id,
                json.dumps(found, ensure_ascii=False),
            )
        await svc.ops.create(op)
        if ai is not None and turn.get("checked"):
            usage_ids = [turn["usage_id"]] if turn.get("usage_id") else []
            await record_usage(svc.usage, user_id, op_id, ai, completion, usage_ids,
                               job_id=payload.get("job_id"))
        if text and (conversation.title or "") in _PLACEHOLDER_TITLES:
            fresh = await svc.conversations.get(user_id, conversation.id)
            fresh.title = text[:40]
            await svc.conversations.update(fresh, fresh.revision)

    await svc.db.run(work)
    return op
