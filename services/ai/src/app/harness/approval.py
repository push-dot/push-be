from __future__ import annotations

import contextvars
import hashlib
import json
import logging
import re
from collections.abc import Mapping
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Literal
from urllib.parse import quote, unquote, urlsplit, urlunsplit
from uuid import NAMESPACE_URL, UUID, uuid5

from app.clock import utcnow
from app.harness.card_rows import MissingItem, card_read, card_rows, memory_hash
from app.ingest.web_text import find_urls

if TYPE_CHECKING:
    from app.db import DB
    from app.harness.tools import ToolSpec

# Set only while a tool display hook runs, so the hook can scope rows to this conversation.
approval_conversation_id: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "approval_conversation_id", default=None
)

APPROVE_ALWAYS = "approve_always"
# Core stores every answer but reject as APPROVED (conversations.ts resolveApproval), so both
# run the tool.
APPROVING = frozenset({"approve", APPROVE_ALWAYS})


@dataclass(frozen=True)
class CardSpec:
    """How a tool card asks: its answers and the line under them. A card waits until it is answered.

    site: the card asks to read a web page. Its title and summary say what the page is (SitePage),
    and 항상 허용 is offered only in a bot thread, because a conversation without a bot has no bot
    to remember for.
    posting: the title names the posting the card applies to.
    """

    options: tuple[dict[str, Any], ...] = (
        {"id": "approve", "label": "실행"},
        {"id": "reject", "label": "닫기"},
    )
    foot: str | None = None
    site: bool = False
    posting: bool = False


DEFAULT_CARD = CardSpec()

# The approve button says what happens. A tool without a line here says 실행; the registry test
# keeps that from reaching a card.
APPROVE_LABELS = {
    "create_google_event": "일정 추가",
    "create_calendar_event": "일정 추가",
    "update_calendar_event": "일정 수정",
    "delete_calendar_event": "일정 삭제",
    "watch_calendar": "알림 켜기",
    "propose_followup": "예약하기",
    "open_code_session": "Code에 보내기",
    "bookmark_posting": "공고 저장",
    "unbookmark_posting": "저장 취소",
    "update_application_stage": "단계 변경",
    "change_applicant_stage": "단계 변경",
    "prepare_interview": "준비 시작",
    "start_document": "작성 시작",
    "start_posting": "작성 시작",
    "remember": "기억하기",
    "forget_memory": "기억 삭제",
    "write_memory_topic": "메모 저장",
    "upsert_task": "할 일 저장",
    "accept_offer": "제안 수락",
    "decline_offer": "제안 거절",
    "send_offer_message": "답장 보내기",
    "send_offer": "제안 보내기",
    "create_post": "글 올리기",
    "create_company_post": "글 올리기",
    "create_comment": "댓글 남기기",
    "follow_user": "팔로우하기",
    "update_my_profile": "프로필 수정",
    "draft_posting": "초안 저장",
    "update_posting_draft": "초안 수정",
    "publish_posting": "공고 게시",
    "update_published_posting": "공고 수정",
    "close_posting": "공고 마감",
    "site_open": "사이트 열기",
    "site_click": "누르기",
    "site_type": "입력하기",
    "site_select": "선택하기",
    "site_upload": "파일 올리기",
    "site_fill_secret": "입력하기",
    "site_close": "사이트 닫기",
    "site_submit": "제출하기",
    "fill_form": "입력하기",
    "submit_form": "제출하기",
}

# The only list of card variants.
CARDS: dict[str, CardSpec] = {
    "apply_to_posting": CardSpec(
        options=({"id": "approve", "label": "지원하기"}, {"id": "reject", "label": "닫기"}),
        posting=True,
    ),
    "read_page": CardSpec(
        options=(
            {"id": "approve", "label": "한 번 허용"},
            {
                "id": APPROVE_ALWAYS,
                "label": "항상 허용",
                "desc": "이 Bot이 이 사이트를 읽을 때 다시 묻지 않아요",
            },
            {"id": "reject", "label": "거절"},
        ),
        site=True,
    ),
}


def card_of(tool_name: str) -> CardSpec:
    card = CARDS.get(tool_name)
    if card is not None:
        return card
    approve, reject = DEFAULT_CARD.options
    label = APPROVE_LABELS.get(tool_name, approve["label"])
    return CardSpec(options=({**approve, "label": label}, reject))


def approval_id_for(job_id: str, tool_call_id: str) -> str:
    return str(uuid5(NAMESPACE_URL, "push:tool-approval:" + job_id + ":" + tool_call_id))


def site_host(url: str) -> str:
    """The host a site grant is stored under and every hop of a page read is compared with."""
    return (urlsplit(url.strip()).hostname or "").rstrip(".").removeprefix("www.")


def normalize_url(url: str) -> str | None:
    """The form two URLs are compared in, None when it does not parse. Query strings are kept:
    one page of a site is not the site. Path and query are compared percent-encoded, so a Korean
    path typed as text equals the same link copied encoded."""
    try:
        parts = urlsplit(url.strip())
        port = parts.port
    except ValueError:
        return None
    scheme = parts.scheme.lower()
    host = (parts.hostname or "").rstrip(".")
    netloc = host if port in (None, {"http": 80, "https": 443}.get(scheme)) else f"{host}:{port}"
    path, query = (_encoded(part) for part in (parts.path.rstrip("/"), parts.query))
    return urlunsplit((scheme, netloc, path, query, ""))


def _encoded(part: str) -> str:
    escaped = quote(part, safe="/%:@!$&'()*+,;=-._~?")
    return re.sub(r"%[0-9a-fA-F]{2}", lambda m: m.group().upper(), escaped)


# A URL the user gave in this thread, in a message or as an attached link, or a saved link, hub
# profile links included (they are user_links rows, contract.md 1.4).
_SUPPLIED = (
    "SELECT m.text, ARRAY(SELECT l.url FROM jsonb_array_elements(m.attachments) a "
    "JOIN user_links l ON l.id = (a->>'id')::uuid AND l.user_id = m.user_id "
    "WHERE a->>'kind' = 'link') AS links "
    "FROM messages m WHERE m.conversation_id = $1 AND m.user_id = $2 AND m.role = 'USER' "
    'AND (strpos(lower(m.text), $3) > 0 OR m.attachments @> \'[{"kind": "link"}]\') '
    "UNION ALL SELECT '', ARRAY(SELECT l.url FROM user_links l WHERE l.user_id = $2 "
    "AND l.deleted_at IS NULL AND strpos(lower(l.url), $3) > 0)"
)


async def user_supplied(db: DB, conversation_id: UUID | str | None, user_id: UUID | str | None, url: str) -> bool:
    """True when the user gave this URL (_SUPPLIED). Then the user already chose the page and
    nothing asks. The whole URL must match, never only the host."""
    wanted = normalize_url(url)
    if wanted is None:
        return False
    rows = await db.q().fetch(
        _SUPPLIED, UUID(str(conversation_id)), UUID(str(user_id)), site_host(url)
    )
    return any(
        normalize_url(given) == wanted
        for row in rows
        for given in [*find_urls(row["text"]), *(row["links"] or [])]
    )


PageKind = Literal["posting", "company", "other"]


@dataclass(frozen=True)
class SitePage:
    """What Push knows of a page a card asks to open, and the company it belongs to."""

    kind: PageKind = "other"
    owner: str = ""


# What a page-read card says by the kind of page: a short title and the sentence as its summary.
# Board ChatBotStatusApprove draws posting. A page Push cannot name claims nothing about itself.
_ASKS: dict[PageKind, tuple[str, str]] = {
    "posting": ("채용 페이지 열기", "{host}를 열어도 될까요?"),
    "company": ("회사 소개 열기", "{host}를 열어도 될까요?"),
    "other": ("페이지 열기", "{host} 페이지를 열어도 될까요?"),
}

# The posting whose URL is this page, and the site of the company this bot works for. A posting is
# matched by host in SQL and by path when the stored URL is plain ASCII (case-folded, in the encoded
# and the decoded form), so a job board with thousands of postings answers about one row. A stored
# URL with raw Hangul or a percent escape in any part may equal the page in a form SQL cannot
# compare, so it always comes back; _covers makes the exact decision.
# shortcut: job_postings.source_url has no index, so this still scans the postings; index it when
# they grow past what a scan per page card can afford.
_KNOWN_PAGES = (
    "(SELECT 'posting' AS kind, p.company AS owner, p.source_url AS url FROM job_postings p "
    "CROSS JOIN LATERAL regexp_match(p.source_url, "
    "'^([A-Za-z][A-Za-z0-9+.-]*)://([^/?#]*)([^?#]*)(\\?[^#]*)?') AS m "
    "WHERE lower(m[1]) = $4 AND lower(m[2]) ~ $2 "
    "AND (lower(rtrim(m[3], '/') || COALESCE(m[4], '')) = ANY($3::text[]) "
    "OR p.source_url ~ '[^ -~]|%')) "
    "UNION ALL SELECT 'company', COALESCE(NULLIF(b.company_name, ''), co.name), co.website "
    "FROM conversations c JOIN bots b ON b.id = c.bot_id "
    "JOIN companies co ON co.id = COALESCE(b.company_id, "
    "(SELECT p.company_id FROM job_postings p WHERE p.id = b.posting_id)) "
    "WHERE c.id = $1 AND co.website IS NOT NULL"
)


def _posting_filter(url: str, wanted: str) -> tuple[str, list[str], str]:
    """The host pattern, the path-and-query forms (encoded and decoded, lowercase) and the scheme
    _KNOWN_PAGES compares a posting's URL with."""
    parts = urlsplit(wanted)
    path_query = parts.path + (f"?{parts.query}" if parts.query else "")
    forms = {path_query.lower(), unquote(path_query).lower()}
    return rf"^(www\.)?{re.escape(site_host(url))}(:[0-9]+)?$", sorted(forms), parts.scheme


async def site_page(db: DB, conversation_id: UUID | str | None, url: str) -> SitePage:
    """Push names a page it knows: a posting it has, by the whole URL, or any page of the site of
    the company this bot works for. Anything else is other."""
    wanted = normalize_url(url)
    if wanted is None:
        return SitePage()
    rows = await db.q().fetch(
        _KNOWN_PAGES, UUID(str(conversation_id)), *_posting_filter(url, wanted)
    )
    found = {row["kind"]: row["owner"] for row in rows if _covers(row, wanted)}
    named: tuple[PageKind, ...] = ("posting", "company")
    return next((SitePage(kind, found[kind]) for kind in named if kind in found), SitePage())


def _covers(row: Mapping[str, str], wanted: str | None) -> bool:
    known = normalize_url(row["url"])
    if wanted is None or known is None:
        return False
    return wanted == known or (row["kind"] == "company" and wanted.startswith(known + "/"))


async def site_granted(db: DB, conversation_id: UUID | str | None, url: str) -> bool:
    """False in a conversation without a bot: there every page the user did not give asks."""
    return bool(
        await db.q().fetchval(
            "SELECT EXISTS (SELECT 1 FROM bot_site_grants g "
            "JOIN conversations c ON c.bot_id = g.bot_id WHERE c.id = $1 AND g.host = $2)",
            UUID(str(conversation_id)),
            site_host(url),
        )
    )


async def remember_site(db: DB, conversation_id: UUID | str | None, url: str) -> None:
    """Written for an answered 항상 허용 just before the tool runs, with what the page is known
    to be now. A job that dies first remembers nothing."""
    # No DNS name is longer, and the column would refuse it and fail the turn.
    if len(site_host(url)) > 253:
        return
    page = await site_page(db, conversation_id, url)
    await db.q().execute(
        "INSERT INTO bot_site_grants (bot_id, host, kind) SELECT c.bot_id, $2, $3 "
        "FROM conversations c WHERE c.id = $1 AND c.bot_id IS NOT NULL ON CONFLICT DO NOTHING",
        UUID(str(conversation_id)),
        site_host(url),
        page.kind,
    )


def tool_action_event(
    approval_id: str,
    summary: str,
    tool_name: str,
    args: dict[str, Any],
    display: list[dict[str, Any]] | None = None,
    *,
    title: str | None = None,
    options: tuple[dict[str, Any], ...] | None = None,
    screenshot: bytes | None = None,
) -> dict[str, Any]:
    card = card_of(tool_name)
    event = {
        "type": "approval",
        "id": approval_id,
        "kind": "TOOL_ACTION",
        "title": title or summary,
        "summary": summary,
        "toolName": tool_name,
        "args": args,
        "options": [dict(option) for option in options or card.options],
    }
    if card.foot:
        event["foot"] = card.foot
    # display is the row list of harness/card_rows.py. No colour.
    if display:
        event["rows"] = display
    # H-23: the masked page the user is about to submit. Bytes only, never the field values.
    if screenshot:
        import base64

        event["screenshot"] = "data:image/jpeg;base64," + base64.b64encode(screenshot).decode()
    return event


async def _apply_title(db: DB, payload: dict[str, Any], fallback: str) -> str:
    """ "{company} · {title}에 지원해요", the generic summary when the posting is not found."""
    try:
        posting_id = UUID(str(payload.get("posting_id")))
    except ValueError:
        return fallback
    row = await db.q().fetchrow("SELECT company, title FROM job_postings WHERE id = $1", posting_id)
    if row is None:
        return fallback
    return f"{row['company']} · {row['title']}에 지원해요"


_HIDDEN = re.compile(
    r"[\x00-\x20\x7f-\x9f\xad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\u3164\ufeff]"
)


def _shown(url: str) -> str:
    """The address as the card prints it: a newline, a bidi mark or any other invisible character
    stays visible as %XX, so the line cannot be split or read in another order."""
    return _HIDDEN.sub(lambda hidden: quote(hidden.group()), url)


_STORED = "SELECT id FROM approvals WHERE id = $1"
# The card was stored by a run that stopped before its event was kept: the chat shows none.
_UNSENT = (
    "SELECT 1 FROM approvals a WHERE a.id = $1 AND a.status = 'PENDING' AND NOT EXISTS "
    "(SELECT 1 FROM chat_events e WHERE e.job_id = a.job_id AND e.payload->>'id' = a.id::text)"
)


async def card_unsent(db: DB, approval_id: str) -> bool:
    return await db.q().fetchval(_UNSENT, UUID(approval_id)) == 1


async def _card_wording(
    db: Any, tool_name: str, payload: dict[str, Any], summary: str, conversation_id: Any,
    allow_always: bool,
) -> tuple[str, str, tuple[dict[str, Any], ...]]:
    """The title, summary and answers of the card, by the kind of card the tool asks with."""
    card = card_of(tool_name)
    title, options = summary, card.options
    if card.posting:
        title = await _apply_title(db, payload, summary)
    if card.site:
        host = site_host(payload["url"])
        page = await site_page(db, conversation_id, payload["url"])
        title, summary = (
            form.format(owner=page.owner or host, host=host) for form in _ASKS[page.kind]
        )
        # The host alone hides what rides in the path and query, so the card shows the
        # whole address.
        summary = f"{summary}\n{_shown(payload['url'])}"
        in_bot = await db.q().fetchval(
            "SELECT bot_id IS NOT NULL FROM conversations WHERE id = $1", UUID(str(conversation_id))
        )
        if not in_bot:
            options = tuple(option for option in options if option["id"] != APPROVE_ALWAYS)
    if not allow_always:
        options = tuple(option for option in options if option["id"] != APPROVE_ALWAYS)
    return title, summary, options


async def create_tool_approval(
    db: DB,
    *,
    user_id: UUID | str | None,
    conversation_id: UUID | str | None,
    job_id: UUID | str | None,
    tool: ToolSpec,
    args: Any,
    tool_call_id: str,
    allow_always: bool = True,
) -> tuple[dict[str, Any], bool]:
    approval_id = approval_id_for(str(job_id), str(tool_call_id))
    if isinstance(args, dict):
        payload = args
    else:
        card_args = getattr(tool, "card_args", None)
        payload = card_args(args) if card_args is not None else args.model_dump(mode="json")
    if isinstance(args, dict):
        summary = tool.summarize(tool.args_model.model_validate(args))
    else:
        summary = tool.summarize(args)
    token = approval_conversation_id.set(str(conversation_id) if conversation_id else None)
    read: dict[str, str] = {}
    read_token = card_read.set(read)
    try:
        hook = getattr(tool, "display", None)
        rows = None
        try:
            # A page read says its whole address in the summary (site_page below).
            if tool.name not in CARDS or not CARDS[tool.name].site:
                rows = await card_rows(
                    tool.name, payload, db, user_id, own=(lambda: hook(args, db)) if hook else None)
        except MissingItem:
            # A card already asked keeps its answer: the item may be gone because the tool ran.
            if await db.q().fetchrow(_STORED, UUID(approval_id)) is None:
                raise
        shot_hook = getattr(tool, "card_screenshot", None)
        try:
            screenshot = await shot_hook(args, db) if shot_hook is not None else None
        except Exception:
            logging.getLogger(__name__).warning(
                "card screenshot failed: %s", tool.name, exc_info=True
            )
            screenshot = None
    finally:
        card_read.reset(read_token)
        approval_conversation_id.reset(token)
    title, summary, options = await _card_wording(
        db, tool.name, payload, summary, conversation_id, allow_always)
    event = tool_action_event(
        approval_id,
        summary,
        tool.name,
        payload,
        rows or None,
        title=title,
        options=options,
        screenshot=screenshot,
    )
    existing = await db.q().fetchrow(_STORED, UUID(approval_id))
    if existing is not None:
        return event, False
    stored = json.dumps(event["options"], ensure_ascii=False)
    # Stored only: the event for the app keeps the arguments as they are.
    kept = payload
    if tool.name == "forget_memory" and "memory_id" in read:
        kept = {**payload, "memory_hash": memory_hash(approval_id, read["memory_id"])}
    await db.q().execute(
        "INSERT INTO approvals (id, user_id, kind, target_id, payload_hash, status, "
        "conversation_id, title, options, tool_name, tool_args, tool_call_id, job_id, "
        "created_at) "
        "VALUES ($1,$2,'TOOL_ACTION',$3,$4,'PENDING',$5,$6,$7::jsonb,$8,$9::jsonb,$10,$11,$12) "
        "ON CONFLICT (id) DO NOTHING",
        UUID(approval_id),
        user_id,
        UUID(approval_id),
        hashlib.sha256(stored.encode()).hexdigest(),
        conversation_id,
        event["title"],
        stored,
        tool.name,
        # The dict itself: both drivers encode it as a jsonb object. A json.dumps string would be
        # stored as a jsonb string under asyncpg's codec, and core's `tool_args @>` check
        # never matches it.
        kept,
        tool_call_id,
        job_id,
        utcnow(),
    )
    return event, True
