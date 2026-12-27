"""Schedule a chat Workflow. Only the core worker may call this.

The path is outside ``/api/v1``, so the public auth middleware does not
run. ``workers_dev`` is off, and the gateway refuses ``/internal`` before
it can be proxied. The header is a second check for a request that
reaches this worker through the service binding.
"""

from __future__ import annotations

import logging
from typing import Literal
from uuid import UUID

import httpx
from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, ValidationError

from app.api.deps import data
from app.api.errors import error_body, request_id_of
from app.embedding.check import CHECKS
from app.ingest.docx_check import check_docx
from app.ingest.pdf_check import check_pdf
from app.ingest.picture_paint import masked_picture
from app.ingest.picture_reader import picture_reader_on, read_pictures
from app.jobs import schedule_chat_job

logger = logging.getLogger(__name__)

router = APIRouter()


class ScheduleReq(BaseModel):
    job_id: UUID = Field(alias="jobId")


class MailMessageReq(BaseModel):
    id: str = Field(min_length=1, max_length=200)
    sender: str = Field(default="", max_length=320)
    subject: str = Field(default="", max_length=500)
    snippet: str = Field(default="", max_length=1000)


class MailClassifyReq(BaseModel):
    user_id: UUID = Field(alias="userId")
    messages: list[MailMessageReq] = Field(default_factory=list, max_length=50)


class EventReq(BaseModel):
    id: str = Field(min_length=1, max_length=200)
    service: str = Field(default="", max_length=40)
    event_type: str = Field(default="", max_length=40, alias="eventType")
    title: str = Field(default="", max_length=300)
    snippet: str = Field(default="", max_length=500)
    sender: str = Field(default="", max_length=320)


class EventClassifyReq(BaseModel):
    user_id: UUID = Field(alias="userId")
    events: list[EventReq] = Field(default_factory=list, max_length=50)


class ProviderCheckReq(BaseModel):
    scenario: Literal["embedding", "rerank"]


@router.post("/internal/chat/schedule")
async def schedule_chat(request: Request) -> JSONResponse:
    rid = request_id_of(request)
    if request.headers.get("x-push-internal") != "1":
        return JSONResponse(
            status_code=404,
            content=error_body("NOT_FOUND", "resource not found", rid))
    try:
        req = ScheduleReq.model_validate_json(await request.body())
    except ValidationError:
        return JSONResponse(
            status_code=400,
            content=error_body("VALIDATION_ERROR", "invalid request body", rid))
    await schedule_chat_job(str(req.job_id))
    return data(200, {"scheduled": True})


@router.post("/internal/memory/tidy")
async def memory_tidy(request: Request) -> JSONResponse:
    """Nightly memory tidy for due users. Core's daily cron calls this with the gateway secret."""
    if request.headers.get("x-push-internal") != "1":
        return JSONResponse(
            status_code=404,
            content=error_body("NOT_FOUND", "resource not found", request_id_of(request)))
    from app.harness.personal.memory_tidy import managed_propose_factory, run_due

    deps = request.app.state.deps
    factory = managed_propose_factory(getattr(deps.ai, "gate", None))
    if factory is None:
        return data(200, {"status": "unavailable", "users": 0})
    result = await run_due(request.app.state.db, propose_factory=factory)
    return data(200, result)


@router.post("/internal/mail/classify")
async def classify_mail(request: Request) -> JSONResponse:
    """Light-model classification for the ambiguous Gmail messages of one sync (X-01)."""
    if request.headers.get("x-push-internal") != "1":
        return JSONResponse(
            status_code=404,
            content=error_body("NOT_FOUND", "resource not found", request_id_of(request)))
    try:
        req = MailClassifyReq.model_validate_json(await request.body())
    except ValidationError:
        return JSONResponse(
            status_code=400,
            content=error_body("VALIDATION_ERROR", "invalid request body", request_id_of(request)))
    from app.harness.personal.mail_classify import classify_messages

    deps = request.app.state.deps
    messages = [message.model_dump() for message in req.messages]
    categories = await classify_messages(deps, str(req.user_id), messages)
    if categories is None:
        return JSONResponse(
            status_code=503,
            content=error_body("NOT_CONFIGURED", "mail classification is not configured",
                               request_id_of(request)))
    return data(200, {"categories": categories})


@router.post("/internal/pdf/check")
async def check_uploaded_pdf(request: Request) -> JSONResponse:
    """The body is the PDF. Nothing is stored and nothing leaves the server."""
    if request.headers.get("x-push-internal") != "1":
        return JSONResponse(
            status_code=404,
            content=error_body("NOT_FOUND", "resource not found", request_id_of(request)))
    return data(200, await check_pdf(await request.body()))


@router.post("/internal/docx/check")
async def check_uploaded_docx(request: Request) -> JSONResponse:
    """The body is the DOCX. Nothing is stored and nothing leaves the server."""
    if request.headers.get("x-push-internal") != "1":
        return JSONResponse(
            status_code=404,
            content=error_body("NOT_FOUND", "resource not found", request_id_of(request)))
    return data(200, await check_docx(await request.body()))


@router.post("/internal/image/check")
async def check_uploaded_image(request: Request) -> JSONResponse:
    """The body is one picture that others will see. Nothing is stored and nothing leaves the server."""
    if request.headers.get("x-push-internal") != "1":
        return JSONResponse(
            status_code=404,
            content=error_body("NOT_FOUND", "resource not found", request_id_of(request)))
    reads = await read_pictures([await request.body()]) if picture_reader_on() else None
    if reads is None:
        return JSONResponse(
            status_code=503,
            content=error_body("UPSTREAM_ERROR", "the picture was not checked", request_id_of(request)))
    read = reads[0]
    state = "UNREADABLE" if not read.ok else "NUMBER" if read.holds_number else "CLEAN"
    return data(200, {"state": state, "kinds": list(read.kinds)})


@router.post("/internal/image/mask")
async def mask_attached_image(request: Request) -> JSONResponse:
    """The body is one picture of a Code message. A number in it is painted over and the result read once more."""
    if request.headers.get("x-push-internal") != "1":
        return JSONResponse(
            status_code=404,
            content=error_body("NOT_FOUND", "resource not found", request_id_of(request)))
    found = await masked_picture(await request.body()) if picture_reader_on() else None
    if found is None:
        return JSONResponse(
            status_code=503,
            content=error_body("UPSTREAM_ERROR", "the picture was not checked", request_id_of(request)))
    return data(200, found)


@router.post("/internal/events/classify")
async def classify_external_events(request: Request) -> JSONResponse:
    """F-10: light-model wake decisions for external events that passed the first filter."""
    if request.headers.get("x-push-internal") != "1":
        return JSONResponse(
            status_code=404,
            content=error_body("NOT_FOUND", "resource not found", request_id_of(request)))
    try:
        req = EventClassifyReq.model_validate_json(await request.body())
    except ValidationError:
        return JSONResponse(
            status_code=400,
            content=error_body("VALIDATION_ERROR", "invalid request body", request_id_of(request)))
    from app.harness.personal.event_classify import classify_events

    deps = request.app.state.deps
    events = [event.model_dump(by_alias=True) for event in req.events]
    decisions = await classify_events(deps, str(req.user_id), events)
    if decisions is None:
        return JSONResponse(
            status_code=503,
            content=error_body("NOT_CONFIGURED", "event classification is not configured",
                               request_id_of(request)))
    return data(200, {"decisions": decisions})


@router.post("/internal/providers/check")
async def check_provider(request: Request) -> JSONResponse:
    """One live embedding or rerank call on fixed texts, for the daily provider check workflow."""
    if request.headers.get("x-push-internal") != "1":
        return JSONResponse(
            status_code=404,
            content=error_body("NOT_FOUND", "resource not found", request_id_of(request)))
    try:
        req = ProviderCheckReq.model_validate_json(await request.body())
    except ValidationError:
        return JSONResponse(
            status_code=400,
            content=error_body("VALIDATION_ERROR", "invalid request body", request_id_of(request)))
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            await CHECKS[req.scenario](client)
    except Exception as err:
        logger.warning("provider check failed: %s %s", req.scenario, type(err).__name__)
        return JSONResponse(
            status_code=502,
            content=error_body("UPSTREAM_ERROR", "provider check failed", request_id_of(request)))
    return data(200, {"scenario": req.scenario, "ok": True})
