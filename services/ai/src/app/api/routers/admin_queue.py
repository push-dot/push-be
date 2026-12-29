from __future__ import annotations

import hmac
import logging
from collections.abc import Awaitable, Callable, Coroutine
from datetime import datetime
from typing import TYPE_CHECKING, Any
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, Response
from fastapi.routing import APIRoute

from app.queue.config import QUEUE_GROUPS
from app.queue.credits import ShortBalance, lock_busy
from app.queue.doctor import run_doctor
from app.queue.notices import (
    NoticeError,
    broadcast,
    dated,
    edited_notice,
    in_quiet_hours,
    iso_instant,
    needs_english,
    parse_notice,
    preview,
)

if TYPE_CHECKING:

    from app.queue.dispatcher import Dispatcher

logger = logging.getLogger(__name__)


def _logged_route(dispatcher: Any) -> type[APIRoute]:
    """A route class that writes every call of a known operator to the access log."""

    async def log_access(request: Request, status: int) -> None:
        operator = getattr(request.state, "operator", None)
        if operator is None:
            return
        detail = getattr(request.state, "admin_detail", None)
        try:
            db = await dispatcher.open_db()
            try:
                await db.log_admin_access(
                    operator, request.method, request.url.path, status, detail)
            finally:
                await db.close()
        except Exception:
            logger.exception("admin access log write failed")

    class AdminRoute(APIRoute):
        def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
            original = super().get_route_handler()

            async def handler(request: Request) -> Response:
                try:
                    response = await original(request)
                except Exception as err:
                    status = getattr(err, "status_code", 500)
                    if isinstance(err, RequestValidationError):
                        status = 422
                    elif not isinstance(status, int):
                        status = 500
                    await log_access(request, status)
                    raise
                await log_access(request, response.status_code)
                return response

            return handler

    return AdminRoute


def _bearer_auth(dispatcher: Any) -> Callable[[Request], None]:
    def authorized(request: Request) -> None:
        tokens = dispatcher.admin_tokens
        header = request.headers.get("authorization") or ""
        got = header[7:] if header.startswith("Bearer ") else ""
        operator = None
        for token, name in tokens.items():
            if hmac.compare_digest(got.encode(), token.encode()):
                operator = name
        if operator is None:
            raise HTTPException(status_code=401)
        request.state.operator = operator

    return authorized


async def _with_db(dispatcher: Any, fn: Callable[[Any], Awaitable[Any]]) -> Any:
    db = await dispatcher.open_db()
    try:
        return await fn(db)
    finally:
        await db.close()



def _ok(data: Any, status: int = 200) -> JSONResponse:
    return JSONResponse(status_code=status, content={"data": data})


def _invalid(field: str, message: str) -> JSONResponse:
    return JSONResponse(status_code=400, content={
        "error": {"code": "VALIDATION_ERROR", "field": field, "message": message}})


def _quiet_hours() -> JSONResponse:
    return JSONResponse(status_code=422, content={"error": {
        "code": "QUIET_HOURS",
        "message": "ads cannot be sent between 21:00 and 08:00 KST",
    }})


def _job_id(raw: str) -> UUID:
    try:
        return UUID(raw)
    except ValueError:
        raise HTTPException(status_code=404) from None


def _known(name: str) -> str:
    if name not in QUEUE_GROUPS:
        raise HTTPException(status_code=404)
    return name


async def _patch_conflict(dispatcher: Any, key: str, now: datetime) -> None:
    row = await _with_db(dispatcher, lambda db: db.notice_row(key))
    if row is not None and (row["finished_at"] is not None or row["publish_at"] <= now):
        raise HTTPException(status_code=409, detail="ALREADY_SENT")
    raise HTTPException(status_code=409, detail="REVISION_CONFLICT")


def _ops_routes(router: APIRouter, dispatcher: Any) -> None:
    @router.get("/doctor")
    async def doctor() -> JSONResponse:
        return _ok(await run_doctor(dispatcher, dispatcher.client))

    @router.post("/alerts/test")
    async def alerts_test() -> JSONResponse:
        if dispatcher.alerts is None:
            return _ok({"discord": False, "mail": False})
        return _ok(await dispatcher.alerts.send_test(dispatcher.now()))

    @router.get("/queue/stats")
    async def stats() -> JSONResponse:
        now = dispatcher.now()
        streams = {name: await dispatcher.queue.stream_stats(name, group, now)
                   for name, group in QUEUE_GROUPS.items()}

        async def read(db: Any) -> tuple[Any, Any, Any]:
            return await db.type_stats(now), await db.neon_stats(), await db.signup_stats(now)

        types, neon, signups = await _with_db(dispatcher, read)
        return _ok({"streams": streams, "types": types, "neon": neon, "signups": signups})


def _job_routes(router: APIRouter, dispatcher: Any) -> None:
    @router.get("/jobs")
    async def jobs(status: str = "DEAD", limit: int = 50) -> JSONResponse:
        return _ok(await _with_db(
            dispatcher, lambda db: db.dead_jobs(status, min(max(limit, 1), 200))))

    @router.post("/jobs/{id}/retry")
    async def retry(id: str, request: Request) -> JSONResponse:
        request.state.admin_detail = {"jobId": id}
        target = _job_id(id)
        try:
            done = await _with_db(dispatcher, lambda db: db.retry(target, dispatcher.now()))
        except ShortBalance:
            raise HTTPException(status_code=402, detail="INSUFFICIENT_CREDITS") from None
        except Exception as err:
            if not lock_busy(err):
                raise
            raise HTTPException(status_code=503, detail="BILLING_BUSY") from None
        if not done:
            raise HTTPException(status_code=409)
        await dispatcher.run_once(dispatcher.now())
        return _ok({"id": id, "status": "QUEUED"})

    @router.post("/jobs/{id}/cancel")
    async def cancel(id: str, request: Request) -> JSONResponse:
        request.state.admin_detail = {"jobId": id}
        target = _job_id(id)
        done = await _with_db(dispatcher, lambda db: db.cancel(target, dispatcher.now()))
        if not done:
            raise HTTPException(status_code=409)
        return _ok({"id": id, "status": "CANCELLED"})


def _notice_routes(router: APIRouter, dispatcher: Any) -> None:
    @router.post("/notices")
    async def notices(request: Request) -> JSONResponse:
        now = dispatcher.now()
        try:
            parsed = parse_notice(await request.json(), now)
            notice = dated(parsed, now)
        except ValueError as err:
            field = err.field if isinstance(err, NoticeError) else "body"
            return _invalid(field, str(err))
        scheduled = parsed.publish_at is not None
        request.state.admin_detail = {"key": parsed.key} if parsed.dry_run else {
            "key": parsed.key, "action": "schedule" if scheduled else "send", "revision": 1}
        if notice.kind == "ad" and not notice.dry_run and in_quiet_hours(parsed.publish_at or now):
            return _quiet_hours()
        if notice.mail is not None and dispatcher.mail is None:
            raise HTTPException(status_code=503, detail="MAIL_NOT_CONFIGURED")
        if notice.dry_run:
            audience = await _with_db(
                dispatcher, lambda db: db.notice_audience(notice.user_ids, notice.kind))
            return _ok(preview(notice, audience))
        english = await _with_db(dispatcher, lambda db: needs_english(db, notice))
        if english:
            return _invalid("en", f"en: is required, {english} receiving accounts use English")
        if scheduled:
            revision = await _with_db(
                dispatcher, lambda db: db.schedule_notice(parsed, notice, now))
            if revision is None:
                raise HTTPException(status_code=409, detail="ALREADY_SENT")
            return _ok({"key": parsed.key, "publishAt": iso_instant(parsed.publish_at),
                       "effectiveOn": notice.target["effectiveOn"], "revision": revision}, 202)
        sent = await _with_db(
            dispatcher,
            lambda db: broadcast(db, notice, dispatcher.now(), dispatcher.push, dispatcher.mail))
        if sent is None:
            raise HTTPException(status_code=409, detail="ALREADY_SENT")
        return _ok(sent, 201)

    @router.patch("/notices/{key}")
    async def patch_notice(key: str, request: Request) -> JSONResponse:
        now = dispatcher.now()
        try:
            changes = await request.json()
        except ValueError:
            changes = None
        if not isinstance(changes, dict):
            return _invalid("body", "body: must be a JSON object")
        revision = changes.get("revision")
        if not isinstance(revision, int) or isinstance(revision, bool):
            return _invalid("revision", "revision: must be an integer")
        row = await _with_db(dispatcher, lambda db: db.notice_row(key))
        if row is None:
            raise HTTPException(status_code=404)
        if row["finished_at"] is not None or row["publish_at"] <= now:
            raise HTTPException(status_code=409, detail="ALREADY_SENT")
        if row["revision"] != revision:
            raise HTTPException(status_code=409, detail="REVISION_CONFLICT")
        try:
            parsed, notice = edited_notice(row, changes, now)
        except NoticeError as err:
            return _invalid(err.field, str(err))
        if parsed.publish_at is None:
            return _invalid("publishAt", "publishAt: must be an ISO timestamp")
        if notice.kind == "ad" and in_quiet_hours(parsed.publish_at):
            return _quiet_hours()
        english = await _with_db(dispatcher, lambda db: needs_english(db, notice))
        if english:
            return _invalid("en", f"en: is required, {english} receiving accounts use English")
        updated = await _with_db(
            dispatcher, lambda db: db.patch_notice(key, revision, parsed, notice, now))
        if updated is None:
            await _patch_conflict(dispatcher, key, now)
        request.state.admin_detail = {"key": key, "action": "patch", "revision": updated}
        return _ok({"key": key, "publishAt": iso_instant(parsed.publish_at),
                   "effectiveOn": notice.target["effectiveOn"], "revision": updated})

    @router.post("/notices/{key}/withdraw")
    async def withdraw_notice(key: str, request: Request) -> JSONResponse:
        row = await _with_db(dispatcher, lambda db: db.withdraw_notice(key, dispatcher.now()))
        if row is None:
            raise HTTPException(status_code=404)
        request.state.admin_detail = {"key": key, "action": "withdraw", "revision": row["revision"]}
        return _ok({"key": key, "revision": row["revision"],
                   "withdrawnAt": iso_instant(row["withdrawn_at"])})


def _queue_routes(router: APIRouter, dispatcher: Any) -> None:
    @router.post("/queues/{name}/pause")
    async def pause(name: str) -> JSONResponse:
        await dispatcher.queue.pause(_known(name))
        return _ok({"queue": name, "paused": True})

    @router.post("/queues/{name}/resume")
    async def resume(name: str) -> JSONResponse:
        await dispatcher.queue.resume(_known(name))
        return _ok({"queue": name, "paused": False})


def admin_router(dispatcher: Dispatcher) -> APIRouter:
    router = APIRouter(
        prefix="/admin",
        dependencies=[Depends(_bearer_auth(dispatcher))],
        route_class=_logged_route(dispatcher),
    )
    _ops_routes(router, dispatcher)
    _job_routes(router, dispatcher)
    _notice_routes(router, dispatcher)
    _queue_routes(router, dispatcher)
    return router
