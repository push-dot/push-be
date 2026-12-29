"""The arguments of the personal tools."""
from __future__ import annotations

from datetime import datetime
from typing import Any, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from pydantic.alias_generators import to_camel

from app.domain.validators import validate_https_url
from app.harness.personal.memories import LIMITS
from app.harness.tools import OptionalId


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
    experience_quotes: list[str] = Field(
        default_factory=list,
        description="사용자가 앞선 메시지에 적은 자기 경력이나 경험. "
                    "이번 서류의 재료인 문장만 고치지 않고 그대로 옮겨요. "
                    "일정, 부탁, 다른 이야기는 넣지 않아요. 이번 메시지의 글은 넣지 않아요.")
    source_ids: list[UUID] = Field(
        default_factory=list,
        description="사용자가 자료로 고른 보관함 파일의 id. list_documents나 CHOOSE_FILE이 준 id만 넣어요. "
                    "사용자가 파일을 말하지 않았으면 비워요.")

    # A model mistake drops the value instead of failing the call.
    @field_validator("targets", mode="before")
    @classmethod
    def _known(cls, value: Any) -> list[str]:
        items = value if isinstance(value, list) else [value]
        return [item for item in items if item in _DOCUMENT_TARGETS]

    @field_validator("source_ids", mode="before")
    @classmethod
    def _ids(cls, value: Any) -> list[UUID]:
        found: list[UUID] = []
        for item in value if isinstance(value, list) else [value]:
            try:
                found.append(UUID(str(item)))
            except ValueError:
                continue
        return found

    @field_validator("experience_in_message", mode="before")
    @classmethod
    def _flag(cls, value: Any) -> bool:
        return value is True or str(value).strip().lower() == "true"

    @field_validator("experience_quotes", mode="before")
    @classmethod
    def _quotes(cls, value: Any) -> list[str]:
        if not isinstance(value, list) or any(not isinstance(item, str) for item in value):
            return []
        return value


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
                    "없으면 이번 주 월요일 0시(사용자의 시간대)")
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


# APPLIED is left out on purpose: core only reaches it through submissions.
Stage = Literal[
    "DISCOVERED", "PREPARING", "READY", "SCREENING", "INTERVIEW", "OFFER",
    "ACCEPTED", "REJECTED", "WITHDRAWN",
]


class StageArgs(_Camel):
    application_id: UUID
    stage: Stage
    note: str | None = Field(default=None, max_length=500)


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
        description="하루만 정하고 시각이 없으면 그 날 23:59(사용자의 시간대)로 넣어요. "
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
