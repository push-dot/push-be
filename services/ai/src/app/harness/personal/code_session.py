from __future__ import annotations

import os
import re
from collections.abc import Mapping
from typing import TYPE_CHECKING, Any
from uuid import NAMESPACE_URL, UUID, uuid5

from pydantic import BaseModel, Field

from app.clock import utcnow
from app.harness.approvals import insert_chat_approval
from app.harness.card_rows import LABELS
from app.harness.code_client import CodeClient, CodeError, code_from_env
from app.harness.personal.terms import terms_apply
from app.harness.status import waiting
from app.harness.tools import ToolContext, emit
from app.korean_style import PLAN_STYLE

if TYPE_CHECKING:
    from app.db import DB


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


# Short website/app build requests are written up as a plan first, then the user picks Code or closes.
# A long message is not one: a pasted resume mentions "웹앱 개발" without asking for a build.
_PLAN_MAX_CHARS = 120

OPEN_CODE_GATE = "open_code"
OPEN_CODE_TITLE = "이 기획서로 Code에서 만들까요?"
OPEN_CODE_OPTIONS = (
    {"id": "code", "label": "Code로 만들기"},
    {"id": "close", "label": "닫기"},
)

# Read-only tools the plan step may use. No write tool, so a profile edit cannot run in this turn.
PLAN_READ_TOOLS = frozenset({
    "get_my_profile", "search_career_context", "get_posting", "get_fit_score",
    "list_documents", "get_document", "read_sources", "read_page"})
PLAN_NOTE = (
    "사용자가 웹사이트·앱을 만들어 달라고 했어요. 코드는 아직 만들지 않고, 읽기 도구로 공고·프로필·이력서를 "
    "확인한 뒤 Code가 그대로 따를 기획서를 답으로 써요. 프로필·일정·글·서류 같은 어떤 변경도 하지 않아요. "
    "첫 줄은 `# `로 시작하는 짧은 제목(예: 회사·직무가 들어간 사이트 이름)이고, 이어서 `## 공고 요건`, "
    "`## 내 근거`(프로필·이력서에서 찾은 것만), `## 페이지 구성`, `## 기술 스택`, `## 확인이 필요한 점` 순서로 "
    "써요. 자료에 없는 내용은 지어내지 않고 확인이 필요한 점에 적어요. "
    "각 항목은 `라벨: 내용` 꼴의 명사형 조각으로 쓰고, 한 섹션 4개·전체 15개·한 항목 60자 "
    "안쪽으로 써요. " + PLAN_STYLE
)

_TAP_FAILED = {
    "PLAN_REQUIRED": "Code 세션은 PRO 또는 ULTRA 플랜에서 쓸 수 있어요.",
    "CODE_UNAVAILABLE": "지금은 Code를 쓸 수 없어요.",
    "CODE_MACHINES_OFF": "지금은 이 서버에서 Code를 실행할 수 없어요.",
    "ALREADY_OPENED": "이 대화에서 이미 Code 세션을 열었어요.",
    "": "Code 세션을 열지 못했어요. 잠시 뒤에 다시 눌러 주세요.",
}
_BULLET = re.compile(r"^\s*(?:[-*•]|\d+[.)])\s+(.+)$")


def code_build_card_request(text: str) -> bool:
    """A short website/app build request: write the plan, then ask whether Code builds it."""
    said = (text or "").strip()
    return len(said) <= _PLAN_MAX_CHARS and code_session_request(said)


def open_code_choice_id(conversation_id: str, job_id: str) -> str:
    return str(uuid5(NAMESPACE_URL, "push:open-code:" + conversation_id + ":" + job_id))


def plan_title(plan: str) -> str:
    """The plan's first `# ` heading; "" when it has none (then the reply is not a plan)."""
    for line in (plan or "").splitlines():
        found = re.match(r"^#\s+(.+?)\s*#*\s*$", line.strip())
        if found:
            return found.group(1).strip()[:200]
    return ""


_WEB_PLAN = re.compile(r"웹|사이트|website|web|page|homepage", re.I)
_CODE_QUESTION = re.compile(r"Code|코드|세션|만들까|열까")
_PREFACE_END = re.compile(r"(?:했어요|었어요)\.$")
_H1 = re.compile(r"^#\s+(.+?)\s*#*\s*$")


def plan_fallback_title(user_text: str) -> str:
    """The title for a plan whose model reply has no `# ` heading of its own."""
    return "웹사이트 기획서" if _WEB_PLAN.search(user_text or "") else "앱 기획서"


def _asks_code_question(line: str) -> bool:
    said = line.strip()
    if not said:
        return False
    if not (said.endswith("?") or said.endswith("까요?") or said.endswith("할까요")):
        return False
    return bool(_CODE_QUESTION.search(said))


def plan_reply(text: str, fallback_title: str) -> tuple[str, str]:
    """A build reply as (title, plan): an H1 gives the title and drops the preface; without one
    the fallback titles it. A trailing "open Code?" question is not part of the plan."""
    lines = (text or "").strip().splitlines()
    title = ""
    for index, line in enumerate(lines):
        found = _H1.match(line.strip())
        if found:
            title = found.group(1).strip()[:200]
            lines = lines[index + 1:]
            break
    if not title:
        title = fallback_title
        if len(lines) > 1 and _PREFACE_END.search(lines[0].strip()):
            lines = lines[1:]
    end = len(lines)
    while end and (not lines[end - 1].strip() or _asks_code_question(lines[end - 1])):
        end -= 1
    return title, titled_brief(title, "\n".join(lines[:end]))


def titled_brief(title: str, plan: str) -> str:
    """The plan as the Code session's first message: "# <title>", a blank line, then the body."""
    lines = (plan or "").strip().splitlines()
    heading = rf"^#\s+{re.escape(title)}\s*#*\s*$"
    body = [line for line in lines if not re.match(heading, line.strip())]
    return f"# {title}\n\n" + "\n".join(body).strip()


def blueprint_brief(project: dict[str, Any]) -> str:
    """A chosen project blueprint as the plan text a Code card carries."""
    title = str(project.get("title") or project.get("name") or "").strip() or "프로젝트 기획서"
    lines = [f"# {title}"]
    for key, value in project.items():
        if key in {"id", "title", "name"}:
            continue
        if value is None or value == "" or value == [] or value == {}:
            continue
        lines.append(f"## {key}")
        if isinstance(value, list):
            for item in value:
                if isinstance(item, dict):
                    lines.append("- " + ", ".join(f"{k}: {v}" for k, v in item.items()))
                else:
                    lines.append(f"- {item}")
        elif isinstance(value, dict):
            for item_key, item_value in value.items():
                lines.append(f"- {item_key}: {item_value}")
        else:
            lines.append(str(value))
    return "\n".join(lines)[:6000]


def _section(plan: str, word: str) -> list[str]:
    lines: list[str] = []
    inside = False
    for line in (plan or "").splitlines():
        if line.lstrip().startswith("#"):
            inside = word in line
            continue
        found = _BULLET.match(line) if inside else None
        if found:
            lines.append(found.group(1).strip())
    return lines[:3]


def tap_summary(title: str, plan: str) -> str:
    """The reply after Code opens: what was made, decided and left open, taken from the plan."""
    parts = [f"Code 세션을 열었어요.\n\n만든 것\n- \"{title}\" 세션에 기획서를 넘겼어요."]
    for label, word in (("대신 정한 것", "기술 스택"), ("확인이 필요한 점", "확인")):
        items = _section(plan, word)
        if items:
            parts.append(label + "\n" + "\n".join(f"- {item}" for item in items))
    return "\n\n".join(parts)


def tap_failure(error: str) -> str:
    return _TAP_FAILED.get(error, _TAP_FAILED[""])


async def ask_open_code(db: DB, state: Mapping[str, Any], plan: str) -> None:
    """Shows the Code-or-close card under the plan. It is asked in every access mode: no graph
    gate answers it, so the user's tap is the only way a Code session opens. No card while Code
    is off for the user."""
    if await _code_closed(db, state.get("user_id")):
        return
    choice = {
        "type": "choice",
        "id": open_code_choice_id(str(state.get("conversation_id")), str(state.get("job_id"))),
        "kind": "RESUME_GATE",
        "gate": OPEN_CODE_GATE,
        "title": OPEN_CODE_TITLE,
        "options": [dict(item) for item in OPEN_CODE_OPTIONS],
    }
    await insert_chat_approval(
        db, state.get("user_id"), state.get("conversation_id"), choice, None,
        {"gate": OPEN_CODE_GATE, "title": plan_title(plan), "brief": plan})
    waiting(choice["id"], "answer")
    emit(choice)


def _event_status(session_status: str) -> str:
    if session_status in _EVENT_STATUSES:
        return session_status
    if session_status in ("running", "waiting_input"):
        return "active"
    return "ready"


def _repo_payload(repo_full_name: str | None, ref: str | None) -> dict[str, Any] | None:
    if not repo_full_name or "/" not in repo_full_name:
        return None
    owner, name = repo_full_name.split("/", 1)
    if not owner or not name:
        return None
    return {"owner": owner, "name": name, "ref": ref or ""}


async def _user_plan(db: DB, user_id: str) -> str:
    row = await db.q().fetchrow("SELECT plan FROM users WHERE id = $1::uuid", UUID(user_id))
    return str(row["plan"] if row else "FREE")


async def _bot_id(db: DB, conversation_id: str) -> UUID | None:
    row = await db.q().fetchrow(
        "SELECT bot_id FROM conversations WHERE id = $1::uuid", UUID(conversation_id))
    return row["bot_id"] if row and row["bot_id"] else None


async def _already_emitted(db: DB, job_id: str) -> bool:
    row = await db.q().fetchrow(
        "SELECT 1 FROM chat_events WHERE job_id = $1::uuid AND type = 'codeSession' LIMIT 1",
        UUID(job_id))
    return row is not None


def code_off() -> bool:
    """Off on production until CODE_ENABLED=true, as in code-api plan.ts codeOff."""
    env = os.environ
    return env.get("APP_ENV", "production") != "development" and env.get("CODE_ENABLED") != "true"


async def _code_closed(db: DB, user_id: UUID | str | None) -> bool:
    return code_off() or not await terms_apply(db, user_id)


async def code_refusal(db: DB, user_id: str, conversation_id: str, job_id: str) -> dict[str, Any] | None:
    """Why no Code session can open for this turn, checked before the user is asked anything."""
    if await _code_closed(db, user_id):
        return {
            "error": "CODE_UNAVAILABLE",
            "message": "Code is not available yet on any plan. Say that in your reply; suggest no upgrade.",
        }
    if await _already_emitted(db, job_id):
        return {"error": "ALREADY_OPENED", "message": "this turn already opened a code session"}
    if await _bot_id(db, conversation_id) is None:
        return {"error": "NOT_BOT_THREAD", "message": "code sessions open only from a bot chat"}
    if await _user_plan(db, user_id) not in _PRO_PLANS:
        return {
            "error": "PLAN_REQUIRED",
            "message": "Code sessions need a PRO or ULTRA plan. Explain that in your reply; do not open a session.",
        }
    return None


async def code_card(args: OpenCodeSessionArgs, _db: object) -> list[dict[str, Any]]:
    """Everything that goes to Code, uncut: the user approves this text and no other."""
    sent = {"title": _title(args), "repo_full_name": args.repo_full_name, "ref": args.ref, "prompt": args.prompt}
    rows = [{"label": LABELS[field], "value": value, "verbatim": True} for field, value in sent.items() if value]
    if not args.prompt:
        rows.append({"label": LABELS["prompt"], "value": "보낼 내용 없이 빈 세션만 열어요"})
    return rows


def _title(args: OpenCodeSessionArgs) -> str:
    return (args.title or "Code").strip() or "Code"


async def open_code_session(
    ctx: ToolContext,
    args: OpenCodeSessionArgs,
    *,
    client: CodeClient | None = None,
) -> dict[str, Any]:
    """Opens a Code session from a bot run and streams a codeSession event to the client."""
    refused = await code_refusal(ctx.db, ctx.user_id, ctx.conversation_id, ctx.job_id)
    if refused is not None:
        return refused
    bot_id = await _bot_id(ctx.db, ctx.conversation_id)
    plan = await _user_plan(ctx.db, ctx.user_id)
    code = client or code_from_env()
    if code is None:
        return {"error": "NOT_CONFIGURED", "message": "code api is not configured"}
    title = _title(args)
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
    event: dict[str, Any] = {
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
