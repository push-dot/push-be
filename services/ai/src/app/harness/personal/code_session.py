from __future__ import annotations

import re
from uuid import UUID, uuid5, NAMESPACE_URL

from langchain_core.messages import AIMessage
from pydantic import BaseModel, Field

from app.clock import utcnow
from app.harness.code_client import CodeClient, CodeError, code_from_env
from app.harness.approvals import insert_chat_approval
from app.harness.status import waiting
from app.harness.tools import ToolContext, emit


class OpenCodeSessionArgs(BaseModel):
    title: str = Field(default="Code", max_length=200)
    prompt: str = ""
    repo_full_name: str | None = Field(default=None, alias="repoFullName")
    ref: str | None = None

    model_config = {"populate_by_name": True}


_PRO_PLANS = frozenset({"PRO", "ULTRA"})
_EVENT_STATUSES = frozenset({"creating", "ready", "active", "failed", "archived"})

# "포트폴리오" alone is a document request. A web/app/code signal plus a build verb routes it to Code.
_CODE_SESSION = re.compile(
    r"코드\s*세션|코드\s*에서|open_code_session|\bcode\s*session\b|\bcode\s*에서", re.I
)
_CODE_WORD = re.compile(r"코드|코딩|\bcode\b|\bcoding\b", re.I)
_WEB_APP = re.compile(
    r"웹\s*사이트|웹\s*페이지|웹\s*앱|홈페이지|사이트|앱|어플|애플리케이션"
    r"|\bweb\s*site\b|\bwebsite\b|\bweb\s*page\b|\bwebpage\b|\bhomepage\b|\bweb\s*app\b|\bapp\b",
    re.I,
)
_BUILD = re.compile(
    r"만들|구현|개발|제작|작성|생성|빌드|수정|고쳐|고치|바꿔"
    r"|\bbuild\b|\bmake\b|\bcreate\b|\bdevelop\b|\bimplement\b",
    re.I,
)


def code_session_request(text: str) -> bool:
    """Whether a turn asks for a website/app built in code or an explicit Code session.

    Keeps the ambiguous "포트폴리오" on the document path unless a web/app/code signal is present.
    """
    said = (text or "").strip()
    if not said:
        return False
    if _CODE_SESSION.search(said):
        return True
    return bool(_BUILD.search(said) and (_WEB_APP.search(said) or _CODE_WORD.search(said)))


# Said outright: a repo, a deploy, a Code session. Only the rest is worth asking about.
_EXPLICIT_CODE = re.compile(r"레포|저장소|\brepo\b|\bgithub\b|깃허브|배포|호스팅|\bdeploy|도메인", re.I)

BUILD_KIND_GATE = "build_kind"
BUILD_KIND_TITLE = "어떻게 만들까요?"
BUILD_KIND_OPTIONS = (
    {"id": "code", "label": "Code로 만들기"},
    {"id": "plan", "label": "기획서만 만들기"},
)
# What the user's tap says to the agent: the Korean "코드" keeps the Code route, "기획서" the document one.
BUILD_KIND_TEXT = {"code": "코드로 만들어 줘", "plan": "기획서만 만들어 줘"}
_BUILD_KIND_LINE = "웹사이트는 코드로도, 기획서로도 만들 수 있어요."


_ASK_MAX_CHARS = 120


def code_build_ambiguous(text: str) -> bool:
    """A website/app build that does not say whether to write code or only a plan.

    Only a short request: a pasted resume mentions "웹앱 개발" without asking for one.
    """
    said = (text or "").strip()
    if len(said) > _ASK_MAX_CHARS or not code_session_request(said):
        return False
    return not (_CODE_SESSION.search(said) or _CODE_WORD.search(said) or _EXPLICIT_CODE.search(said))


def build_kind_choice_id(conversation_id: str, job_id: str) -> str:
    return str(uuid5(NAMESPACE_URL, "push:build-kind:" + conversation_id + ":" + job_id))


async def ask_build_kind(db, state: dict) -> dict:
    """Asks Code or plan with a card, outside the resume graph so no access mode answers it."""
    choice = {
        "type": "choice",
        "id": build_kind_choice_id(str(state.get("conversation_id")), str(state.get("job_id"))),
        "kind": "RESUME_GATE",
        "gate": BUILD_KIND_GATE,
        "title": BUILD_KIND_TITLE,
        "options": [dict(item) for item in BUILD_KIND_OPTIONS],
    }
    await insert_chat_approval(
        db, state.get("user_id"), state.get("conversation_id"), choice, None,
        {"gate": BUILD_KIND_GATE})
    emit({"token": _BUILD_KIND_LINE})
    waiting(choice["id"], "answer")
    emit(choice)
    return {"messages": [AIMessage(content=_BUILD_KIND_LINE)], "code_request": False}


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