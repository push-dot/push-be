from __future__ import annotations

from datetime import datetime
from typing import Any, cast
from uuid import UUID, uuid4

from app.audit import AuditActor, record_audit_event
from app.clock import utcnow
from app.harness.personal.memories import _uid
from app.jsonutil import to_jsonable

TASK_STATUSES = ("open", "waiting", "done", "canceled")
TERMINAL = frozenset({"done", "canceled"})
TRANSITIONS = {
    "open": frozenset({"waiting", "done", "canceled"}),
    "waiting": frozenset({"open", "done", "canceled"}),
    "done": frozenset({"open"}),
    "canceled": frozenset({"open"}),
}

_COLS = (
    "id, user_id, bot_id, conversation_id, application_id, calendar_event_id, "
    "source_job_id, title, status, revision, due_at, waiting_since, created_at, updated_at"
)


def other_active_jobs(asking_job: str) -> str:
    """SQL over ai_jobs: unfinished work other than a push send and the job that asks, if any."""
    return (
        "status IN ('QUEUED', 'RETRY', 'RUNNING') AND type <> 'notify' "
        f"AND id IS DISTINCT FROM {asking_job}::uuid"
    )


def _scope(bot_id: UUID | None, params: list[Any]) -> str:
    if bot_id is None:
        return "bot_id IS NULL"
    params.append(bot_id)
    return f"(bot_id IS NULL OR bot_id = ${len(params)})"


def _row(row: Any) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "user_id": str(row["user_id"]),
        "bot_id": None if row["bot_id"] is None else str(row["bot_id"]),
        "conversation_id": None if row["conversation_id"] is None else str(row["conversation_id"]),
        "application_id": None if row["application_id"] is None else str(row["application_id"]),
        "calendar_event_id": (
            None if row["calendar_event_id"] is None else str(row["calendar_event_id"])
        ),
        "source_job_id": None if row["source_job_id"] is None else str(row["source_job_id"]),
        "title": str(row["title"]),
        "status": str(row["status"]),
        "revision": int(row["revision"]),
        "due_at": row["due_at"],
        "waiting_since": row["waiting_since"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


async def list_tasks(
    db: Any,
    user_id: Any,
    bot_id: Any = None,
    *,
    status: str | None = None,
    include_done: bool = False,
    limit: int = 50,
) -> list[dict[str, Any]]:
    uid = _uid(user_id)
    if db is None or uid is None:
        return []
    params: list[Any] = [uid]
    scope = _scope(_uid(bot_id), params)
    where = f"user_id = $1 AND {scope}"
    if status is not None:
        params.append(status)
        where += f" AND status = ${len(params)}"
    elif not include_done:
        where += " AND status NOT IN ('done', 'canceled')"
    params.append(max(1, min(int(limit), 100)))
    rows = await db.q().fetch(
        f"SELECT {_COLS} FROM bot_tasks WHERE {where} "
        f"ORDER BY (status IN ('done', 'canceled')), due_at NULLS LAST, updated_at DESC, id "
        f"LIMIT ${len(params)}",
        *params,
    )
    return [_row(row) for row in rows or []]


async def _blockers(
    db: Any, uid: UUID, task: dict[str, Any], now: datetime, asking_job_id: UUID | None
) -> dict[str, int]:
    conversation_id = _uid(task.get("conversation_id"))
    application_id = _uid(task.get("application_id"))
    calendar_event_id = _uid(task.get("calendar_event_id"))
    approvals = await db.q().fetchval(
        "SELECT count(*)::int FROM approvals WHERE user_id = $1 AND status = 'PENDING' "
        "AND (($2::uuid IS NOT NULL AND conversation_id = $2) OR target_id = $3)",
        uid,
        conversation_id,
        UUID(str(task["id"])),
    )
    jobs = await db.q().fetchval(
        "SELECT count(*)::int FROM ai_jobs WHERE user_id = $1 "
        f"AND {other_active_jobs('$4')} "
        "AND (($2::uuid IS NOT NULL AND conversation_id = $2) OR id = $3)",
        uid,
        conversation_id,
        _uid(task.get("source_job_id")),
        asking_job_id,
    )
    events = await db.q().fetchval(
        "SELECT count(*)::int FROM calendar_events WHERE user_id = $1 AND starts_at > $2 "
        "AND connection_consented(user_id, source) "
        "AND (id = $3 OR ($4::uuid IS NOT NULL AND application_id = $4))",
        uid,
        now,
        calendar_event_id,
        application_id,
    )
    return {
        "pending_approvals": int(approvals or 0),
        "active_jobs": int(jobs or 0),
        "future_events": int(events or 0),
    }


def _blocked(blockers: dict[str, int]) -> bool:
    return any(count > 0 for count in blockers.values())


async def _event(db: Any, task: dict[str, Any], previous: str | None, actor: str) -> None:
    await db.q().execute(
        "INSERT INTO bot_task_events (task_id, user_id, bot_id, from_status, to_status, "
        "revision, actor) VALUES ($1, $2, $3, $4, $5, $6, $7)",
        task["id"],
        task["user_id"],
        task.get("bot_id"),
        previous,
        task["status"],
        task["revision"],
        actor,
    )


async def _audit(db: Any, task: dict[str, Any], actor: str, status: str) -> None:
    await record_audit_event(
        db,
        event_code="task.upsert",
        trigger="bot_turn",
        step="upsert_task",
        actor=AuditActor("bot_turn", user_id=task["user_id"]),
        target_id=str(task["id"]),
        args={"task_id": str(task["id"]), "status": status, "actor": actor},
    )


def _refusal(
    current: Any, status: str | None, title: str | None, due_at: datetime | None, expected_revision: int | None
) -> dict[str, Any] | None:
    """Why this change is not made: an old revision, a closed task or a step the statuses do not allow."""
    current_task = _row(current)
    if expected_revision is None or int(current["revision"]) != int(expected_revision):
        return {
            "error": "REVISION_CONFLICT",
            "status": 409,
            "current": current_task,
        }
    old_status = str(current["status"])
    new_status = status or old_status
    if old_status in TERMINAL and (
        (new_status != old_status and new_status not in TRANSITIONS[old_status])
        or (title is not None and title != str(current["title"]))
        or (due_at is not None and due_at != current["due_at"])
    ):
        return {
            "error": "TASK_CLOSED",
            "status": 409,
            "current": current_task,
        }
    if new_status != old_status and new_status not in TRANSITIONS[old_status]:
        return {
            "error": "INVALID_TRANSITION",
            "status": 409,
            "from": old_status,
            "to": new_status,
        }
    return None


async def _close_refusal(
    db: Any, uid: UUID, current: Any, task_id: UUID, new_status: str, now: datetime,
    asking_job_id: UUID | None,
) -> dict[str, Any] | None:
    """A task with open approvals, jobs or events is not closed; the refusal is audited."""
    blockers = await _blockers(db, uid, _row(current), now, asking_job_id)
    if _blocked(blockers):
        await record_audit_event(
            db,
            event_code="task.close_refused",
            trigger="bot_turn",
            step="upsert_task",
            actor=AuditActor("bot_turn", user_id=uid),
            target_id=str(task_id),
            args={"task_id": str(task_id), "status": new_status, **blockers},
            refusal_reason="OPEN_DEPENDENCIES",
        )
        return {
            "error": "TASK_BLOCKED",
            "status": 409,
            "blockers": blockers,
        }
    return None


def _waiting_since(current: Any, old_status: str, new_status: str, now: datetime) -> datetime | None:
    if new_status == "waiting" and old_status != "waiting":
        return now
    elif new_status != "waiting":
        return None
    return current["waiting_since"]


async def upsert_task(
    db: Any,
    user_id: Any,
    bot_id: Any = None,
    *,
    task_id: UUID | None = None,
    title: str | None = None,
    status: str | None = None,
    due_at: datetime | None = None,
    expected_revision: int | None = None,
    conversation_id: Any = None,
    application_id: Any = None,
    calendar_event_id: Any = None,
    source_job_id: Any = None,
    actor: str = "bot",
    now: datetime | None = None,
) -> dict[str, Any]:
    uid = _uid(user_id)
    if db is None or uid is None:
        return {"error": "NOT_FOUND", "status": 404}
    moment = now or utcnow()
    clean_title = None if title is None else " ".join(title.split())

    async def work() -> dict[str, Any]:
        if task_id is None:
            new_status = status or "open"
            row = await db.q().fetchrow(
                f"INSERT INTO bot_tasks (id, user_id, bot_id, conversation_id, application_id, "
                f"calendar_event_id, source_job_id, title, status, revision, "
                f"due_at, waiting_since, "
                f"created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,1,$10,$11,$12,$12) "
                f"RETURNING {_COLS}",
                uuid4(),
                uid,
                _uid(bot_id),
                _uid(conversation_id),
                _uid(application_id),
                _uid(calendar_event_id),
                _uid(source_job_id),
                clean_title,
                new_status,
                due_at,
                moment if new_status == "waiting" else None,
                moment,
            )
            task = _row(row)
            await _event(db, task, None, actor)
            await _audit(db, task, actor, new_status)
            return {"task": task}

        current = await db.q().fetchrow(
            f"SELECT {_COLS} FROM bot_tasks WHERE id = $1 AND user_id = $2 FOR UPDATE",
            task_id,
            uid,
        )
        if current is None:
            return {"error": "NOT_FOUND", "status": 404}
        refused = _refusal(current, status, clean_title, due_at, expected_revision)
        if refused is not None:
            return refused
        old_status = str(current["status"])
        new_status = status or old_status
        if new_status in TERMINAL and new_status != old_status:
            refused = await _close_refusal(
                db, uid, current, task_id, new_status, moment, _uid(source_job_id))
            if refused is not None:
                return refused
        waiting_since = _waiting_since(current, old_status, new_status, moment)
        row = await db.q().fetchrow(
            f"UPDATE bot_tasks SET title = $3, status = $4, due_at = $5, waiting_since = $6, "
            f"revision = revision + 1, updated_at = $7 "
            f"WHERE id = $1 AND user_id = $2 AND revision = $8 "
            f"RETURNING {_COLS}",
            task_id,
            uid,
            clean_title if clean_title is not None else str(current["title"]),
            new_status,
            due_at if due_at is not None else current["due_at"],
            waiting_since,
            moment,
            expected_revision,
        )
        if row is None:
            # A concurrent writer moved the revision between the read and the update.
            fresh = await db.q().fetchrow(
                f"SELECT {_COLS} FROM bot_tasks WHERE id = $1 AND user_id = $2", task_id, uid
            )
            return {
                "error": "REVISION_CONFLICT",
                "status": 409,
                "current": None if fresh is None else _row(fresh),
            }
        task = _row(row)
        await _event(db, task, old_status, actor)
        await _audit(db, task, actor, new_status)
        return {"task": task}

    if hasattr(db, "do"):
        return cast(dict[str, Any], to_jsonable(await db.do(work)))
    return cast(dict[str, Any], to_jsonable(await work()))


async def set_task_status(
    db: Any, user_id: Any, task_id: UUID, status: str, expected_revision: int,
    *, now: datetime | None = None,
) -> dict[str, Any]:
    """User route: the status the task already has answers unchanged with no revision check."""
    uid = _uid(user_id)
    if db is None or uid is None:
        return {"error": "NOT_FOUND", "status": 404}
    row = await db.q().fetchrow(
        f"SELECT {_COLS} FROM bot_tasks WHERE id = $1 AND user_id = $2",
        task_id,
        uid,
    )
    if row is None:
        return {"error": "NOT_FOUND", "status": 404}
    old_status = str(row["status"])
    if old_status == status:
        return to_jsonable({"task": _row(row), "unchanged": True})
    if status not in TRANSITIONS[old_status]:
        return {
            "error": "INVALID_TRANSITION",
            "status": 409,
            "from": old_status,
            "to": status,
        }
    result = await upsert_task(
        db,
        uid,
        task_id=task_id,
        status=status,
        expected_revision=expected_revision,
        actor="user",
        now=now,
    )
    if "task" in result:
        result["unchanged"] = False
    return result
