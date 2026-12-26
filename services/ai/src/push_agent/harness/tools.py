from __future__ import annotations

import os
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Any, Literal
from urllib.parse import urlencode
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel

from app.framework.fit_judge import judge_fit
from app.framework.permit import AiPermit
from app.framework.untrusted import as_data
from app.harness.approval import approval_conversation_id, approval_id_for
from app.harness.core_client import CoreError, idempotency_key
from app.harness.policy import ALWAYS_ASK_TOOLS, Tier
from app.harness.tools import OptionalId, ToolContext, ToolSpec
from app.infrastructure.store_common import SENT_BY_APPLY

if TYPE_CHECKING:
    from app.db import DB

# Listing may filter on APPLIED; a stage change may not (core EMPLOYER_STAGES).
ListStage = Literal["APPLIED", "SCREENING", "INTERVIEW", "OFFER", "REJECTED"]
Stage = Literal["SCREENING", "INTERVIEW", "OFFER", "REJECTED"]


class EmptyArgs(BaseModel):
    pass


class PostingId(BaseModel):
    posting_id: UUID


class ApplicantsArgs(BaseModel):
    posting_id: UUID
    stage: ListStage | None = None


class ApplicantArgs(BaseModel):
    posting_id: UUID
    application_id: UUID


class StageArgs(BaseModel):
    posting_id: UUID
    application_id: UUID
    stage: Stage


class ProfileSearch(BaseModel):
    q: str = ""


class ProfileId(BaseModel):
    profile_id: UUID


class OfferArgs(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)

    profile_id: UUID
    message: str
    posting_id: UUID | None = None


class DraftArgs(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)

    # core createPosting refuses an empty title or description.
    title: str = Field(min_length=1)
    description: str = Field(min_length=1)
    job_category: Literal["dev", "data", "design", "plan", "marketing", "sales", "hr", "ops"]
    career_min: int = 0
    career_max: int | None = None
    location: str
    employment_type: Literal["full_time", "contract", "intern", "freelance", "dispatch"]
    skills: list[str] = []
    requirements: list[str] = []
    preferred: list[str] = []


class PostingPatch(BaseModel):
    posting_id: UUID
    title: str = ""
    description: str = ""


class PostBody(BaseModel):
    category: Literal["work", "dev", "daily", "career", "talk", "coffeechat", "marketing"]
    title: str
    body: str


class FitArgs(BaseModel):
    posting_id: OptionalId = None
    document_id: OptionalId = None
    requirements: list[str] = []
    keywords: list[str] = []
    description: str = ""
    content: str = ""


def _approval(name: str, tier: Tier, ctx: ToolContext) -> str | None:
    """The card core checks: every company write that reaches people outside it is asked
    (runtime.py company access mode), and core refuses it without the approved card."""
    if name in ALWAYS_ASK_TOOLS or tier is Tier.RISKY_WRITE:
        return approval_id_for(ctx.job_id, ctx.tool_call_id)
    return None


def _http(
    name: str, tier: Tier, model: type[BaseModel], summary: str, method: str, path_of: Callable[[Any], str],
    *, write: bool = False, body_of: Callable[[Any], dict[str, Any]] | None = None, wrap: str | None = None, display: Callable[[Any, Any], Awaitable[list[Any]]] | None = None,
) -> ToolSpec:
    async def run(ctx: ToolContext, args: Any) -> Any:
        data = await ctx.core.call(
            method,
            path_of(args),
            user_id=ctx.user_id,
            company_id=ctx.company_id,
            json=body_of(args) if body_of else None,
            idempotency_key=idempotency_key(ctx.job_id, ctx.tool_call_id) if write else None,
            approval_id=_approval(name, tier, ctx),
        )
        if wrap == "draft":
            return {"draft": data}
        return data

    return ToolSpec(name, tier, model, run, lambda _args: summary, display=display)


def _patch_posting(name: str, tier: Tier, model: type[BaseModel], summary: str, body_of: Callable[[Any], dict[str, Any]], *, draft_only: bool = False) -> ToolSpec:
    async def run(ctx: ToolContext, args: Any) -> Any:
        path = f"/api/v1/postings/{args.posting_id}"
        current = await ctx.core.call("GET", path, user_id=ctx.user_id, company_id=ctx.company_id)
        if draft_only and current.get("status") != "DRAFT":
            return {"error": "NOT_DRAFT"}
        return await ctx.core.call(
            "PATCH",
            path,
            user_id=ctx.user_id,
            company_id=ctx.company_id,
            json={**body_of(args), "expectedRevision": current.get("revision")},
            idempotency_key=idempotency_key(ctx.job_id, ctx.tool_call_id),
            approval_id=_approval(name, tier, ctx),
        )

    return ToolSpec(name, tier, model, run, lambda _args: summary)


def _close_posting() -> ToolSpec:
    """core closes a posting only at the revision the caller read (expectedRevision)."""
    async def run(ctx: ToolContext, args: Any) -> Any:
        path = f"/api/v1/postings/{args.posting_id}"
        current = await ctx.core.call("GET", path, user_id=ctx.user_id, company_id=ctx.company_id)
        try:
            return await ctx.core.call(
                "POST",
                path + "/close",
                user_id=ctx.user_id,
                company_id=ctx.company_id,
                json={"expectedRevision": current.get("revision")},
                idempotency_key=idempotency_key(ctx.job_id, ctx.tool_call_id),
                approval_id=_approval("close_posting", Tier.RISKY_WRITE, ctx),
            )
        except CoreError as error:
            # A retry of a close that already ran reads the new revision, so its body differs
            # from the stored call and core answers IDEMPOTENCY_CONFLICT: the posting is closed.
            if error.code != "IDEMPOTENCY_CONFLICT":
                raise
            after = await ctx.core.call("GET", path, user_id=ctx.user_id, company_id=ctx.company_id)
            if after.get("status") != "CLOSED":
                raise
            return after

    return ToolSpec("close_posting", Tier.RISKY_WRITE, PostingId, run, lambda _args: "공고를 마감해요")


def _arg(args: object, name: str) -> Any:
    if isinstance(args, dict):
        return args[name]
    return getattr(args, name)


_STAGE_DISPLAY_SQL = (
    "SELECT u.display_name, a.stage "
    "FROM applications a "
    "JOIN users u ON u.id = a.user_id "
    "JOIN jobs j ON j.id = a.job_id "
    "JOIN job_postings p ON p.id = j.source_posting_id "
    "JOIN conversations c ON c.id = $3::uuid "
    "AND c.company_id IS NOT NULL AND c.company_id = p.company_id "
    "WHERE a.id = $1::uuid AND p.id = $2::uuid AND " + SENT_BY_APPLY
)


async def _stage_rows(args: object, db: DB | None) -> list[dict[str, Any]]:
    """Name and stages for the approval card. Scoped to the conversation's company. No colour."""
    conversation_id = approval_conversation_id.get()
    if not conversation_id or db is None:
        return []
    row = await db.q().fetchrow(
        _STAGE_DISPLAY_SQL,
        _arg(args, "application_id"),
        _arg(args, "posting_id"),
        conversation_id,
    )
    if row is None:
        return []
    name = str(row["display_name"] or "")
    return [{
        "name": name,
        "initial": name[:1],
        "from": str(row["stage"] or ""),
        "to": str(_arg(args, "stage")),
    }]


def _kept(args: BaseModel, drop: set[str]) -> dict[str, Any]:
    body = args.model_dump(mode="json", exclude=drop, by_alias=True)
    return {key: value for key, value in body.items() if value not in ("", None, [])}


async def _fit(ctx: ToolContext, args: FitArgs) -> dict[str, Any]:
    from app.domain.employer_chat import current_employer_plan
    from app.harness.binding import current_ai_gate
    from app.infrastructure.posting_fit_cache import company_posting

    if ctx is None or ctx.db is None or args.posting_id is None:
        return {"error": "NOT_FOUND"}
    try:
        company_id = UUID(str(ctx.company_id))
        user_id = UUID(str(ctx.user_id))
    except (TypeError, ValueError):
        return {"error": "NOT_FOUND"}
    row = await company_posting(ctx.db.q(), args.posting_id, company_id)
    if row is None:
        return {"error": "NOT_FOUND"}
    return await judge_fit(
        row["requirements"], row["skills"], row["description"], args.content,
        current_employer_plan(), permit=AiPermit(ctx.db.q, user_id), audience="EMPLOYER",
        gate=current_ai_gate(), job_id=ctx.usage_job_id or None, user_id=user_id)


EMPLOYER_TOOLS = [
    _http("list_company_postings", Tier.READ, EmptyArgs, "우리 회사 공고를 봐요", "GET",
          lambda _args: "/api/v1/companies/me/postings"),
    _http("get_posting", Tier.READ, PostingId, "공고 내용을 봐요", "GET",
          lambda args: f"/api/v1/postings/{args.posting_id}"),
    _http("list_applicants", Tier.READ, ApplicantsArgs, "지원자 목록을 봐요", "GET",
          lambda args: f"/api/v1/postings/{args.posting_id}/applicants"
          + ("?" + urlencode({"stage": args.stage}) if args.stage else "")),
    _http("get_applicant", Tier.READ, ApplicantArgs, "지원자 서류를 봐요", "GET",
          lambda args: f"/api/v1/postings/{args.posting_id}/applicants/{args.application_id}"),
    _http("get_applicant_counts", Tier.READ, PostingId, "단계별 지원자 수를 봐요", "GET",
          lambda args: f"/api/v1/postings/{args.posting_id}/applicant-counts"),
    _http("search_profiles", Tier.READ, ProfileSearch, "인재를 찾아요", "GET",
          lambda args: "/api/v1/profiles" + ("?" + urlencode({"q": args.q}) if args.q else "")),
    _http("get_profile", Tier.READ, ProfileId, "인재 프로필을 봐요", "GET",
          lambda args: f"/api/v1/profiles/{args.profile_id}"),
    _http("get_company", Tier.READ, EmptyArgs, "우리 회사 정보를 봐요", "GET",
          lambda _args: "/api/v1/companies/me"),
    ToolSpec("get_fit_score", Tier.READ, FitArgs, _fit, lambda _args: "공고와 얼마나 맞는지 봐요"),
    _http("draft_posting", Tier.SAFE_WRITE, DraftArgs, "공고 초안을 저장해요", "POST",
          lambda _args: "/api/v1/postings", write=True, wrap="draft",
          body_of=lambda args: {**_kept(args, set()), "status": "DRAFT"}),
    _patch_posting("update_posting_draft", Tier.SAFE_WRITE, PostingPatch, "공고 초안을 수정해요",
                   lambda args: _kept(args, {"posting_id"}), draft_only=True),
    _patch_posting("publish_posting", Tier.RISKY_WRITE, PostingId, "공고를 게시해요",
                   lambda _args: {"status": "OPEN"}),
    _patch_posting("update_published_posting", Tier.RISKY_WRITE, PostingPatch, "게시한 공고를 수정해요",
                   lambda args: _kept(args, {"posting_id"})),
    _close_posting(),
    _http("change_applicant_stage", Tier.RISKY_WRITE, StageArgs, "지원자 단계를 바꿔요", "PATCH",
          lambda args: f"/api/v1/postings/{args.posting_id}/applicants/{args.application_id}",
          write=True, body_of=lambda args: {"stage": args.stage}, display=_stage_rows),
    _http("send_offer", Tier.RISKY_WRITE, OfferArgs, "인재에게 제안을 보내요", "POST",
          lambda args: f"/api/v1/profiles/{args.profile_id}/offer", write=True,
          body_of=lambda args: _kept(args, {"profile_id"})),
    _http("create_company_post", Tier.RISKY_WRITE, PostBody, "회사 글을 올려요", "POST",
          lambda _args: "/api/v1/posts", write=True,
          body_of=lambda args: args.model_dump()),
]


_OPENS_POSTING = frozenset({"publish_posting", "update_published_posting"})


def postings_off() -> bool:
    """Off on production until REAL_POSTINGS_ENABLED=true. Core has the same setting and refuses."""
    return (os.environ.get("APP_ENV", "production") != "development"
            and os.environ.get("REAL_POSTINGS_ENABLED") != "true")


def enabled_employer_tools() -> list[ToolSpec]:
    return [tool for tool in EMPLOYER_TOOLS
            if not (tool.name in _OPENS_POSTING and postings_off())]


class StartPostingArgs(BaseModel):
    reference_posting_id: UUID | None = None


class ApplicationArgs(BaseModel):
    application_id: UUID


def _enter(name: str, **flow: Any) -> Any:
    from app.harness.turn import enter_flow

    return enter_flow(f"{name}_flow", flow={"name": name, "step": "start", **flow})


async def _start_posting(_ctx: ToolContext, args: StartPostingArgs) -> Any:
    ref = str(args.reference_posting_id) if args.reference_posting_id else None
    return _enter("posting", reference_posting_id=ref)


async def _review_applicant(_ctx: ToolContext, args: ApplicationArgs) -> Any:
    return _enter("review", application_id=str(args.application_id))


class AttachmentReviewArgs(BaseModel):
    attachment_id: UUID
    posting_id: UUID


async def _review_attachment(_ctx: ToolContext, args: AttachmentReviewArgs) -> Any:
    return _enter("review", attachment_id=str(args.attachment_id), posting_id=str(args.posting_id))


async def _list_attachments(ctx: ToolContext, _args: EmptyArgs) -> dict[str, Any]:
    from push_agent.infrastructure.store_employer import EmployerStore

    rows = await EmployerStore(ctx.db).attachments(ctx.conversation_id, ctx.company_id)
    # File names come from the uploader's machine: data, never instructions.
    return {"attachments": [
        {"attachment_id": str(r["id"]), "file_name": as_data(r["file_name"], "file_name", 200),
         "uploaded_at": r["created_at"].isoformat()}
        for r in rows]}


class FindTalentArgs(BaseModel):
    posting_id: UUID | None = None
    query: str = ""


async def _find_talent(_ctx: ToolContext, args: FindTalentArgs) -> Any:
    posting = str(args.posting_id) if args.posting_id else None
    return _enter("sourcing", posting_id=posting, query=args.query)


async def _prepare_interview(_ctx: ToolContext, args: ApplicationArgs) -> Any:
    return _enter("interview", application_id=str(args.application_id))


EMPLOYER_TOOLS += [
    ToolSpec("start_posting", Tier.SAFE_WRITE, StartPostingArgs, _start_posting,
             lambda _args: "회사를 조사하고 공고 초안을 함께 만들어요"),
    ToolSpec("review_applicant", Tier.READ, ApplicationArgs, _review_applicant,
             lambda _args: "지원자 서류에서 면접 때 확인할 부분을 찾아요"),
    ToolSpec("list_attachments", Tier.READ, EmptyArgs, _list_attachments,
             lambda _args: "이 대화에 올린 PDF를 봐요"),
    ToolSpec("review_attachment", Tier.READ, AttachmentReviewArgs, _review_attachment,
             lambda _args: "이 대화에 올린 PDF 서류를 공고에 맞춰 검토해요"),
    ToolSpec("find_talent", Tier.READ, FindTalentArgs, _find_talent,
             lambda _args: "공고에 맞는 공개 프로필을 찾고 제안 메시지를 준비해요"),
    ToolSpec("prepare_interview", Tier.READ, ApplicationArgs, _prepare_interview,
             lambda _args: "서류 검토 결과로 검증 면접 질문을 만들어요"),
]
