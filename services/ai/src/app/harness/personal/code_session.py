from __future__ import annotations

from uuid import UUID

from pydantic import BaseModel, Field

from app.clock import utcnow
from app.harness.code_client import CodeClient, CodeError, code_from_env
from app.harness.tools import ToolContext, emit


class OpenCodeSessionArgs(BaseModel):
    title: str = Field(default="Code", max_length=200)
    prompt: str = ""
    repo_full_name: str | None = Field(default=None, alias="repoFullName")
    ref: str | None = None

    model_config = {"populate_by_name": True}


_PRO_PLANS = frozenset({"PRO", "ULTRA"})
_EVENT_STATUSES = frozenset({"creating", "ready", "active", "failed", "archived"})


def _event_status(session_status: str) -> str:
    if session_status in _EVENT_STATUSES:
        return session_status
    if session_status in ("running", "waiting_input"):
        return "active"
    return "ready"


def _repo_payload(repo_full_name: str | None, ref: str | None) -> dict | None:
    if not repo_full_name or "/" not in repo_full_name:
        return None
    owner, name = repo_full_name.split("/", 1)
    if not owner or not name:
        return None
    return {"owner": owner, "name": name, "ref": ref or ""}


async def _user_plan(db, user_id: str) -> str:
    row = await db.q().fetchrow("SELECT plan FROM users WHERE id = $1::uuid", UUID(user_id))
    return str(row["plan"] if row else "FREE")


async def _bot_id(db, conversation_id: str) -> UUID | None:
    row = await db.q().fetchrow(
        "SELECT bot_id FROM conversations WHERE id = $1::uuid", UUID(conversation_id))
    return row["bot_id"] if row and row["bot_id"] else None


async def _already_emitted(db, job_id: str) -> bool:
    row = await db.q().fetchrow(
        "SELECT 1 FROM chat_events WHERE job_id = $1::uuid AND type = 'codeSession' LIMIT 1",
        UUID(job_id))
    return row is not None


async def open_code_session(
    ctx: ToolContext,
    args: OpenCodeSessionArgs,
    *,
    client: CodeClient | None = None,
) -> dict:
    """Opens a Code session from a bot run and streams a codeSession event to the client."""
    if await _already_emitted(ctx.db, ctx.job_id):
        return {"error": "ALREADY_OPENED", "message": "this turn already opened a code session"}
    bot_id = await _bot_id(ctx.db, ctx.conversation_id)
    if bot_id is None:
        return {"error": "NOT_BOT_THREAD", "message": "code sessions open only from a bot chat"}
    plan = await _user_plan(ctx.db, ctx.user_id)
    if plan not in _PRO_PLANS:
        return {
            "error": "PLAN_REQUIRED",
            "message": "Code sessions need a PRO or ULTRA plan. Explain that in your reply; do not open a session.",
        }
    code = client or code_from_env()
    if code is None:
        return {"error": "NOT_CONFIGURED", "message": "code api is not configured"}
    title = (args.title or "Code").strip() or "Code"
    try:
        session = await code.create_bot_session(
            user_id=ctx.user_id,
            plan=plan,
            bot_id=str(bot_id),
            conversation_id=ctx.conversation_id,
            title=title,
            prompt=args.prompt or "",
            repo_full_name=args.repo_full_name,
            ref=args.ref,
            idempotency_key=f"bot-turn:{ctx.job_id}",
        )
    except CodeError as err:
        if err.code == "CODE_PLAN_REQUIRED":
            return {
                "error": "PLAN_REQUIRED",
                "message": "Code sessions need a PRO or ULTRA plan. Explain that in your reply.",
            }
        return {"error": err.code, "message": err.message}
    status = _event_status(str(session.get("status") or "idle"))
    created_at = str(session.get("createdAt") or session.get("updatedAt") or "") or utcnow().isoformat()
    event = {
        "type": "codeSession",
        "sessionId": str(session["id"]),
        "title": str(session.get("title") or title),
        "status": status,
        "createdAt": created_at,
    }
    repo = _repo_payload(args.repo_full_name or session.get("repoFullName"), args.ref)
    if repo:
        event["repo"] = repo
    emit(event)
    return {"sessionId": event["sessionId"], "status": status, "title": event["title"]}