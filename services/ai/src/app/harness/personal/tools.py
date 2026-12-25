from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
from collections.abc import Awaitable, Callable
from dataclasses import replace
from datetime import UTC, datetime, time, timedelta
from pathlib import Path
from typing import Any, Literal, cast
from urllib.parse import urlencode
from uuid import NAMESPACE_URL, UUID, uuid5
from zoneinfo import ZoneInfo

from langgraph.types import interrupt
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from pydantic.alias_generators import to_camel

from app.config import site_writes_off
from app.domain.access_mode import AccessMode
from app.domain.errors import DomainError, unreadable_source
from app.domain.pagination import PageRequest
from app.domain.validators import validate_https_url
from app.framework.fit_judge import judge_fit
from app.framework.permit import AiPermit
from app.framework.untrusted import as_data, page_text
from app.harness.approval import (
    approval_conversation_id,
    approval_id_for,
    site_granted,
    site_host,
    user_supplied,
)
from app.harness.approvals import insert_chat_approval
from app.harness.binding import bound_services, current_ai_gate
from app.harness.card_rows import due_text, kst_times
from app.harness.core_client import CoreError, idempotency_key
from app.harness.document_edits import apply_edit
from app.harness.evidence_loop.ledger import add_evidence, empty_notes
from app.harness.evidence_loop.stage import Task, run_stage
from app.harness.evidence_loop.subagent import Corpus, light_model, single_call
from app.harness.evidence_loop.verify import unsupported_numbers
from app.harness.personal.code_session import OpenCodeSessionArgs, code_card, open_code_session
from app.harness.personal.connections import unconnected
from app.harness.personal.memories import LIMITS
from app.harness.personal.prompt import apply_on_web_only, tasks_off
from app.harness.personal.resume.material import posting_link
from app.harness.personal.site_tools import SITE_TOOLS
from app.harness.personal.terms import terms_apply
from app.harness.personal.vault import VAULT_TOOLS
from app.harness.policy import ALWAYS_ASK_TOOLS, Decision, Exposure, Origin, Tier, decide
from app.harness.reply_lang import turn_lang
from app.harness.source_text import read_source_text
from app.harness.status import waiting
from app.harness.tools import OptionalId, ToolContext, ToolSpec, emit
from app.harness.turn import _dictated, drop_flow_notes, enter_flow, turn_model
from app.infrastructure.posting_fit_cache import load_fit, read_plan
from app.infrastructure.store_chat_jobs import user_message_id
from app.ingest.web_page import LeftSite, fetch_page
from app.jsonutil import to_jsonable


class EmptyArgs(BaseModel):
    pass


_DOCUMENT_TARGETS = ("resume", "portfolio", "cover_letter")


class StartDocumentArgs(BaseModel):
    targets: list[Literal["resume", "portfolio", "cover_letter"]] = Field(
        default_factory=list,
        description="사용자가 말한 서류. 이력서는 resume, 포트폴리오는 portfolio, "
                    "자기소개서(cover letter)는 cover_letter. "
                    "참고 자료로만 말한 서류는 넣지 않아요. 말하지 않았으면 비워요.")
    experience_in_message: bool = Field(
        default=False,
        description="사용자가 이번 메시지에 자기 경력이나 경험을 직접 적었으면 true")

    # A model mistake drops the value instead of failing the call.
    @field_validator("targets", mode="before")
    @classmethod
    def _known(cls, value: Any) -> list[str]:
        items = value if isinstance(value, list) else [value]
        return [item for item in items if item in _DOCUMENT_TARGETS]

    @field_validator("experience_in_message", mode="before")
    @classmethod
    def _flag(cls, value: Any) -> bool:
        return value is True or str(value).strip().lower() == "true"


class PostingId(BaseModel):
    posting_id: UUID


class ApplyArgs(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    posting_id: UUID
    # core reads camelCase body keys, and its approval binding compares those same keys with the
    # card's tool_args; the model still sees the field names in the tool schema.
    document_ids: list[UUID] = Field(default_factory=list, max_length=5, alias="documentIds")
    source_ids: list[UUID] = Field(default_factory=list, max_length=5, alias="sourceIds")


class SearchPostings(BaseModel):
    q: str = ""


class OfferId(BaseModel):
    offer_id: UUID


class OfferMessage(BaseModel):
    offer_id: UUID
    body: str


class _Camel(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)


CalendarType = Literal["INTERVIEW", "DEADLINE", "FOLLOW_UP", "CUSTOM", "COFFEE_CHAT"]


class CalendarCreate(_Camel):
    type: CalendarType
    title: str
    starts_at: str
    ends_at: str


class GoogleEventCreate(_Camel):
    title: str
    starts_at: str
    ends_at: str


class CalendarUpdate(_Camel):
    event_id: UUID
    type: CalendarType | None = None
    title: str | None = None
    starts_at: str | None = None
    ends_at: str | None = None


class ProposeFollowup(BaseModel):
    at: str = Field(description="확인할 시각, RFC3339, 지금부터 5분 뒤 ~ 30일 안")
    note: str = Field(
        min_length=1, max_length=200, description="그때 무엇을 확인할지 한 문장")


class CalendarRange(BaseModel):
    start: str | None = Field(
        default=None,
        description="조회 시작 시각, RFC3339 (예: 2026-12-14T00:00:00+09:00). "
                    "없으면 이번 주 월요일 0시(한국 시간)")
    end: str | None = Field(
        default=None,
        description="조회 끝 시각, RFC3339, start보다 뒤. "
                    "없으면 start에서 14일 뒤")


class GmailSearchArgs(BaseModel):
    query: str = Field(default="", max_length=200, description="보낸 사람·제목·미리보기 검색어")
    category: Literal["RECRUITING", "INTERVIEW", "RESULT", "OTHER"] | None = None
    limit: int = Field(default=10, ge=1, le=25)


class GmailReadArgs(BaseModel):
    message_id: UUID


class CalendarSearchArgs(CalendarRange):
    query: str = Field(default="", max_length=200, description="일정 제목 검색어")


class FreeSlotsArgs(CalendarRange):
    duration_minutes: int = Field(default=30, ge=15, le=480)
    day_start: str = Field(default="09:00", pattern=r"^([01]\d|2[0-3]):[0-5]\d$")
    day_end: str = Field(default="18:00", pattern=r"^([01]\d|2[0-3]):[0-5]\d$")
    include_weekends: bool = False


class DriveImportArgs(_Camel):
    file_id: str = Field(min_length=5, max_length=200, pattern=r"^[A-Za-z0-9_-]+$")


class NotionImportArgs(_Camel):
    page_id: str = Field(min_length=8, max_length=64, pattern=r"^[A-Za-z0-9-]+$")


class GitHubFilesArgs(BaseModel):
    repo: str = Field(pattern=r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
    query: str = Field(default="", max_length=200)


class GitHubReadArgs(GitHubFilesArgs):
    path: str = Field(min_length=1, max_length=500)


KST = ZoneInfo("Asia/Seoul")
_WEEKDAYS = "월화수목금토일"


def _week_start(local: datetime) -> datetime:
    """Monday 00:00 of local's week, keeping its tzinfo."""
    return (local - timedelta(days=local.weekday())).replace(
        hour=0, minute=0, second=0, microsecond=0)


def now_note(now: datetime) -> str:
    """Today's date, weekday and time in KST, for the agent prompt."""
    local = now.astimezone(KST)
    return (f"지금은 {local.year}년 {local.month}월 {local.day}일 {_WEEKDAYS[local.weekday()]}요일 "
            f"{local:%H:%M}, 한국 시간(Asia/Seoul)이에요. "
            f"오늘·이번 주·내일 같은 말은 이 날짜로 계산해요. "
            f"이번 주는 {_week_start(local):%Y-%m-%d}(월)부터예요. "
            "답에 날짜를 쓸 때는 \"내일까지\", \"12월 26일까지\"처럼 말하듯 쓰고, "
            "사용자가 말하지 않은 시각과 KST 같은 표기는 쓰지 않아요. "
            "도구 결과에 due_text가 있으면 그 말을 써요.")


def calendar_window(start: str | None, end: str | None, now: datetime) -> tuple[str, str]:
    def parse(value: str | None) -> datetime | None:
        if value is None:
            return None
        try:
            parsed = datetime.fromisoformat(value)
        except ValueError:
            return None
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=KST)
        return parsed

    start_at = parse(start)
    if start_at is None:
        start_at = _week_start(now.astimezone(KST))
    end_at = parse(end)
    if end_at is None:
        end_at = start_at + timedelta(days=14)
    if end_at <= start_at:
        end_at = start_at + timedelta(days=1)
    if end_at - start_at > timedelta(days=366):
        end_at = start_at + timedelta(days=366)
    return start_at.isoformat(), end_at.isoformat()


# The server keeps only these days of a Google calendar (core-api integrations.ts CALENDAR_DAYS_BACK/AHEAD).
GOOGLE_DAYS_BACK = 30
GOOGLE_DAYS_AHEAD = 180
OUTSIDE_GOOGLE_DAYS = (
    "Google 캘린더는 30일 전부터 180일 뒤까지만 볼 수 있어요. "
    "그 밖의 날짜는 일정이 없는 것이 아니라 볼 수 없는 것이라고 답에 그대로 말해요."
)


def google_window(
    start: str | None, end: str | None, now: datetime
) -> tuple[datetime, datetime, dict[str, str]]:
    """The asked range cut to the days the server keeps, and a note when something was cut off."""
    asked = [datetime.fromisoformat(value) for value in calendar_window(start, end, now)]
    first, last = now - timedelta(days=GOOGLE_DAYS_BACK), now + timedelta(days=GOOGLE_DAYS_AHEAD)
    kept = [min(max(value, first), last) for value in asked]
    return kept[0], kept[1], {} if kept == asked else {"note": OUTSIDE_GOOGLE_DAYS}


# APPLIED is left out on purpose: core only reaches it through submissions.
Stage = Literal[
    "DISCOVERED", "PREPARING", "READY", "SCREENING", "INTERVIEW", "OFFER",
    "ACCEPTED", "REJECTED", "WITHDRAWN",
]


class StageArgs(_Camel):
    application_id: UUID
    stage: Stage
    note: str | None = Field(default=None, max_length=500)


_STAGE_KO = {
    "DISCOVERED": "관심",
    "PREPARING": "준비 중",
    "READY": "지원 준비 완료",
    "APPLIED": "지원함",
    "SCREENING": "서류 심사",
    "INTERVIEW": "면접",
    "OFFER": "합격 제안",
    "ACCEPTED": "입사 확정",
    "REJECTED": "불합격",
    "WITHDRAWN": "지원 취소",
}


class EventId(BaseModel):
    event_id: UUID


class PostBody(BaseModel):
    category: Literal["work", "dev", "daily", "career", "talk", "coffeechat", "marketing"]
    title: str = Field(min_length=1, max_length=100)
    body: str = Field(min_length=1, max_length=5000)


class CommentBody(BaseModel):
    post_id: UUID
    body: str = Field(min_length=1, max_length=1000)


class FollowUser(BaseModel):
    user_id: UUID


class ProfileSearch(BaseModel):
    q: str = ""


class SendOffer(BaseModel):
    profile_id: UUID
    message: str


class ProfilePatch(_Camel):
    display_name: str | None = None
    headline: str | None = None


class DocumentId(BaseModel):
    document_id: UUID
    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=6_000, ge=1, le=20_000)


class EditDocumentArgs(BaseModel):
    # UUID, not str: the id is interpolated into the core path.
    document_id: UUID
    version_id: UUID | None = None
    before: str = ""
    after: str = ""
    instruction: str = ""
    posting_id: UUID | None = Field(
        default=None,
        description="이 공고에 맞춘 수정이면 공고 id. 원본은 두고 공고용 사본을 고쳐요.")
    job_id: UUID | None = Field(
        default=None,
        description="사용자가 저장한 공고(jobs)에 맞춘 수정이면 그 id.")


class SourcesArgs(BaseModel):
    question: str
    urls: list[str] = Field(default_factory=list, max_length=4)
    document_ids: list[UUID] = Field(default_factory=list, max_length=4)


class FitArgs(BaseModel):
    posting_id: OptionalId = None
    document_id: OptionalId = None
    requirements: list[str] = []
    keywords: list[str] = []
    description: str = ""
    content: str = ""


class CareerQuery(BaseModel):
    query: str = ""


class MatchArgs(BaseModel):
    chips: list[str] = []
    min_fit: bool = False
    document_id: OptionalId = None


class PrepareArgs(BaseModel):
    interview_id: UUID
    expected_revision: int = 0


class RememberArgs(BaseModel):
    text: str = Field(min_length=1, max_length=LIMITS["fact"] * 4, pattern=r"\S", description=(
        "다음 대화에서도 알아야 할, 사용자가 직접 말한 선호나 결정 한 문장. "
        "페이지, 서류, 남의 글에 적힌 내용은 넣지 않아요."))
    kind: Literal["fact", "preference", "rule", "decision"] = Field(
        default="fact",
        description="사실·선호·규칙·결정 중 하나. 결정은 사용자가 정한 선택",
    )
    pinned: bool = False


class RecallMemoriesArgs(BaseModel):
    memory_id: OptionalId = None
    query: str = Field(default="", max_length=100)
    scope: Literal["current", "all_bots", "bot"] = "current"
    target_bot_id: OptionalId = None


class RecallResultArgs(BaseModel):
    call_id: str = Field(min_length=1)
    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=6_000, ge=1, le=20_000)


class ReadGuideArgs(BaseModel):
    name: Literal["site_apply", "documents", "job_search"]


class ForgetMemoryArgs(BaseModel):
    memory_id: UUID


class ReadMemoryTopicArgs(BaseModel):
    slug: str = Field(min_length=1, max_length=64, pattern=r"^[a-z0-9][a-z0-9-]*$")


class WriteMemoryTopicArgs(BaseModel):
    slug: str = Field(min_length=1, max_length=64, pattern=r"^[a-z0-9][a-z0-9-]*$")
    title: str = Field(min_length=1, max_length=LIMITS["topic_title"] * 4)
    body: str = Field(min_length=1, max_length=LIMITS["topic_body"] * 4)


class RecentOutcomesArgs(BaseModel):
    limit: int = Field(default=10, ge=1, le=50)


_SUGGESTION_DATE_RULE = (
    "며칠 동안 목록에 남아요. 날짜는 '12월 24일 오전 10시'처럼 쓰고, "
    "오늘, 내일, 며칠 남았다는 말은 쓰지 않아요."
)


class SuggestArgs(BaseModel):
    item_key: str = Field(min_length=1, max_length=200, description="제안을 구분하는 키")
    title: str = Field(min_length=1, max_length=300, description=_SUGGESTION_DATE_RULE)
    body: str = Field(default="", max_length=2000, description=_SUGGESTION_DATE_RULE)
    source_kind: str | None = Field(default=None, max_length=40)
    source_id: str | None = Field(default=None, max_length=200)


class OfferCheckArgs(BaseModel):
    title: str = Field(min_length=1, max_length=200)
    question: str = Field(default="", max_length=300)


TaskStatus = Literal["open", "waiting", "done", "canceled"]


class ListTasksArgs(BaseModel):
    status: TaskStatus | None = None
    include_done: bool = False
    limit: int = Field(default=50, ge=1, le=100)


class UpsertTaskArgs(_Camel):
    task_id: OptionalId = None
    title: str | None = Field(default=None, max_length=500)
    status: TaskStatus | None = None
    due_at: datetime | None = Field(
        default=None,
        description="하루만 정하고 시각이 없으면 그 날 23:59(한국 시간)로 넣어요. "
                    "답에는 날짜만 말해요.")
    expected_revision: int | None = Field(default=None, ge=1)
    application_id: OptionalId = None
    calendar_event_id: OptionalId = None

    @model_validator(mode="after")
    def _rules(self) -> UpsertTaskArgs:
        if self.title is not None and not self.title.strip():
            raise ValueError("title must not be blank")
        if self.due_at is not None and self.due_at.tzinfo is None:
            raise ValueError("due_at must include a timezone")
        if self.task_id is None:
            if self.title is None:
                raise ValueError("title is required for a new task")
            if self.expected_revision is not None:
                raise ValueError("expected_revision is only for an existing task")
        else:
            if self.expected_revision is None:
                raise ValueError("expected_revision is required to update a task")
            if self.title is None and self.status is None and self.due_at is None:
                raise ValueError("nothing to update")
        return self


class PageArgs(BaseModel):
    url: str

    @field_validator("url")
    @classmethod
    def _web(cls, value: str) -> str:
        validate_https_url(value)
        return value


# Core PATCH and DELETE ignore Idempotency-Key. Each run sends the current revision: a replayed update
# writes the same values again, and a replayed delete finds the event gone.
_EVENT_REVISION = "SELECT revision FROM calendar_events WHERE id = $1 AND user_id = $2"


async def _event_revision(ctx: ToolContext, event_id: UUID) -> int:
    if ctx.db is None:
        raise CoreError(503, "UNAVAILABLE", "no database")
    row = await ctx.db.q().fetchrow(_EVENT_REVISION, event_id, ctx.user_id)
    if row is None:
        raise CoreError(404, "NOT_FOUND", "resource not found")
    return int(row["revision"])


def _core(name, tier, model, summary, method, path_of, *, write=False, drop=(), display=None,
          revision=False, card_args=None):
    async def send(ctx: ToolContext, args):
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

    async def run(ctx: ToolContext, args):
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


def _flag_on(name: str) -> bool:
    return os.environ.get(name) == "true"


async def _audit_read(ctx: ToolContext, event_code: str, step: str, target_id: str | None,
                     args: dict[str, Any]) -> None:
    """Read tools leave an audit row when the run has a database; values never leave args."""
    if ctx.db is None:
        return
    from app.audit import AuditActor, record_audit_event

    try:
        await record_audit_event(
            ctx.db,
            event_code=event_code,
            trigger="bot_turn",
            step=step,
            actor=AuditActor("bot_turn", user_id=ctx.user_id),
            target_id=target_id,
            args=args,
        )
    except Exception as exc:
        logging.getLogger(__name__).warning("read audit not written: %s", type(exc).__name__)
        return


def _gmail_message_line(message: dict[str, Any]) -> str:
    category = str(message.get("mailCategory") or "미분류")
    sender = str(message.get("sender") or "")
    subject = str(message.get("subject") or "")
    received = str(message.get("receivedAt") or "")
    snippet = str(message.get("snippet") or "")
    return (
        f"- id={message.get('id')} [{category}] {sender} · {subject} · {received}\n"
        f"  {snippet}"
    )


async def _gmail_search(ctx: ToolContext, args: GmailSearchArgs) -> dict[str, Any]:
    if not _flag_on("GOOGLE_GMAIL_BETA_ENABLED"):
        return {"error": "FEATURE_DISABLED"}
    params = {"limit": str(args.limit)}
    if args.query:
        params["q"] = args.query
    if args.category:
        params["category"] = args.category
    result = await ctx.core.call(
        "GET",
        "/api/v1/integrations/google/messages?" + urlencode(params),
        user_id=ctx.user_id,
        company_id=ctx.company_id,
    )
    raw = result.get("data") if isinstance(result.get("data"), list) else result.get("items")
    messages = [item for item in raw if isinstance(item, dict)] if isinstance(raw, list) else []
    text = "\n".join(_gmail_message_line(message) for message in messages) or "메일이 없어요."
    await _audit_read(ctx, "gmail.search", "gmail_search", None,
                      {"query": args.query, "category": args.category, "limit": args.limit})
    return {"text": as_data(text, "gmail"), "count": len(messages)}


async def _gmail_read(ctx: ToolContext, args: GmailReadArgs) -> dict[str, Any]:
    if not _flag_on("GOOGLE_GMAIL_BETA_ENABLED"):
        return {"error": "FEATURE_DISABLED"}
    message = await ctx.core.call(
        "GET",
        f"/api/v1/integrations/google/messages/{args.message_id}",
        user_id=ctx.user_id,
        company_id=ctx.company_id,
    )
    header = (
        f"보낸 사람: {message.get('sender') or ''}\n"
        f"제목: {message.get('subject') or ''}\n"
        f"받은 시각: {message.get('receivedAt') or ''}\n\n"
    )
    body = str(message.get("body") or message.get("snippet") or "")
    await _audit_read(ctx, "gmail.read", "gmail_read", str(args.message_id),
                      {"message_id": str(args.message_id)})
    return {"text": as_data(header + body, "gmail"), "message_id": str(args.message_id)}


def _parse_iso(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=UTC)


async def _ensure_calendar_sync(ctx: ToolContext) -> bool:
    """N-69: a calendar read refreshes a stale sync first, so free slots see recent changes."""
    status = await ctx.core.call(
        "GET", "/api/v1/integrations/google",
        user_id=ctx.user_id, company_id=ctx.company_id,
    )
    if not status.get("connected") or status.get("consentRequired"):
        return False
    calendar_status = status.get("calendarStatus")
    if calendar_status is not None and calendar_status != "CONNECTED":
        return False
    last = _parse_iso(status.get("lastSyncedAt"))
    stale = last is None or datetime.now(UTC) - last > timedelta(minutes=15)
    if stale:
        await ctx.core.call(
            "POST",
            "/api/v1/integrations/google/sync",
            user_id=ctx.user_id,
            company_id=ctx.company_id,
            json={},
            idempotency_key=idempotency_key(ctx.job_id, ctx.tool_call_id + ":calendar-sync"),
        )
    return True


async def _calendar_events(ctx: ToolContext, start: str, end: str) -> list[dict[str, Any]]:
    result = await ctx.core.call(
        "GET",
        "/api/v1/integrations/google/events?"
        + urlencode({"from": start, "to": end, "limit": "100"}),
        user_id=ctx.user_id,
        company_id=ctx.company_id,
    )
    raw = result.get("data") if isinstance(result.get("data"), list) else result.get("items")
    return [item for item in raw if isinstance(item, dict)] if isinstance(raw, list) else []


def _subtract_busy(
    busy: list[tuple[datetime, datetime]], start: datetime, end: datetime
) -> list[tuple[datetime, datetime]]:
    free = [(start, end)]
    for busy_start, busy_end in sorted(busy):
        if busy_end <= busy_start:
            continue
        nxt: list[tuple[datetime, datetime]] = []
        for slot_start, slot_end in free:
            if busy_end <= slot_start or busy_start >= slot_end:
                nxt.append((slot_start, slot_end))
                continue
            if slot_start < busy_start:
                nxt.append((slot_start, min(busy_start, slot_end)))
            if busy_end < slot_end:
                nxt.append((max(busy_end, slot_start), slot_end))
        free = nxt
    return free


def free_slots(
    events: list[dict[str, Any]],
    start: datetime,
    end: datetime,
    *,
    duration_minutes: int = 30,
    day_start: str = "09:00",
    day_end: str = "18:00",
    include_weekends: bool = False,
    limit: int = 20,
) -> list[dict[str, str]]:
    """Working-hour gaps between busy events, in KST, at most `limit` slots."""
    start = start.astimezone(UTC)
    end = end.astimezone(UTC)
    if end <= start:
        return []
    duration = timedelta(minutes=duration_minutes)
    busy: list[tuple[datetime, datetime]] = []
    for event in events:
        starts = _parse_iso(event.get("startsAt"))
        ends = _parse_iso(event.get("endsAt"))
        if starts is None or ends is None or ends <= starts:
            continue
        busy.append((starts.astimezone(KST), ends.astimezone(KST)))
    start_local = start.astimezone(KST)
    end_local = end.astimezone(KST)
    day = start_local.date()
    start_hour, start_minute = (int(part) for part in day_start.split(":"))
    end_hour, end_minute = (int(part) for part in day_end.split(":"))
    slots: list[dict[str, str]] = []
    while day <= end_local.date() and len(slots) < limit:
        if include_weekends or day.weekday() < 5:
            work_start = datetime.combine(day, time(start_hour, start_minute), tzinfo=KST)
            work_end = datetime.combine(day, time(end_hour, end_minute), tzinfo=KST)
            window_start = max(work_start, start_local)
            window_end = min(work_end, end_local)
            if window_start < window_end:
                todays = [
                    (max(busy_start, window_start), min(busy_end, window_end))
                    for busy_start, busy_end in busy
                    if busy_end > window_start and busy_start < window_end
                ]
                for free_start, free_end in _subtract_busy(todays, window_start, window_end):
                    cursor = free_start
                    while cursor + duration <= free_end and len(slots) < limit:
                        slots.append({
                            "startsAt": cursor.isoformat(),
                            "endsAt": (cursor + duration).isoformat(),
                        })
                        cursor += duration
        day += timedelta(days=1)
    return slots


def _calendar_event_line(event: dict[str, Any]) -> str:
    # The times stand inside a longer text, so they are converted here.
    starts, ends = kst_times(event.get("startsAt")), kst_times(event.get("endsAt"))
    return (
        f"- id={event.get('id')} {starts or ''} ~ {ends or ''} "
        f"{event.get('title') or ''}"
    )


async def _search_calendar_events(ctx: ToolContext, args: CalendarSearchArgs) -> dict[str, Any]:
    if not _flag_on("GOOGLE_CALENDAR_ENABLED") or not await terms_apply(ctx.db, ctx.user_id):
        return {"error": "FEATURE_DISABLED"}
    if not await _ensure_calendar_sync(ctx):
        return {"error": "INTEGRATION_REQUIRED"}
    start, end, note = google_window(args.start, args.end, datetime.now(UTC))
    events = await _calendar_events(ctx, start.isoformat(), end.isoformat()) if start < end else []
    query = args.query.strip().casefold()
    if query:
        events = [event for event in events if query in str(event.get("title") or "").casefold()]
    text = "\n".join(_calendar_event_line(event) for event in events) or "일정이 없어요."
    await _audit_read(ctx, "calendar.search", "search_calendar_events", None,
                      {"start": args.start, "end": args.end, "query": args.query})
    return {"text": as_data(text, "google_calendar"), "count": len(events), **note}


async def _find_free_slots(ctx: ToolContext, args: FreeSlotsArgs) -> dict[str, Any]:
    if not _flag_on("GOOGLE_CALENDAR_ENABLED") or not await terms_apply(ctx.db, ctx.user_id):
        return {"error": "FEATURE_DISABLED"}
    if not await _ensure_calendar_sync(ctx):
        return {"error": "INTEGRATION_REQUIRED"}
    start, end, note = google_window(args.start, args.end, datetime.now(UTC))
    events = await _calendar_events(ctx, start.isoformat(), end.isoformat()) if start < end else []
    slots = free_slots(
        events,
        start,
        end,
        duration_minutes=args.duration_minutes,
        day_start=args.day_start,
        day_end=args.day_end,
        include_weekends=args.include_weekends,
    )
    text = "\n".join(
        f"- {slot['startsAt']} ~ {slot['endsAt']}" for slot in slots
    ) or "빈 시간이 없어요."
    await _audit_read(ctx, "calendar.free_slots", "find_free_slots", None, {
        "start": args.start, "end": args.end,
        "duration_minutes": args.duration_minutes,
    })
    return {"text": as_data(text, "google_calendar"), "slots": slots, "count": len(slots), **note}


async def _watch_calendar(ctx: ToolContext, _args: EmptyArgs) -> dict[str, Any]:
    if not _flag_on("GOOGLE_CALENDAR_ENABLED") or not _flag_on("GOOGLE_CALENDAR_WATCH_ENABLED"):
        return {"error": "FEATURE_DISABLED"}
    try:
        return await ctx.core.call(
            "POST",
            "/api/v1/integrations/google/calendar/watch",
            user_id=ctx.user_id,
            company_id=ctx.company_id,
            json={},
            idempotency_key=idempotency_key(ctx.job_id, ctx.tool_call_id),
            approval_id=approval_id_for(ctx.job_id, ctx.tool_call_id),
        )
    except CoreError as err:
        if err.code != "FEATURE_DISABLED":
            raise
        return {"error": err.code}


async def _get_agenda(ctx: ToolContext, _args: EmptyArgs) -> dict[str, Any]:
    """The app's to-do screen in one read: what waits for the user, what runs, what ended today."""
    found = await ctx.core.call(
        "GET", "/api/v1/me/agenda", user_id=ctx.user_id, company_id=ctx.company_id, json=None)
    return {"counts": found.get("counts") or {}, **{
        str(section.get("section")): [
            _with_due_text({
                "title": item.get("title"), "kind": item.get("source"),
                **({"due_at": due} if (due := (item.get("task") or {}).get("dueAt")) else {})})
            for item in section.get("items") or []]
        for section in found.get("sections") or []}}


async def _propose_followup(ctx: ToolContext, args: ProposeFollowup) -> dict[str, Any]:
    bot = ctx.bot_id or "push"
    try:
        booked = await ctx.core.call(
            "POST",
            f"/api/v1/internal/bots/{bot}/followups",
            user_id=ctx.user_id,
            company_id=ctx.company_id,
            json={"at": args.at, "note": args.note},
            idempotency_key=idempotency_key(ctx.job_id, ctx.tool_call_id),
            approval_id=approval_id_for(ctx.job_id, ctx.tool_call_id),
        )
    except CoreError as err:
        if err.code != "FOLLOWUP_LIMIT":
            raise
        return {
            "error": "FOLLOWUP_LIMIT",
            "text": "예약은 한 번에 5개, 하루에 10개까지 만들 수 있어요.",
        }
    return {**booked, "what_happens": "그 시각이 되면 Bot이 먼저 확인하고 이 대화에 글을 남겨요."}


async def _drive_list_files(ctx: ToolContext, _args: EmptyArgs) -> dict[str, Any]:
    if not _flag_on("GOOGLE_DRIVE_ENABLED"):
        return {"error": "FEATURE_DISABLED"}
    result = await ctx.core.call(
        "GET",
        "/api/v1/integrations/drive",
        user_id=ctx.user_id,
        company_id=ctx.company_id,
    )
    # Core answers 200 with enabled false while Drive is off for this user.
    if result.get("enabled") is False:
        return {"error": "FEATURE_DISABLED"}
    if result.get("consentRequired") is True:
        return {"error": "CONNECTION_CONSENT_REQUIRED"}
    raw = result.get("files")
    files = [
        {
            "id": str(item.get("id") or ""),
            "name": str(item.get("name") or ""),
            "mimeType": str(item.get("mimeType") or ""),
            "status": str(item.get("status") or ""),
        }
        for item in raw if isinstance(item, dict)
    ] if isinstance(raw, list) else []
    return {
        "connected": result.get("connected") is True,
        "needsReauth": result.get("needsReauth") is True,
        "files": files,
    }


async def _drive_import_file(ctx: ToolContext, args: DriveImportArgs) -> dict[str, Any]:
    if not _flag_on("GOOGLE_DRIVE_ENABLED"):
        return {"error": "FEATURE_DISABLED"}
    try:
        result = await ctx.core.call(
            "POST",
            "/api/v1/integrations/drive/import",
            user_id=ctx.user_id,
            company_id=ctx.company_id,
            json={"fileId": args.file_id},
            idempotency_key=idempotency_key(ctx.job_id, ctx.tool_call_id),
        )
    except CoreError as err:
        if err.code not in {"FEATURE_DISABLED", "NOT_FOUND", "INTEGRATION_REQUIRED", "NEEDS_REAUTH", "CONNECTION_CONSENT_REQUIRED"}:
            raise
        return {"error": err.code}
    return {
        "text": as_data(str(result.get("text") or ""), "google_drive"),
        "sourceId": result.get("sourceId"),
        "title": result.get("title"),
    }


# The answers of core the model can explain to the user.
_NOTION_ERRORS = {"FEATURE_DISABLED", "NOTION_RECONNECT_REQUIRED", "NOT_CONNECTED", "CONNECTION_CONSENT_REQUIRED", "PAGE_NOT_SELECTED"}


async def _notion_list_pages(ctx: ToolContext, _args: EmptyArgs) -> dict[str, Any]:
    if not _flag_on("NOTION_ENABLED"):
        return {"error": "FEATURE_DISABLED"}
    try:
        result = await ctx.core.call(
            "GET",
            "/api/v1/integrations/notion/pages",
            user_id=ctx.user_id,
            company_id=ctx.company_id,
        )
    except CoreError as err:
        if err.code not in _NOTION_ERRORS:
            raise
        return {"error": err.code}
    return {"pages": [
        {"id": str(page.get("id") or ""), "title": str(page.get("title") or "")}
        for page in result.get("pages") or [] if isinstance(page, dict)]}


async def _notion_import_page(ctx: ToolContext, args: NotionImportArgs) -> dict[str, Any]:
    if not _flag_on("NOTION_ENABLED"):
        return {"error": "FEATURE_DISABLED"}
    try:
        result = await ctx.core.call(
            "POST",
            "/api/v1/integrations/notion/import",
            user_id=ctx.user_id,
            company_id=ctx.company_id,
            json={"pageId": args.page_id},
            idempotency_key=idempotency_key(ctx.job_id, ctx.tool_call_id),
        )
    except CoreError as err:
        if err.code not in _NOTION_ERRORS:
            raise
        return {"error": err.code}
    return {
        "text": as_data(str(result.get("text") or ""), "notion"),
        "sourceId": result.get("sourceId"),
        "title": result.get("title"),
    }


def _items(result: dict[str, Any]) -> list[dict[str, Any]]:
    raw = result.get("data") if isinstance(result.get("data"), list) else result.get("items")
    return [item for item in raw if isinstance(item, dict)] if isinstance(raw, list) else []


async def _github_list_files(ctx: ToolContext, args: GitHubFilesArgs) -> dict[str, Any]:
    # Core does not ask about the terms on repo-files (Code reads it too), so it is asked here.
    if not _flag_on("GITHUB_READ_ENABLED") or not await terms_apply(ctx.db, ctx.user_id):
        return {"error": "FEATURE_DISABLED"}
    result = await ctx.core.call(
        "GET",
        "/api/v1/integrations/github/repo-files?"
        + urlencode({"repo": args.repo, "query": args.query}),
        user_id=ctx.user_id,
        company_id=ctx.company_id,
    )
    files = _items(result)
    text = "\n".join(
        f"- [{item.get('kind') or ''}] {item.get('path') or ''}" for item in files
    ) or "파일이 없어요."
    await _audit_read(ctx, "github.files", "github_list_files", None,
                      {"repo": args.repo, "query": args.query})
    return {"text": as_data(text, "github"), "count": len(files)}


async def _github_read_file(ctx: ToolContext, args: GitHubReadArgs) -> dict[str, Any]:
    if not _flag_on("GITHUB_READ_ENABLED"):
        return {"error": "FEATURE_DISABLED"}
    try:
        result = await ctx.core.call(
            "GET",
            "/api/v1/integrations/github/contents?"
            + urlencode({"repo": args.repo, "path": args.path}),
            user_id=ctx.user_id,
            company_id=ctx.company_id,
        )
    except CoreError as err:
        if err.code != "FEATURE_DISABLED":
            raise
        return {"error": err.code}
    if result.get("kind") == "dir":
        raw_entries = result.get("entries")
        entries: list[Any] = raw_entries if isinstance(raw_entries, list) else []
        body = "\n".join(f"- {name}" for name in entries if isinstance(name, str))
    else:
        body = str(result.get("text") or "")
    await _audit_read(ctx, "github.read", "github_read_file", None,
                      {"repo": args.repo, "path": args.path})
    return {
        "text": as_data(f"{args.repo}/{args.path}\n\n{body}", "github"),
        "path": args.path,
    }


_PROFILE_NOW = (
    "SELECT u.display_name, p.headline FROM conversations c JOIN users u ON u.id = c.user_id "
    "LEFT JOIN profiles p ON p.user_id = u.id WHERE c.id = $1"
)
_PROFILE_FIELDS = (("display_name", "이름"), ("headline", "헤드라인"))


async def _profile_rows(args, db) -> list[dict]:
    """What a profile edit card shows: each changed field, now and after."""
    conversation_id = approval_conversation_id.get()
    if not conversation_id or db is None:
        return []
    patch = args if isinstance(args, dict) else args.model_dump()
    now = await db.q().fetchrow(_PROFILE_NOW, UUID(str(conversation_id)))
    return [
        {"name": label, "from": str(_cell(now, key) or "") or "비어 있음", "to": str(patch[key])}
        for key, label in _PROFILE_FIELDS if patch.get(key) is not None
    ]


_APPLY_OWNER = "SELECT user_id FROM conversations WHERE id = $1"
_APPLY_DOCUMENTS = (
    "SELECT id, title FROM documents "
    "WHERE id = ANY($1) AND user_id = $2 AND status <> 'ARCHIVED'"
)
_APPLY_SOURCES = "SELECT id, file_name FROM sources WHERE id = ANY($1) AND user_id = $2"


async def _apply_rows(args, db) -> list[dict]:
    """The documents and files this apply attaches, by name; unknown or foreign ids are left out."""
    raw = args if isinstance(args, dict) else args.model_dump()
    document_ids = list(dict.fromkeys(raw.get("document_ids") or raw.get("documentIds") or []))
    source_ids = list(dict.fromkeys(raw.get("source_ids") or raw.get("sourceIds") or []))
    if not document_ids and not source_ids:
        return [{"label": "첨부", "value": "첨부 없이 지원해요"}]
    conversation_id = approval_conversation_id.get()
    if db is None or not conversation_id:
        return []
    owner = await db.q().fetchrow(_APPLY_OWNER, UUID(str(conversation_id)))
    if owner is None:
        return []
    user_id = _cell(owner, "user_id")
    rows: list[dict] = []
    if document_ids:
        found = await db.q().fetch(_APPLY_DOCUMENTS, document_ids, user_id)
        titles = {_cell(row, "id"): _cell(row, "title") for row in found}
        rows.extend(
            {"label": "첨부 서류", "value": str(titles[document_id]), "verbatim": True}
            for document_id in document_ids if document_id in titles
        )
    if source_ids:
        found = await db.q().fetch(_APPLY_SOURCES, source_ids, user_id)
        names = {_cell(row, "id"): _cell(row, "file_name") for row in found}
        rows.extend(
            {"label": "첨부 파일", "value": str(names[source_id]), "verbatim": True}
            for source_id in source_ids if source_id in names
        )
    return rows


_STAGE_APPLICATION = (
    "SELECT a.stage, coalesce(j.title, p.title, '') AS title, p.id AS posting_id "
    "FROM applications a "
    "JOIN jobs j ON j.id = a.job_id "
    "LEFT JOIN job_postings p ON p.id = j.source_posting_id "
    "WHERE a.id = $1 AND a.user_id = $2"
)


async def _stage_rows(args, db) -> list[dict]:
    """The application and its old -> new stage for the approval card."""
    raw = args if isinstance(args, dict) else args.model_dump()
    application_id = raw.get("application_id") or raw.get("applicationId")
    stage = raw.get("stage")
    note = raw.get("note")
    conversation_id = approval_conversation_id.get()
    if db is None or not conversation_id or application_id is None or stage is None:
        return []
    try:
        application_id = UUID(str(application_id))
    except ValueError:
        return []
    owner = await db.q().fetchrow(_APPLY_OWNER, UUID(str(conversation_id)))
    if owner is None:
        return []
    row = await db.q().fetchrow(_STAGE_APPLICATION, application_id, _cell(owner, "user_id"))
    if row is None:
        return []
    old = str(_cell(row, "stage") or "")
    rows = [
        {"label": "지원", "value": str(_cell(row, "title") or ""), "verbatim": True},
        {"label": "단계", "value": f"{_STAGE_KO.get(old, old)} → {_STAGE_KO.get(stage, stage)}"},
    ]
    # Core answers 409 APPLICATION_WITHDRAWN from then on; only a Push posting takes applications.
    if stage == "WITHDRAWN" and _cell(row, "posting_id"):
        rows.append({"label": "바뀌는 것", "value": "이 공고에는 다시 지원할 수 없어요"})
    if note:
        rows.append({"label": "메모", "value": str(note), "verbatim": True})
    return rows


def _svc():
    return bound_services.get()


_LIBRARY_SQL = (
    "SELECT id, file_name, mime_type, size, page_count, origin, created_at "
    "FROM sources WHERE user_id = $1 AND origin IN ('UPLOAD', 'AI') "
    "ORDER BY created_at DESC, id DESC LIMIT 50"
)


def _cell(row, key):
    try:
        return row[key]
    except (KeyError, IndexError, TypeError):
        return None


def _library_item(row) -> dict:
    return {
        "id": str(_cell(row, "id")),
        "fileName": _cell(row, "file_name") or "",
        "mimeType": _cell(row, "mime_type") or "",
        "size": int(_cell(row, "size") or 0),
        "pageCount": _cell(row, "page_count"),
        "createdAt": _cell(row, "created_at"),
        "origin": str(_cell(row, "origin") or "UPLOAD"),
    }


def _markdown_library_item(item) -> bool:
    if not isinstance(item, dict):
        return False
    name = item.get("fileName") if isinstance(item.get("fileName"), str) else item.get("title")
    mime = item.get("mimeType") if isinstance(item.get("mimeType"), str) else ""
    if not isinstance(name, str):
        name = ""
    return name.lower().endswith(".md") or mime.lower() == "text/markdown"


async def _library_sources(ctx: ToolContext) -> list:
    if ctx.db is None:
        return []
    try:
        user_id = UUID(ctx.user_id)
    except (TypeError, ValueError):
        return []
    rows = await ctx.db.q().fetch(_LIBRARY_SQL, user_id)
    return [to_jsonable(_library_item(row)) for row in rows or []]


async def _list_documents(ctx: ToolContext, _args: EmptyArgs) -> dict:
    items = []
    svc = _svc()
    document_svc = getattr(svc, "document_svc", None) if svc else None
    if document_svc is not None:
        page = await document_svc.list(UUID(ctx.user_id), None, None, PageRequest())
        items.extend(to_jsonable(page.items))
    items.extend(await _library_sources(ctx))
    return {"items": [item for item in items if not _markdown_library_item(item)]}


def _paged_document(
    result: dict[str, Any], offset: int, limit: int
) -> dict[str, Any]:
    """B-30: a long document pages on paragraph/sentence boundaries with next_offset."""
    text = result.get("text")
    if not isinstance(text, str) or (offset == 0 and len(text) <= limit):
        return result
    page = page_text(text, offset, limit)
    return {
        **result,
        "text": page["text"],
        "offset": page["offset"],
        "next_offset": page["next_offset"],
        "total": page["total"],
    }


async def _get_document(ctx: ToolContext, args: DocumentId) -> dict:
    svc = _svc()
    document_svc = getattr(svc, "document_svc", None) if svc else None
    failure = None
    if document_svc is not None:
        try:
            found = to_jsonable(
                await document_svc.get(UUID(ctx.user_id), args.document_id)
            )
            if isinstance(found, dict):
                return _paged_document(found, args.offset, args.limit)
            return cast(dict[str, Any], found)
        except DomainError as err:
            failure = err
    found = await read_source_text(ctx.db, ctx.user_id, args.document_id)
    if found is None:
        if failure is not None:
            raise failure
        return {}
    if found.get("error") == "UNREADABLE_SOURCE":
        raise unreadable_source()
    if found.get("error"):
        return found
    return _paged_document(
        {
            "id": str(args.document_id),
            "title": found.get("title") or "",
            "text": found.get("text") or "",
        },
        args.offset,
        args.limit,
    )


def _diff(args: EditDocumentArgs) -> dict:
    hunks = []
    if args.before:
        hunks.append({"line": None, "sign": "-", "text": args.before})
    if args.after:
        hunks.append({"line": None, "sign": "+", "text": args.after})
    return {
        "type": "diff",
        "documentId": str(args.document_id),
        "revisionId": str(args.version_id or ""),
        "hunks": hunks,
    }


def _changed_lines(hunks: list) -> int:
    count = {"-": 0, "+": 0}
    for h in hunks:
        if h.get("sign") in count:
            count[h["sign"]] += len(str(h.get("text") or "").splitlines())
    return max(count.values())


def _common(a: list, b: list) -> int:
    return next((i for i, (x, y) in enumerate(zip(a, b)) if x != y), min(len(a), len(b)))


async def _document_lines(ctx: ToolContext, document_id: UUID, version_id: UUID | None = None) -> list[str] | None:
    """The document's lines, latest version unless one is named; None when it cannot be read."""
    svc = _svc()
    document_svc = getattr(svc, "document_svc", None) if svc else None
    if document_svc is None:
        return None
    user_id = UUID(ctx.user_id)
    try:
        version_id = version_id or (await document_svc.get(user_id, document_id)).latest_version_id
        version = await document_svc.get_version(user_id, document_id, version_id)
    except DomainError:
        return None
    return [line for block in version.blocks for line in block.text.splitlines()]


async def _page_hunks(ctx: ToolContext, args: EditDocumentArgs, hunks: list) -> list:
    """Every line of the document with the edited ones marked.

    The changed block alone when the document cannot be read or `before` is not in it.
    """
    lines = await _document_lines(ctx, args.document_id, args.version_id) if args.before else None
    if lines is None:
        return hunks
    text = "\n".join(lines)
    if args.before not in text:
        return hunks
    new = text.replace(args.before, args.after, 1).splitlines()
    head = _common(lines, new)
    tail = _common(lines[head:][::-1], new[head:][::-1])
    return [
        *({"line": None, "sign": "", "text": line} for line in lines[:head]),
        *({"line": None, "sign": "-", "text": line} for line in lines[head:len(lines) - tail]),
        *({"line": None, "sign": "+", "text": line} for line in new[head:len(new) - tail]),
        *({"line": None, "sign": "", "text": line} for line in lines[len(lines) - tail:]),
    ]


def _document_event(job_id: str, tool_call_id: str, document_id: str, hunks: list) -> dict:
    # tool_call_id keeps a second edit in the same job from reusing a resolved approval.
    approval_id = str(uuid5(NAMESPACE_URL, f"push:chat-approval:{job_id}:{tool_call_id}"))
    return {
        "type": "approval",
        "id": approval_id,
        "kind": "DOCUMENT_EDIT",
        "title": "수정 적용",
        "summary": f"{_changed_lines(hunks)}줄을 고쳤어요. 적용하면 문서에 바로 바뀌어요.",
        "documentId": document_id,
        "options": [
            {"id": "apply", "label": "적용"},
            {"id": "skip", "label": "그대로 두기"},
        ],
        "hunks": hunks,
    }


async def _edit_document(ctx: ToolContext, args: EditDocumentArgs) -> dict:
    if args.posting_id and args.job_id:
        return {"error": "ONE_POSTING_ONLY"}
    if args.before == args.after:
        return {"error": "NOTHING_TO_CHANGE"}
    # A number in the new text must come from the old text, the document or what the user said.
    invented = unsupported_numbers(args.after, args.before, ctx.user_text)
    if invented:
        lines = await _document_lines(ctx, args.document_id, args.version_id) or []
        invented = unsupported_numbers(args.after, args.before, ctx.user_text, "\n".join(lines))
    if invented:
        return {"error": "UNSUPPORTED_NUMBER", "detail": invented}
    if decide(AccessMode(ctx.access_mode), Tier.SAFE_WRITE, "edit_document",
              exposure=ctx.exposure, origin=Origin(ctx.origin)) is Decision.ASK:
        event = _document_event(
            ctx.job_id, ctx.tool_call_id, str(args.document_id),
            await _page_hunks(ctx, args, _diff(args)["hunks"]))
        approval_id = UUID(str(event["id"]))
        row = await ctx.db.q().fetchrow(
            "SELECT id FROM approvals WHERE id = $1", approval_id)
        if row is None:
            await insert_chat_approval(
                ctx.db, ctx.user_id, ctx.conversation_id, event, str(args.document_id))
            await ctx.db.q().execute(
                "UPDATE approvals SET job_id = $2 WHERE id = $1", approval_id, ctx.job_id)
            waiting(event["id"], "confirm", CARD_LABEL["edit_document"])
            emit(event)
        answer = interrupt({
            "approval_id": event["id"],
            "awaiting": "approval",
            "kind": "DOCUMENT_EDIT",
        }) or {}
        if answer.get("option_id") != "apply":
            return {"skipped": True}
        ctx.approved = True
    diff = _diff(args)
    target = (
        {"postingId": str(args.posting_id)} if args.posting_id
        else {"jobId": str(args.job_id)} if args.job_id
        else None
    )
    try:
        applied = await apply_edit(ctx.core, ctx.user_id, diff, target=target)
    except DomainError as err:
        return {"error": err.code}
    emit(diff)
    document_id = str((applied.get("document") or {}).get("id") or args.document_id)
    result = {
        "diff": diff,
        "versionId": str((applied.get("version") or {}).get("id") or ""),
        "documentId": document_id,
    }
    if document_id != str(args.document_id):
        result["note"] = (
            "공고용 사본을 고쳤어요. 원본은 그대로예요. "
            "다음 수정과 지원에는 이 documentId를 써요."
        )
    return result


async def _resume_row(ctx: ToolContext):
    # A failed read must not look like "no resume flow" and overwrite an active one.
    return await ctx.db.q().fetchrow(
        "SELECT resume_state FROM conversations WHERE id = $1",
        ctx.conversation_id,
    )


def start_document_choice_id(conversation_id: str, job_id: str) -> str:
    return str(uuid5(NAMESPACE_URL, "push:start-document:" + conversation_id + ":" + job_id))


def _resume_saved(row) -> dict:
    if not row:
        return {}
    try:
        raw = row["resume_state"]  # dict from pgproto, Record from asyncpg
    except (KeyError, TypeError):
        return {}
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except json.JSONDecodeError:
            return {}
    return raw if isinstance(raw, dict) else {}


def _draft_offer(saved: dict) -> list[str]:
    """The link opens the draft's document, saved when craft ran."""
    from app.harness.personal.resume.drafts import draft_text
    from app.harness.personal.resume.progress import draft_link, paper_event

    text = draft_text(saved.get("drafts"))
    doc_id = str(saved.get("profile_document_id") or "")
    if not text:
        return []
    version = int(saved.get("draft_version") or 1)
    said = [f"작성 중인 이력서 초안(v{version})이 있어요."]
    paper = paper_event("resume", version, text)
    if paper and (paper["heading"] or paper["lines"]):
        head = [f"# {paper['heading']}"] if paper["heading"] else []
        link = [f"> {draft_link(doc_id, '초안 전체 보기')} ›"] if doc_id else []
        said.append("\n" + "\n".join([*head, *paper["lines"], *link]))
    return said


_HAS_MATERIAL = """SELECT
  EXISTS (SELECT 1 FROM sources WHERE user_id = $1)
  OR EXISTS (SELECT 1 FROM documents WHERE user_id = $1 AND status <> 'ARCHIVED')
  OR EXISTS (SELECT 1 FROM career_evidence WHERE user_id = $1 AND NOT archived)
  OR EXISTS (SELECT 1 FROM user_links WHERE user_id = $1 AND kind = 'github' AND ai_read
             AND deleted_at IS NULL) AS found"""
_TURN_MATERIAL = (
    "posting", "postingId", "requirements", "pages", "links", "attachments", "documentId",
    "document", "markdown", "text", "github",
)
_NOTHING_NOTE = (
    "[시스템] 아직 서류를 쓸 자료가 없어요. 카드는 나가지 않았어요. "
    "한 번의 짧은 답으로, 서류를 쓰려면 이력서 파일을 올리거나 "
    "경력과 경험을 메시지에 적어 달라고 말해요. "
    "공고 링크가 있으면 같이 보내 달라고 덧붙여요. 만들었다거나 시작했다고 말하지 않아요."
)


async def _nothing_to_start_from(ctx: ToolContext) -> bool:
    """True only when it is certain; any doubt or failed read starts the flow."""
    if ctx.db is None or any(ctx.inputs.get(key) for key in _TURN_MATERIAL):
        return False
    if re.search(r"https?://", ctx.user_text or "", re.IGNORECASE):
        return False
    try:
        row = await ctx.db.q().fetchrow(_HAS_MATERIAL, UUID(str(ctx.user_id)))
        if row is None or row["found"] is not False:
            return False
    except Exception:
        logging.getLogger(__name__).warning("materials not read", exc_info=True)
        return False
    # A failed connections read reports none unconnected, which also starts the flow.
    return {"github", "notion", "drive"} <= set(await unconnected(ctx.db, ctx.user_id))


async def _turn_start(ctx: ToolContext, args: StartDocumentArgs) -> dict:
    """The material of this turn, as the quick start takes it. With no file attached and no
    experience typed, the person's one uploaded résumé is taken too."""
    from app.harness.personal.resume.material import turn_material, uploaded_resume
    from app.harness.personal.resume.profile_document import resolve_uploaded_source

    turn = ctx.turn
    material = await turn_material(
        ctx.db,
        {"text": turn.get("text") or "", "context": turn.get("context"), "user_id": ctx.user_id},
        turn.get("posting_id"),
        turn.get("read"),
    )
    if not (material["attachments"] or material.get("documentId") or args.experience_in_message):
        material["attachments"] = await uploaded_resume(ctx.db, ctx.user_id)
    stamped = await resolve_uploaded_source(ctx.db, {"user_id": ctx.user_id, "inputs": material})
    return stamped.get("inputs") or material


async def _start_document(ctx: ToolContext, args: StartDocumentArgs) -> dict:
    saved = _resume_saved(await _resume_row(ctx))
    # The agent speaks once after a flow ends; the turn's old request must not restart it
    # and wipe the result.
    finished = saved.get("job_id")
    if saved.get("status") == "done" and finished and finished == ctx.usage_job_id:
        return {
            "done": True,
            "note": "이 턴에 서류 작성을 끝냈어요. 사용자가 새 서류를 요청할 때만 다시 시작해요.",
        }
    if saved.get("status") == "active":
        choice = {
            "type": "choice",
            "id": start_document_choice_id(ctx.conversation_id, ctx.job_id),
            "kind": "RESUME_GATE",
            "gate": "start_document",
            "title": "이어서 작성할까요?",
            "options": [
                {"id": "continue", "label": "이어서 작성하기"},
                {"id": "cancel", "label": "새로 시작하기"},
            ],
        }
        for line in _draft_offer(saved):
            emit({"token": line})
        await insert_chat_approval(ctx.db, ctx.user_id, ctx.conversation_id, choice, None)
        await ctx.db.q().execute(
            "UPDATE approvals SET tool_args = $2::jsonb WHERE id = $1",
            UUID(choice["id"]),
            {"gate": choice["gate"]},
        )
        waiting(choice["id"], "answer")
        emit(choice)
        return {"choice": choice}
    material = await _turn_start(ctx, args)
    if (not args.experience_in_message and not any(material.get(key) for key in _TURN_MATERIAL)
            and await _nothing_to_start_from(ctx)):
        return {"error": "NOTHING_TO_START_FROM", "note": _NOTHING_NOTE}
    state: dict[str, Any] = {"status": "active", "phase": "mode_select"}
    if any(material.get(key) for key in (*_TURN_MATERIAL, "document_language")):
        state["inputs"] = material
    if args.targets:
        state["output_targets"] = [item for item in _DOCUMENT_TARGETS if item in args.targets]
    if args.experience_in_message:
        from app.harness.personal.resume.posting_input import merge_inputs

        state["inputs"] = merge_inputs(state.get("inputs") or {}, {"text": ctx.user_text})
    await drop_flow_notes(ctx.db, ctx.conversation_id)
    await ctx.db.q().execute(
        "UPDATE conversations SET resume_state = $2::jsonb WHERE id = $1",
        ctx.conversation_id,
        json.dumps(state, ensure_ascii=False),
    )
    return enter_flow("resume_flow", resume=state)


_APPLICATION_FOR_STAGE = "SELECT revision, notes FROM applications WHERE id = $1 AND user_id = $2"


async def _update_stage(ctx: ToolContext, args: StageArgs) -> dict:
    if ctx.db is None:
        raise CoreError(503, "UNAVAILABLE", "no database")
    row = await ctx.db.q().fetchrow(_APPLICATION_FOR_STAGE, args.application_id, ctx.user_id)
    if row is None:
        raise CoreError(404, "NOT_FOUND", "resource not found")
    body = {"stage": args.stage, "expectedRevision": int(_cell(row, "revision"))}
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


async def _list_applications(ctx: ToolContext, _args: EmptyArgs) -> dict:
    svc = _svc()
    application_svc = getattr(svc, "application_svc", None) if svc else None
    if application_svc is None:
        return {"items": []}
    page = await application_svc.list(UUID(ctx.user_id), None, "", PageRequest())
    return {"items": to_jsonable(page.items)}


def _user_id(ctx: ToolContext):
    try:
        return UUID(ctx.user_id)
    except ValueError:
        return None


async def _list_bookmarks(ctx: ToolContext, _args: EmptyArgs) -> dict:
    return await ctx.core.call(
        "GET", "/api/v1/me/bookmarks", user_id=ctx.user_id, company_id=ctx.company_id,
    )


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


def _with_due_text(task: Any) -> Any:
    """For the model only: tasks.py's own result also goes to the app."""
    if not isinstance(task, dict) or not task.get("due_at"):
        return task
    said = due_text(task["due_at"], datetime.now(UTC))
    return task if said is None else {**task, "due_text": said}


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


async def _get_fit_score(ctx: ToolContext, args: FitArgs) -> dict:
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


async def _prepare_interview(ctx: ToolContext, args: PrepareArgs) -> dict:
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


async def _find_matching_postings(ctx: ToolContext, args: MatchArgs) -> dict:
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


async def _search_postings(ctx: ToolContext, args: SearchPostings) -> dict:
    """Core matches q as one substring; a phrase with no hit is retried word by word."""
    async def search(q: str) -> dict:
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


async def _search_career(ctx: ToolContext, args: CareerQuery) -> dict:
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


_GUIDES = Path(__file__).resolve().parents[1] / "guides"

_APPLY_STEP = ("5. 지원하기 전에 list_applications로 지금 상태를 확인해요. "
               "지원은 apply_to_posting으로 하고 항상 사용자 승인을 받아요.")
_APPLY_STEP_WEB = ("5. 지원을 물으면 list_applications로 지금 상태를 확인해요. "
                   "apply_link로 공고 링크를 주고, 지원은 사용자가 웹에서 직접 해요.")
_APPLY_DOCUMENTS_SENTENCE = " 그 공고에 지원할 때는 공고용 사본을 document_ids로 넣어요."
GUIDE_TOOLS_LINE = re.compile(r"\A<!-- tools: ([^>]*) -->\n")


def guide_tools(text: str) -> frozenset[str]:
    """Write tools a guide declares on its first line."""
    match = GUIDE_TOOLS_LINE.match(text)
    if match is None:
        return frozenset()
    return frozenset(name.strip() for name in match.group(1).split(",") if name.strip())


async def _read_guide(ctx: ToolContext, args: ReadGuideArgs) -> dict[str, Any]:
    """A-29: long procedures live in guides/.

    A second read of the same text in one thread is a one-line reference.
    """
    if args.name == "site_apply" and site_writes_off():
        return {"error": "NOT_FOUND"}
    try:
        text = (_GUIDES / f"{args.name}.md").read_text(encoding="utf-8")
    except OSError:
        return {"error": "NOT_FOUND"}
    if args.name == "job_search" and apply_on_web_only():
        # apply_link only reads, so no tool is declared.
        text = GUIDE_TOOLS_LINE.sub("", text, count=1).replace(_APPLY_STEP, _APPLY_STEP_WEB)
    if args.name == "documents" and apply_on_web_only():
        text = text.replace(_APPLY_DOCUMENTS_SENTENCE, "")
    tools = sorted(guide_tools(text))
    text = GUIDE_TOOLS_LINE.sub("", text, count=1)
    digest = hashlib.sha256(text.encode("utf-8")).hexdigest()[:12]
    if (args.name, digest) in ctx.read_guides:
        return {
            "name": args.name,
            "reference": (
                f"이 대화에서 이미 {args.name} 안내서를 읽었어요. 앞서 읽은 순서를 따라요."
            ),
            "tools": tools,
            "hash": digest,
        }
    return {"name": args.name, "text": text, "tools": tools, "hash": digest}


async def _recall_result(ctx: ToolContext, args: RecallResultArgs) -> dict[str, Any]:
    """B-36: page the full result that shorten_tool_results replaced."""
    from app.harness.memory import recall_tool_result

    text = ctx.original_results.get(args.call_id)
    if text is not None:
        return {"call_id": args.call_id, **page_text(text, args.offset, args.limit)}
    found = recall_tool_result(args.call_id, args.offset, args.limit)
    if found is None:
        return {
            "error": "NOT_FOUND",
            "note": "줄이기 전 원문이 이 대화에 없어요. 읽기 도구를 다시 불러 주세요.",
        }
    return found


async def _read_page(ctx: ToolContext, args: PageArgs) -> dict:
    """A URL the user gave is followed wherever it leads, a short link included. A page read on
    an approval or a site grant stays on that host: a redirect elsewhere is a new decision for the
    model."""
    host = site_host(args.url)
    if ctx.supplied is not None:
        supplied = ctx.supplied
    else:
        supplied = await user_supplied(ctx.db, ctx.conversation_id, ctx.user_id, args.url)
    same_site = None if supplied else lambda hop: site_host(hop) == host
    try:
        page = await fetch_page(args.url, allow_hop=same_site)
    except LeftSite as left:
        return {"error": "REDIRECTED", "to": left.to}
    except Exception:
        await _mark_link_check(ctx, args.url, False)
        raise
    await _mark_link_check(ctx, args.url, True)
    result = {"url": page.url, "text": page.text}
    if reason := getattr(page, "reason", ""):
        result["reason"] = reason
    return result


async def _mark_link_check(ctx: ToolContext, url: str, ok: bool) -> None:
    """The only writer of a saved link's 마지막 확인. There is no link-check job."""
    await ctx.db.q().execute(
        "UPDATE user_links SET last_checked_at = now(), last_check_ok = $3 "
        "WHERE user_id = $1 AND url = $2 AND deleted_at IS NULL",
        UUID(ctx.user_id), url, ok)


_SOURCE_SECONDS = 20
_READ_SECONDS = 60
_SOURCE_CAP = 12000
_RAW_CAP = 4000
_FINDINGS_PER_SOURCE = 8
_READER = """너는 자료 하나만 읽는 하위 에이전트다.
brief.text는 brief.source에서 읽은 원문이다. brief.question에 답하는 데 필요한 내용만 이 원문에서 찾는다.
원문에 없는 내용은 쓰지 않는다. JSON 하나로 답한다:
{"findings": [{"quote": 원문에서 그대로 복사한 한 줄, "claim": 그 줄이 말하는 것 한 문장}]}
관련 내용이 없으면 빈 배열."""


async def _open_source(ctx: ToolContext, url: str) -> tuple[dict | None, dict | None]:
    """(source, unread): a URL read_page would open without a card is read here; any other comes back
    as NEEDS_READ_PAGE, so the model calls read_page and the user sees the usual card."""
    try:
        PageArgs(url=url)
    except ValueError:
        return None, {"url": url, "error": "INVALID_URL"}
    supplied = await user_supplied(ctx.db, ctx.conversation_id, ctx.user_id, url)
    # A granted host is opened without a card when read_page would open it without one.
    if not supplied and (_dictated(url, ctx.exposure, "", True)
                         or not await site_granted(ctx.db, ctx.conversation_id, url)):
        return None, {"url": url, "error": "NEEDS_READ_PAGE"}
    page = await _read_page(replace(ctx, supplied=supplied), PageArgs(url=url))
    if "error" in page:
        return None, {"url": url, **page}
    return {"source": url, "text": str(page.get("text") or "")[:_SOURCE_CAP]}, None


async def _open_document(ctx: ToolContext, document_id: UUID) -> tuple[dict | None, dict | None]:
    lines = await _document_lines(ctx, document_id)
    if lines is None:
        found = await read_source_text(ctx.db, ctx.user_id, document_id)
        if found is None:
            return None, {"documentId": str(document_id), "error": "NOT_FOUND"}
        if found.get("error"):
            return None, {"documentId": str(document_id), "error": found["error"]}
        return {
            "source": f"source:{document_id}",
            "text": str(found.get("text") or "")[:_SOURCE_CAP],
        }, None
    return {"source": f"document:{document_id}", "text": "\n".join(lines)[:_SOURCE_CAP]}, None


async def _timed_open(opening, label: dict) -> tuple[dict | None, dict | None]:
    try:
        async with asyncio.timeout(_SOURCE_SECONDS):
            return await opening
    except TimeoutError:
        return None, {**label, "error": "TIMEOUT"}
    except Exception as exc:
        logging.getLogger(__name__).warning("source not read: %s", type(exc).__name__)
        return None, {**label, "error": "TOOL_FAILED"}


async def _read_sources(ctx: ToolContext, args: SourcesArgs) -> dict:
    """Mechanical first: every source is opened at once. Then one light reader per source, all at once;
    code keeps a finding only when its quote is in that source. Raw text never reaches the main model,
    unless there is no light tier."""
    opened = await asyncio.gather(
        *(_timed_open(_open_source(ctx, url), {"url": url}) for url in dict.fromkeys(args.urls)),
        *(_timed_open(_open_document(ctx, doc), {"documentId": str(doc)})
          for doc in dict.fromkeys(args.document_ids)))
    sources = [source for source, _ in opened if source and source["text"].strip()]
    unread = [miss for _, miss in opened if miss]
    unread += [{"source": source["source"], "error": "EMPTY"}
               for source, _ in opened if source and not source["text"].strip()]
    light = light_model(turn_model.get())
    if light is None:
        return {"sources": [{**item, "text": item["text"][:_RAW_CAP]} for item in sources], "unread": unread}
    if not sources:
        return {"findings": [], "late": [], "unread": unread}

    def reader(item: dict):
        return lambda: single_call(light, _READER, {"question": args.question, **item})

    tasks = [Task(f"source_{index}", reader(item), seconds=_READ_SECONDS) for index, item in enumerate(sources)]
    staged = await run_stage(tasks)
    # Ids are per call: nothing reads them after this result, so nothing is stored.
    notes = empty_notes()
    findings, late = [], []
    for task, item in zip(tasks, sources, strict=True):
        if task.name in staged["late"]:
            late.append(item["source"])
            continue
        if task.name in staged["failed"]:
            unread.append({"source": item["source"], "error": "READ_FAILED"})
            continue
        corpus = Corpus({item["source"]: item["text"]})
        found = staged["out"][task.name].get("findings") or []
        found = found if isinstance(found, list) else []
        for raw in [entry for entry in found if isinstance(entry, dict)][:_FINDINGS_PER_SOURCE]:
            quote, claim = str(raw.get("quote") or ""), str(raw.get("claim") or "")
            if not claim.strip() or not corpus.verified(item["source"], quote):
                continue
            evidence = add_evidence(notes, "source", item["source"], quote, claim, text=item["text"])
            findings.append({key: evidence[key] for key in ("id", "source", "claim", "quote")})
    return {"findings": findings, "late": late, "unread": unread}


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
    run: Callable[..., Awaitable[dict[str, Any]]],
    summary: str,
    approval_kind: str = "TOOL_ACTION",
) -> ToolSpec:
    return ToolSpec(name, tier, model, run, lambda _args: summary, approval_kind)


# What a write's card is called on the status line while it waits, "{label} · 확인을 기다리는 중".
# 지원하기 and 이력서 수정 are drawn on boards ChatPh6Apply and ChatApprove.
CARD_LABEL = {
    "open_code_session": "Code에 보내기",
    "site_open": "사이트 열기",
    "site_click": "사이트에서 누르기",
    "site_type": "사이트에 입력",
    "site_select": "사이트에서 선택",
    "site_upload": "사이트에 파일 올리기",
    "site_submit": "사이트에서 제출",
    "site_fill_secret": "저장한 정보 넣기",
    "site_close": "사이트 닫기",
    "fill_form": "사이트 양식 채우기",
    "submit_form": "사이트에서 제출",
    "bookmark_posting": "공고 저장",
    "unbookmark_posting": "공고 저장 취소",
    "create_calendar_event": "일정 추가",
    "create_google_event": "Google 캘린더에 일정 추가",
    "update_calendar_event": "일정 수정",
    "edit_document": "이력서 수정",
    "start_document": "서류 작성",
    "prepare_interview": "면접 준비",
    "remember": "기억하기",
    "forget_memory": "기억 지우기",
    "write_memory_topic": "주제 메모 저장",
    "upsert_task": "할 일 저장",
    "apply_to_posting": "지원하기",
    "update_application_stage": "지원 단계 변경",
    "accept_offer": "제안 수락",
    "decline_offer": "제안 거절",
    "send_offer_message": "제안 답장",
    "send_offer": "커피챗 제안",
    "create_post": "글 올리기",
    "create_comment": "댓글 남기기",
    "follow_user": "팔로우하기",
    "update_my_profile": "프로필 수정",
    "delete_calendar_event": "일정 삭제",
    "watch_calendar": "캘린더 변경 알림",
    "propose_followup": "확인 예약",
}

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
    _spec("list_worker_notes", Tier.READ, RecentOutcomesArgs, _list_worker_notes,
          "워커 노트를 봐요"),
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
