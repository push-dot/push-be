"""Applications, bookmarks, postings, fit, interviews and career search."""
from __future__ import annotations

from typing import Any
from urllib.parse import urlencode
from uuid import UUID

from app.domain.pagination import PageRequest
from app.framework.fit_judge import judge_fit
from app.framework.permit import AiPermit
from app.harness.binding import current_ai_gate
from app.harness.core_client import CoreError, idempotency_key
from app.harness.personal.tool_args import (
    CareerQuery,
    EmptyArgs,
    FitArgs,
    MatchArgs,
    PrepareArgs,
    SearchPostings,
    StageArgs,
)
from app.harness.personal.tool_core import _cell, _svc
from app.harness.reply_lang import turn_lang
from app.harness.tools import ToolContext
from app.harness.turn import turn_model
from app.infrastructure.posting_fit_cache import load_fit, read_plan
from app.jsonutil import to_jsonable

_APPLICATION_FOR_STAGE = "SELECT revision, notes FROM applications WHERE id = $1 AND user_id = $2"


async def _update_stage(ctx: ToolContext, args: StageArgs) -> dict[str, Any]:
    if ctx.db is None:
        raise CoreError(503, "UNAVAILABLE", "no database")
    row = await ctx.db.q().fetchrow(_APPLICATION_FOR_STAGE, args.application_id, ctx.user_id)
    if row is None:
        raise CoreError(404, "NOT_FOUND", "resource not found")
    body: dict[str, Any] = {"stage": args.stage, "expectedRevision": int(_cell(row, "revision"))}
    if args.note:
        existing = str(_cell(row, "notes") or "")
        body["notes"] = f"{existing}\n{args.note}" if existing else args.note
    return await ctx.core.call(
        "PATCH",
        f"/api/v1/applications/{args.application_id}",
        user_id=ctx.user_id,
        company_id=ctx.company_id,
        json=body,
        idempotency_key=idempotency_key(ctx.job_id, ctx.tool_call_id),
    )


async def _list_applications(ctx: ToolContext, _args: EmptyArgs) -> dict[str, Any]:
    svc = _svc()
    application_svc = getattr(svc, "application_svc", None) if svc else None
    if application_svc is None:
        return {"items": []}
    page = await application_svc.list(UUID(ctx.user_id), None, "", PageRequest())
    return {"items": to_jsonable(page.items)}


def _user_id(ctx: ToolContext) -> UUID | None:
    try:
        return UUID(ctx.user_id)
    except ValueError:
        return None


async def _list_bookmarks(ctx: ToolContext, _args: EmptyArgs) -> dict[str, Any]:
    return await ctx.core.call(
        "GET", "/api/v1/me/bookmarks", user_id=ctx.user_id, company_id=ctx.company_id,
    )


async def _get_fit_score(ctx: ToolContext, args: FitArgs) -> dict[str, Any]:
    gate = current_ai_gate()
    job_id = ctx.usage_job_id or None
    if args.posting_id is not None and ctx.db is not None:
        view = await load_fit(
            ctx.db.q(), UUID(ctx.user_id), args.posting_id,
            args.document_id or UUID(int=0), gate=gate, job_id=job_id)
        return view if view is not None else {"error": "NOT_FOUND"}
    query = None if ctx.db is None else ctx.db.q()
    user_id = None if query is None else _user_id(ctx)
    return await judge_fit(
        args.requirements, args.keywords, args.description, args.content,
        await read_plan(query, user_id), permit=AiPermit(ctx.db.q if ctx.db else None, user_id), gate=gate, job_id=job_id, user_id=user_id)


async def _prepare_interview(ctx: ToolContext, args: PrepareArgs) -> dict[str, Any]:
    svc = _svc()
    interviews = getattr(svc, "interviews", None) if svc else None
    if interviews is None:
        return {"error": "UNAVAILABLE"}
    from app.harness.personal.interview_prep import not_checked

    missed: list[bool] = []
    token = not_checked.set(missed)
    try:
        op = await interviews.prepare(
            UUID(ctx.user_id), args.interview_id, args.expected_revision, None,
            model=turn_model.get())
    finally:
        not_checked.reset(token)
    result: dict[str, object] = to_jsonable(op)
    if missed:
        result["note"] = (
            "The answers were not compared with the sources. Tell the user they are unchecked."
            if turn_lang.get() == "en" else
            "답변을 서류·근거와 대조하지 못했어요. "
            "사용자에게 대조하지 않은 답변이라고 알려 주세요.")
    return result


async def _find_matching_postings(ctx: ToolContext, args: MatchArgs) -> dict[str, Any]:
    from app.domain.quick_starts import conditions_from_chips
    from app.domain.services.posting_match import run_quick_match

    conditions = conditions_from_chips(args.chips)
    conditions["minFit"] = args.min_fit
    if args.document_id is not None:
        conditions["documentId"] = str(args.document_id)
    result = await run_quick_match(ctx.db, ctx.user_id, conditions, job_id=ctx.usage_job_id) or {}
    from app.harness.personal.upcoming import with_days_left

    return {
        "items": with_days_left(list(result.get("items") or [])),
        "text": result.get("text") or "",
    }


async def _search_postings(ctx: ToolContext, args: SearchPostings) -> dict[str, Any]:
    """Core matches q as one substring; a phrase with no hit is retried word by word."""
    async def search(q: str) -> dict[str, Any]:
        path = "/api/v1/postings" + ("?" + urlencode({"q": q}) if q else "")
        result = await ctx.core.call(
            "GET", path, user_id=ctx.user_id, company_id=ctx.company_id, json=None,
            idempotency_key=None, approval_id=None)
        return result or {}

    q = args.q.strip()
    result = await search(q)
    found = list(result.get("data") or [])
    words = [w for w in q.split() if len(w) >= 2]
    if found or len(words) < 2:
        return _with_days_left(result)
    seen, merged = set(), []
    for word in words:
        for item in (await search(word)).get("data") or []:
            key = item.get("id")
            if key not in seen:
                seen.add(key)
                merged.append(item)
    return _with_days_left(
        {"data": merged[:20], "note": f"'{q}' 전체로는 없어서 단어마다 찾았어요."}
    )


def _with_days_left(result: dict[str, Any]) -> dict[str, Any]:
    from app.harness.personal.upcoming import with_days_left

    if isinstance(result.get("data"), list):
        return {**result, "data": with_days_left(result["data"])}
    return result


async def _search_career(ctx: ToolContext, args: CareerQuery) -> dict[str, Any]:
    svc = _svc()
    if svc is None or getattr(svc, "ai", None) is None:
        return {"text": ""}
    from app.framework.rag import search_career_context
    text = await search_career_context(
        svc,
        {"text": args.query, "user_id": ctx.user_id, "job_id": ctx.usage_job_id},
        set(),
    )
    return {"text": text or ""}
