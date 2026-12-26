from __future__ import annotations

import json
from collections.abc import AsyncIterator
from typing import Any

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, StreamingResponse

from app.api import schemas as s
from app.api.deps import bind_json, current_user, data, deps, param_id
from app.domain import entities as ent
from app.jsonutil import to_jsonable

router = APIRouter()




@router.get("/operations/{id}")
async def get_operation(id: str, request: Request) -> JSONResponse:
    d = deps(request)
    op = await d.operations.get(current_user(request).id, param_id(id, "id"))
    return data(200, op)


@router.post("/operations/{id}/input")
async def operation_input(id: str, request: Request) -> JSONResponse:
    d = deps(request)
    req = await bind_json(request, s.OpInputReq)
    op = await d.operations.submit_input(current_user(request).id,
                                         param_id(id, "id"), req.fields,
                                         req.source_id)
    return data(200, op)


@router.post("/operations/{id}/cancel")
async def cancel_operation(id: str, request: Request) -> JSONResponse:
    d = deps(request)
    op, changed = await d.operations.cancel(current_user(request).id,
                                             param_id(id, "id"))
    return data(202 if changed else 200, op)


@router.get("/operations/{id}/events")
async def operation_events(id: str, request: Request) -> StreamingResponse:
    """One-shot snapshot of the operation's current state, not a live feed.

    Emits progress, then result/error if terminal, then closes. Clients poll
    or re-request to observe further transitions.
    """
    d = deps(request)
    op = await d.operations.get(current_user(request).id, param_id(id, "id"))
    seq = 0

    def emit(kind: str, payload: Any) -> str:
        nonlocal seq
        seq += 1
        b = json.dumps({"operationId": str(op.id), "sequence": seq,
                        "payload": to_jsonable(payload)})
        return f"id: {op.id}:{seq}\nevent: {kind}\ndata: {b}\n\n"

    async def stream() -> AsyncIterator[str]:
        yield emit("progress", {"status": op.status, "progress": op.progress,
                                "step": op.status})
        if op.status == ent.OP_SUCCEEDED and op.result is not None:
            yield emit("result", op.result.value)
        elif op.status == ent.OP_FAILED:
            yield emit("error", op.error)
        elif op.status == ent.OP_CANCELLED:
            yield emit("error", ent.OperationError(
                code="CANCELLED", message="operation cancelled",
                retryable=False))

    return StreamingResponse(
        stream(), media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "Connection": "keep-alive"})
