from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from app.api import schemas as s
from app.api.deps import bind_json, current_user, data, param_id
from app.domain.errors import DomainError
from app.harness.personal.tasks import set_task_status

router = APIRouter()


def _task_out(task: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": task["id"],
        "title": task["title"],
        "status": task["status"],
        "revision": task["revision"],
        "botId": task["bot_id"],
        "conversationId": task["conversation_id"],
        "applicationId": task["application_id"],
        "dueAt": task["due_at"],
        "waitingSince": task["waiting_since"],
        "createdAt": task["created_at"],
        "updatedAt": task["updated_at"],
    }


@router.post("/me/tasks/{id}/status")
async def set_task_status_route(id: str, request: Request) -> JSONResponse:
    req = await bind_json(request, s.TaskStatusReq)
    result = await set_task_status(
        request.app.state.db,
        current_user(request).id,
        param_id(id, "id"),
        req.status,
        req.expected_revision,
    )
    error = result.get("error")
    if error == "NOT_FOUND":
        raise DomainError(404, "NOT_FOUND", "task not found")
    if error == "INVALID_TRANSITION":
        raise DomainError(
            409,
            "INVALID_TRANSITION",
            "this move is not allowed",
            {"from": result.get("from"), "to": result.get("to")},
        )
    if error == "REVISION_CONFLICT":
        current = result.get("current")
        raise DomainError(
            409,
            "REVISION_CONFLICT",
            "task changed, reload",
            {"currentRevision": None if current is None else current["revision"]},
        )
    if error == "TASK_BLOCKED":
        raise DomainError(
            409,
            "TASK_BLOCKED",
            "task has open work",
            {"blockers": result["blockers"]},
        )
    if error == "TASK_CLOSED":
        raise DomainError(409, "TASK_CLOSED", "task is closed")
    return data(200, {"task": _task_out(result["task"]), "unchanged": result["unchanged"]})
