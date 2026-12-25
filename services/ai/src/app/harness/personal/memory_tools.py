"""Memories, outcomes, worker notes, tasks and suggestions."""
from __future__ import annotations

import json
from typing import Any

from app.framework.untrusted import as_data
from app.harness.approval import approval_id_for
from app.harness.card_rows import kst_times
from app.harness.personal.terms import terms_apply
from app.harness.personal.tool_args import (
    ForgetMemoryArgs,
    ListTasksArgs,
    OfferCheckArgs,
    ReadMemoryTopicArgs,
    RecallMemoriesArgs,
    RecentOutcomesArgs,
    RememberArgs,
    SuggestArgs,
    UpsertTaskArgs,
    WriteMemoryTopicArgs,
)
from app.harness.personal.tool_core import _with_due_text
from app.harness.policy import Exposure, Origin
from app.harness.tools import ToolContext, emit
from app.harness.turn import turn_model
from app.infrastructure.store_chat_jobs import user_message_id


def _memory_scope(ctx: ToolContext):
    from app.harness.personal.memories import memory_bot_id
    return memory_bot_id({"kind": ctx.bot_kind, "id": ctx.bot_id})


async def _remember(ctx: ToolContext, args: RememberArgs) -> dict:
    from app.harness.personal.memories import remember
    result = await remember(
        ctx.db, ctx.user_id, args.text,
        bot_id=_memory_scope(ctx), kind=args.kind, pinned=args.pinned,
        origin="bot", source_job_id=ctx.job_id,
        source_conversation_id=ctx.conversation_id,
        source_message_id=user_message_id(ctx.job_id),
        source_exposure=ctx.exposure.value, model=turn_model.get(),
        user_request=ctx.origin == Origin.USER_TURN and ctx.exposure is Exposure.NONE,
    )
    if result.get("saved") and result.get("memory_id"):
        memory_id = result["memory_id"]
        emit({
            "type": "result",
            "source": "memory",
            "heading": "기억했어요",
            "title": result["text"],
            "memoryId": memory_id,
            "actions": [{
                "id": "undo_memory",
                "label": "되돌리기",
                "method": "DELETE",
                "path": f"/api/v1/me/memories/{memory_id}",
            }],
        })
    return result


async def _recall_memories(ctx: ToolContext, args: RecallMemoriesArgs) -> dict:
    from app.audit import AuditActor, record_audit_event
    from app.harness.personal.memories import recall

    scope = args.scope
    target = args.target_bot_id
    if scope == "bot" and target is None:
        return {"error": "TARGET_REQUIRED"}
    bot_id = _memory_scope(ctx)
    cross = scope == "all_bots" or (scope == "bot" and str(target) != str(bot_id))
    if cross:
        # Explicit cross-Bot reads only (D-02). Argument names only; memory text never enters
        # the log.
        await record_audit_event(
            ctx.db,
            event_code="memory.cross_bot_read",
            trigger="bot_turn",
            step="recall_memories",
            actor=AuditActor("bot_turn", user_id=ctx.user_id),
            target_id="all_bots" if scope == "all_bots" else str(target),
            args={
                "scope": scope,
                "target_bot_id": str(target) if target else None,
                "query": args.query,
                "memory_id": str(args.memory_id) if args.memory_id else None,
            },
        )
    items = await recall(
        ctx.db, ctx.user_id, bot_id=bot_id, scope=scope, target_bot_id=target,
        query=args.query, memory_id=args.memory_id,
    )
    result = {"items": items}
    if cross:
        result["text"] = as_data(
            json.dumps(kst_times(items), ensure_ascii=False), "cross_bot_memory", None)
    return result


async def _forget_memory(ctx: ToolContext, args: ForgetMemoryArgs) -> dict:
    from app.harness.personal.memories import forget
    return await forget(
        ctx.db, ctx.user_id, args.memory_id, bot_id=_memory_scope(ctx),
        user_request=ctx.approved or (
            ctx.origin == Origin.USER_TURN and ctx.exposure is Exposure.NONE),
        card_id=approval_id_for(ctx.job_id, ctx.tool_call_id) if ctx.approved else None,
    )


async def _read_memory_topic(ctx: ToolContext, args: ReadMemoryTopicArgs) -> dict:
    from app.harness.personal.memory_topics import read_topic
    topic = await read_topic(ctx.db, ctx.user_id, args.slug, _memory_scope(ctx))
    if topic is None:
        return {"error": "NOT_FOUND"}
    return {**topic, "body": as_data(topic["body"], "memory_topic")}


async def _write_memory_topic(ctx: ToolContext, args: WriteMemoryTopicArgs) -> dict:
    from app.harness.personal.memory_topics import upsert_topic
    return await upsert_topic(
        ctx.db, ctx.user_id, args.slug, args.title, args.body, bot_id=_memory_scope(ctx),
        conversation_id=ctx.conversation_id, tool="write_memory_topic")


async def _list_recent_outcomes(ctx: ToolContext, args: RecentOutcomesArgs) -> dict:
    from app.harness.personal.memory_topics import recent_outcomes
    return {"items": await recent_outcomes(ctx.db, ctx.user_id, args.limit)}


async def _list_worker_notes(ctx: ToolContext, args: RecentOutcomesArgs) -> dict:
    from app.harness.personal.worker_notes import list_worker_notes
    return {"items": await list_worker_notes(
        ctx.db, ctx.user_id, bot_id=_memory_scope(ctx), limit=args.limit)}


async def _list_tasks(ctx: ToolContext, args: ListTasksArgs) -> dict[str, Any]:
    if not await terms_apply(ctx.db, ctx.user_id):
        return {"error": "FEATURE_DISABLED"}
    from app.harness.personal.tasks import list_tasks
    items = await list_tasks(
        ctx.db, ctx.user_id, _memory_scope(ctx),
        status=args.status, include_done=args.include_done, limit=args.limit)
    return {"items": [_with_due_text(item) for item in items]}


async def _upsert_task(ctx: ToolContext, args: UpsertTaskArgs) -> dict[str, Any]:
    if not await terms_apply(ctx.db, ctx.user_id):
        return {"error": "FEATURE_DISABLED"}
    from app.harness.personal.tasks import upsert_task
    result = await upsert_task(
        ctx.db, ctx.user_id, _memory_scope(ctx),
        task_id=args.task_id,
        title=args.title,
        status=args.status,
        due_at=args.due_at,
        expected_revision=args.expected_revision,
        conversation_id=ctx.conversation_id,
        application_id=args.application_id,
        calendar_event_id=args.calendar_event_id,
        source_job_id=ctx.job_id,
    )
    return {key: _with_due_text(value) if key in ("task", "current") else value
            for key, value in result.items()}


async def _suggest(ctx: ToolContext, args: SuggestArgs) -> dict[str, Any]:
    if not await terms_apply(ctx.db, ctx.user_id):
        return {"error": "FEATURE_DISABLED"}
    from app.harness.personal.suggestions import create_suggestion
    return await create_suggestion(
        ctx,
        item_key=args.item_key,
        title=args.title,
        body=args.body,
        source_kind=args.source_kind,
        source_id=args.source_id,
    )


async def _offer_check(ctx: ToolContext, args: OfferCheckArgs) -> dict[str, Any]:
    if not await terms_apply(ctx.db, ctx.user_id):
        return {"error": "FEATURE_DISABLED"}
    from app.harness.personal.suggestions import offer_check
    return await offer_check(ctx, title=args.title, question=args.question)
