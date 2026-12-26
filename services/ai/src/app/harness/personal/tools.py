from __future__ import annotations

from collections.abc import Awaitable, Callable, Iterable
from datetime import UTC, datetime
from typing import Any
from urllib.parse import urlencode

from pydantic import BaseModel

from app.config import site_writes_off
from app.harness.approval import approval_id_for, site_host
from app.harness.core_client import CoreError, idempotency_key
from app.harness.personal.card_rows import _apply_rows, _profile_rows, _stage_rows
from app.harness.personal.career_tools import (
    _find_matching_postings,
    _get_fit_score,
    _list_applications,
    _list_bookmarks,
    _prepare_interview,
    _search_career,
    _search_postings,
    _update_stage,
)
from app.harness.personal.code_session import OpenCodeSessionArgs, code_card, open_code_session
from app.harness.personal.document_tools import _edit_document, _get_document, _list_documents
from app.harness.personal.google_tools import (
    _event_revision,
    _find_free_slots,
    _get_agenda,
    _gmail_read,
    _gmail_search,
    _propose_followup,
    _search_calendar_events,
    _watch_calendar,
    calendar_window,
)
from app.harness.personal.linked_file_tools import (
    _drive_import_file,
    _drive_list_files,
    _github_list_files,
    _github_read_file,
    _notion_import_page,
    _notion_list_pages,
)
from app.harness.personal.memory_tools import (
    _forget_memory,
    _list_recent_outcomes,
    _list_tasks,
    _offer_check,
    _read_memory_topic,
    _recall_memories,
    _remember,
    _suggest,
    _upsert_task,
    _write_memory_topic,
)
from app.harness.personal.prompt import apply_on_web_only, tasks_off
from app.harness.personal.reading_tools import (
    _read_guide,
    _read_page,
    _read_sources,
    _recall_result,
)
from app.harness.personal.resume.material import posting_link
from app.harness.personal.site_tools import SITE_TOOLS
from app.harness.personal.start_document import _start_document
from app.harness.personal.tool_args import (
    ApplyArgs,
    CalendarCreate,
    CalendarRange,
    CalendarSearchArgs,
    CalendarUpdate,
    CareerQuery,
    CommentBody,
    DocumentId,
    DriveImportArgs,
    EditDocumentArgs,
    EmptyArgs,
    EventId,
    FitArgs,
    FollowUser,
    ForgetMemoryArgs,
    FreeSlotsArgs,
    GitHubFilesArgs,
    GitHubReadArgs,
    GmailReadArgs,
    GmailSearchArgs,
    GoogleEventCreate,
    ListTasksArgs,
    MatchArgs,
    NotionImportArgs,
    OfferCheckArgs,
    OfferId,
    OfferMessage,
    PageArgs,
    PostBody,
    PostingId,
    PrepareArgs,
    ProfilePatch,
    ProfileSearch,
    ProposeFollowup,
    ReadGuideArgs,
    ReadMemoryTopicArgs,
    RecallMemoriesArgs,
    RecallResultArgs,
    RecentOutcomesArgs,
    RememberArgs,
    SearchPostings,
    SendOffer,
    SourcesArgs,
    StageArgs,
    StartDocumentArgs,
    SuggestArgs,
    UpsertTaskArgs,
    WriteMemoryTopicArgs,
)
from app.harness.personal.tool_core import _flag_on
from app.harness.personal.vault import VAULT_TOOLS
from app.harness.policy import ALWAYS_ASK_TOOLS, Tier
from app.harness.tools import ToolContext, ToolSpec


def _core(name: str, tier: Tier, model: type[BaseModel], summary: Any, method: str, path_of: Callable[[Any], str], *, write: bool = False, drop: Iterable[str] = (), display: Callable[[Any, Any], Awaitable[list[Any]]] | None = None,
          revision: bool = False, card_args: Callable[[Any], dict[str, Any]] | None = None) -> ToolSpec:
    async def send(ctx: ToolContext, args: Any) -> Any:
        body = args.model_dump(mode="json", exclude_none=True, by_alias=True, exclude=set(drop))
        if revision:
            body["expectedRevision"] = await _event_revision(ctx, args.event_id)
        return await ctx.core.call(
            method,
            path_of(args),
            user_id=ctx.user_id,
            company_id=ctx.company_id,
            # core's write routes need a JSON body even when it is empty (readObject).
            json=body if write else (body or None),
            idempotency_key=idempotency_key(ctx.job_id, ctx.tool_call_id) if write else None,
            approval_id=approval_id_for(ctx.job_id, ctx.tool_call_id) if name in ALWAYS_ASK_TOOLS else None,
        )

    async def run(ctx: ToolContext, args: Any) -> Any:
        try:
            return await send(ctx, args)
        except CoreError as err:
            if revision and method == "DELETE" and err.code == "NOT_FOUND":
                return {}
            if name == "create_google_event" and err.code == "FEATURE_DISABLED":
                return {"error": err.code}
            raise

    return ToolSpec(
        name, tier, model, run,
        summary if callable(summary) else lambda _args: summary,
        display=display, card_args=card_args,
    )


def _page_summary(args: PageArgs | None) -> str:
    return f"{site_host(args.url)} 페이지를 읽어요" if args else "웹 페이지를 읽어요"


def _apply_summary(args: ApplyArgs | None) -> str:
    """The model reads this description; the card keeps the short summary."""
    if args is None:
        return (
            "이 공고에 지원해요\n"
            "지원할 때 그 공고용 서류가 있으면 그것을, 없으면 최신 기본 서류를 "
            "document_ids로 넣고,\n"
            "사용자가 올린 파일은 source_ids로 넣어요. 넣을 게 없으면 비워 둬요."
        )
    return "이 공고에 지원해요"


def _spec(
    name: str,
    tier: Tier,
    model: type[BaseModel],
    run: Callable[..., Awaitable[Any]],
    summary: str,
    approval_kind: str = "TOOL_ACTION",
) -> ToolSpec:
    return ToolSpec(name, tier, model, run, lambda _args: summary, approval_kind)


PERSONAL_TOOLS = [
    _spec("search_postings", Tier.READ, SearchPostings, _search_postings, "공고를 찾아요"),
    _spec("find_matching_postings", Tier.READ, MatchArgs, _find_matching_postings, "공고를 찾아요"),
    _core("get_posting", Tier.READ, PostingId, "공고 내용을 봐요", "GET",
          lambda args: f"/api/v1/postings/{args.posting_id}", drop=("posting_id",)),
    _spec("list_bookmarks", Tier.READ, EmptyArgs, _list_bookmarks, "저장한 공고를 봐요"),
    _spec("list_applications", Tier.READ, EmptyArgs, _list_applications, "지원 현황을 봐요"),
    _spec("list_documents", Tier.READ, EmptyArgs, _list_documents, "서류를 봐요"),
    _spec("get_document", Tier.READ, DocumentId, _get_document, "서류 내용을 봐요"),
    _core("list_offers", Tier.READ, EmptyArgs, "받은 제안을 봐요", "GET",
          lambda _args: "/api/v1/me/offers?box=received"),
    _core("get_offer", Tier.READ, OfferId, "제안 내용을 봐요", "GET",
          lambda args: f"/api/v1/me/offers/{args.offer_id}", drop=("offer_id",)),
    _core("list_calendar_events", Tier.READ, CalendarRange, "일정을 봐요", "GET",
          lambda args: "/api/v1/calendar/events?" + urlencode(dict(zip(
              ("from", "to"),
              calendar_window(args.start, args.end, datetime.now(UTC)),
              strict=True))),
          drop=("start", "end")),
    _core("get_my_profile", Tier.READ, EmptyArgs, "내 프로필을 봐요", "GET",
          lambda _args: "/api/v1/me/profile"),
    _core("search_profiles", Tier.READ, ProfileSearch, "허브 프로필을 찾아요", "GET",
          lambda args: "/api/v1/profiles" + ("?" + urlencode({"q": args.q}) if args.q else ""),
          drop=("q",)),
    _core("list_posts", Tier.READ, EmptyArgs, "글을 봐요", "GET",
          lambda _args: "/api/v1/posts"),
    _spec("get_fit_score", Tier.READ, FitArgs, _get_fit_score, "공고와 얼마나 맞는지 봐요"),
    _spec("search_career_context", Tier.READ, CareerQuery, _search_career, "내 경력 자료를 찾아요"),
    ToolSpec("open_code_session", Tier.SAFE_WRITE, OpenCodeSessionArgs, open_code_session,
             lambda _args: "이 내용을 Code에 보내요", display=code_card),
    ToolSpec("read_page", Tier.EXTERNAL_READ, PageArgs, _read_page, _page_summary),
    _spec("read_sources", Tier.READ, SourcesArgs, _read_sources, "여러 자료를 함께 읽어요"),
    _spec("read_guide", Tier.READ, ReadGuideArgs, _read_guide, "절차 안내서를 읽어요"),
    _spec("gmail_search", Tier.READ, GmailSearchArgs, _gmail_search, "Gmail에서 메일을 찾아요"),
    _spec("gmail_read", Tier.READ, GmailReadArgs, _gmail_read, "Gmail 메일을 읽어요"),
    _spec("search_calendar_events", Tier.READ, CalendarSearchArgs,
          _search_calendar_events, "Google 캘린더 일정을 찾아요"),
    _spec("find_free_slots", Tier.READ, FreeSlotsArgs, _find_free_slots,
          "캘린더에서 빈 시간을 찾아요"),
    _spec("drive_list_files", Tier.READ, EmptyArgs, _drive_list_files,
          "고른 Drive 파일 목록을 봐요"),
    # Reads: core reaches only what the user picked, and keeps its copy of that file or page current.
    _spec("drive_import_file", Tier.READ, DriveImportArgs, _drive_import_file,
          "사용자가 고른 Drive 파일의 내용을 읽어요"),
    _spec("notion_list_pages", Tier.READ, EmptyArgs, _notion_list_pages,
          "고른 Notion 페이지 목록을 봐요"),
    _spec("notion_import_page", Tier.READ, NotionImportArgs, _notion_import_page,
          "사용자가 고른 Notion 페이지의 내용을 읽어요"),
    _spec("github_list_files", Tier.READ, GitHubFilesArgs, _github_list_files,
          "GitHub 저장소 파일을 찾아요"),
    _spec("github_read_file", Tier.READ, GitHubReadArgs, _github_read_file,
          "GitHub 파일을 읽어요"),
    _spec(
        "recall_result",
        Tier.READ,
        RecallResultArgs,
        _recall_result,
        "줄어든 도구 결과를 다시 읽어요",
    ),
    _core("bookmark_posting", Tier.SAFE_WRITE, PostingId, "공고를 저장해요", "POST",
          lambda args: f"/api/v1/postings/{args.posting_id}/bookmark",
          write=True, drop=("posting_id",)),
    _core("unbookmark_posting", Tier.SAFE_WRITE, PostingId, "저장한 공고에서 빼요", "DELETE",
          lambda args: f"/api/v1/postings/{args.posting_id}/bookmark",
          write=True, drop=("posting_id",)),
    _core("create_calendar_event", Tier.SAFE_WRITE, CalendarCreate, "일정을 추가해요", "POST",
          lambda _args: "/api/v1/calendar/events", write=True),
    _core("create_google_event", Tier.RISKY_WRITE, GoogleEventCreate,
          "Google 캘린더에 일정을 추가해요", "POST",
          lambda _args: "/api/v1/integrations/google/events", write=True,
          # Core compares the approved card with the request body, key by key.
          card_args=lambda args: args.model_dump(mode="json", by_alias=True)),
    _core("update_calendar_event", Tier.SAFE_WRITE, CalendarUpdate, "일정을 수정해요", "PATCH",
          lambda args: f"/api/v1/calendar/events/{args.event_id}",
          write=True, drop=("event_id",), revision=True),
    _spec("edit_document", Tier.SAFE_WRITE, EditDocumentArgs, _edit_document,
          "서류에서 이 부분을 고쳐요", "DOCUMENT_EDIT"),
    _spec("start_document", Tier.SAFE_WRITE, StartDocumentArgs, _start_document,
          "새 서류 작성을 시작해요"),
    _spec("prepare_interview", Tier.SAFE_WRITE, PrepareArgs, _prepare_interview, "면접 준비를 시작해요"),
    _spec("remember", Tier.SAFE_WRITE, RememberArgs, _remember, "이 내용을 기억해요"),
    _spec("recall_memories", Tier.READ, RecallMemoriesArgs, _recall_memories,
          "기억을 찾아요"),
    _spec("forget_memory", Tier.RISKY_WRITE, ForgetMemoryArgs, _forget_memory,
          "이 기억을 지워요"),
    _spec("read_memory_topic", Tier.READ, ReadMemoryTopicArgs, _read_memory_topic,
          "주제 메모를 읽어요"),
    _spec("write_memory_topic", Tier.SAFE_WRITE, WriteMemoryTopicArgs, _write_memory_topic,
          "주제 메모를 저장해요"),
    _spec("list_recent_outcomes", Tier.READ, RecentOutcomesArgs, _list_recent_outcomes,
          "최근 지원 결과를 봐요"),
    _spec("get_agenda", Tier.READ, EmptyArgs, _get_agenda, "오늘 할 일을 모아 봐요"),
    _spec("list_tasks", Tier.READ, ListTasksArgs, _list_tasks, "할 일을 봐요"),
    _spec("upsert_task", Tier.SAFE_WRITE, UpsertTaskArgs, _upsert_task, "할 일을 저장해요"),
    _spec("suggest", Tier.READ, SuggestArgs, _suggest, "챙겨볼 제안을 남겨요"),
    _spec("offer_check", Tier.READ, OfferCheckArgs, _offer_check, "확인할지 선택 카드를 띄워요"),
    _core("apply_to_posting", Tier.RISKY_WRITE, ApplyArgs, _apply_summary, "POST",
          lambda args: f"/api/v1/postings/{args.posting_id}/apply",
          write=True, drop=("posting_id",), display=_apply_rows,
          card_args=lambda args: args.model_dump(mode="json", by_alias=True)),
    ToolSpec("update_application_stage", Tier.SAFE_WRITE, StageArgs, _update_stage,
             lambda _args: "지원 단계를 바꿔요", display=_stage_rows),
    _core("accept_offer", Tier.RISKY_WRITE, OfferId, "제안을 수락해요", "POST",
          lambda args: f"/api/v1/me/offers/{args.offer_id}/accept",
          write=True, drop=("offer_id",)),
    _core("decline_offer", Tier.RISKY_WRITE, OfferId, "제안을 거절해요", "POST",
          lambda args: f"/api/v1/me/offers/{args.offer_id}/decline",
          write=True, drop=("offer_id",)),
    _core("send_offer_message", Tier.RISKY_WRITE, OfferMessage, "제안에 답장을 보내요", "POST",
          lambda args: f"/api/v1/me/offers/{args.offer_id}/messages",
          write=True, drop=("offer_id",)),
    _core("send_offer", Tier.RISKY_WRITE, SendOffer, "커피챗 제안을 보내요", "POST",
          lambda args: f"/api/v1/profiles/{args.profile_id}/offer",
          write=True, drop=("profile_id",)),
    _core("create_post", Tier.RISKY_WRITE, PostBody, "글을 올려요", "POST",
          lambda _args: "/api/v1/posts", write=True),
    _core("create_comment", Tier.RISKY_WRITE, CommentBody, "댓글을 남겨요", "POST",
          lambda args: f"/api/v1/posts/{args.post_id}/comments",
          write=True, drop=("post_id",)),
    _core("follow_user", Tier.RISKY_WRITE, FollowUser, "이 사람을 팔로우해요", "POST",
          lambda args: f"/api/v1/users/{args.user_id}/follow",
          write=True, drop=("user_id",)),
    _core("update_my_profile", Tier.RISKY_WRITE, ProfilePatch, "내 프로필을 수정해요", "PATCH",
          lambda _args: "/api/v1/me/profile", write=True, display=_profile_rows),
    _core("delete_calendar_event", Tier.RISKY_WRITE, EventId, "일정을 삭제해요", "DELETE",
          lambda args: f"/api/v1/calendar/events/{args.event_id}",
          write=True, drop=("event_id",), revision=True),
    _spec("watch_calendar", Tier.RISKY_WRITE, EmptyArgs, _watch_calendar,
          "캘린더 변경 알림을 켜요"),
    _spec("propose_followup", Tier.RISKY_WRITE, ProposeFollowup, _propose_followup,
          "나중에 다시 확인하도록 예약해요"),
    *VAULT_TOOLS,
    *SITE_TOOLS,
]


# Tools that only exist when their service flag is on. The full interface stays in PERSONAL_TOOLS
# for tests and callers; the registry a run actually uses filters it.
FLAG_TOOL_ENV = {
    "gmail_search": "GOOGLE_GMAIL_BETA_ENABLED",
    "gmail_read": "GOOGLE_GMAIL_BETA_ENABLED",
    "search_calendar_events": "GOOGLE_CALENDAR_ENABLED",
    "find_free_slots": "GOOGLE_CALENDAR_ENABLED",
    "create_google_event": "GOOGLE_CALENDAR_ENABLED",
    "watch_calendar": "GOOGLE_CALENDAR_WATCH_ENABLED",
    "drive_list_files": "GOOGLE_DRIVE_ENABLED",
    "drive_import_file": "GOOGLE_DRIVE_ENABLED",
    "notion_list_pages": "NOTION_ENABLED",
    "notion_import_page": "NOTION_ENABLED",
    "github_list_files": "GITHUB_READ_ENABLED",
    "github_read_file": "GITHUB_READ_ENABLED",
}


# Reading a site stays on where site writes are off. A click can submit a form, so it counts as a write.
# A secret is only ever asked for to log in somewhere, so the secure input goes with it.
_SITE_WRITE_TOOLS = (frozenset(tool.name for tool in [*SITE_TOOLS, *VAULT_TOOLS])
                     - {"site_open", "site_close", "view_page"})


_TASK_TOOLS = frozenset({"list_tasks", "upsert_task", "suggest", "offer_check"})


async def _apply_link(_ctx: ToolContext, args: PostingId) -> dict[str, Any]:
    link = posting_link(args.posting_id)
    return {"link": link, "message": f"웹에서 지원해 주세요. {link}"}


# Takes the place of apply_to_posting while APPLY_ON_WEB_ONLY is on.
APPLY_LINK = _spec("apply_link", Tier.READ, PostingId, _apply_link, "지원할 공고 링크를 찾아요")


def enabled_personal_tools() -> list[ToolSpec]:
    return [
        APPLY_LINK if tool.name == "apply_to_posting" and apply_on_web_only() else tool
        for tool in PERSONAL_TOOLS
        if not (tool.name in _TASK_TOOLS and tasks_off())
        and not (tool.name in _SITE_WRITE_TOOLS and site_writes_off())
        and ((flag := FLAG_TOOL_ENV.get(tool.name)) is None or _flag_on(flag))
    ]
