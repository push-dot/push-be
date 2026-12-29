"""Time, calendar windows, Gmail and the calendar."""
from __future__ import annotations

from datetime import UTC, datetime, time, timedelta
from typing import Any
from urllib.parse import urlencode
from uuid import UUID

from app.framework.untrusted import as_data
from app.harness.approval import approval_id_for
from app.harness.card_rows import local_times
from app.harness.core_client import CoreError, idempotency_key
from app.harness.personal.terms import terms_apply
from app.harness.personal.tool_args import (
    CalendarSearchArgs,
    EmptyArgs,
    FreeSlotsArgs,
    GmailReadArgs,
    GmailSearchArgs,
    ProposeFollowup,
)
from app.harness.personal.tool_core import _audit_read, _flag_on, _with_due_text
from app.harness.reply_lang import turn_lang
from app.harness.tools import ToolContext
from app.harness.turn_zone import SEOUL, turn_zone

_WEEKDAYS = "월화수목금토일"


def _shift_note(local: datetime) -> str:
    """The next change of the clock (summer time), so that a later date gets its own offset."""
    for ahead in range(1, 367):
        day = local + timedelta(days=ahead)
        if day.utcoffset() != local.utcoffset():
            return f"{day.year}년 {day.month}월 {day.day}일부터는 {day:%:z}예요. "
    return ""


def _week_start(local: datetime) -> datetime:
    """Monday 00:00 of local's week, keeping its tzinfo."""
    return (local - timedelta(days=local.weekday())).replace(
        hour=0, minute=0, second=0, microsecond=0)


def now_note(now: datetime) -> str:
    """Today's date, weekday and time in KST, for the agent prompt."""
    zone = turn_zone.get()
    local = now.astimezone(zone)
    unspoken = (
        "사용자의 시간대는 몰라요. 사용자가 말하지 않은 시각은 쓰지 않아요. "
        '답에 시각을 쓰면 언제나 뒤에 "Korean time"을 붙여요. 예: "2:42 AM Korean time". '
        if zone is SEOUL and turn_lang.get() == "en"
        else "사용자가 말하지 않은 시각과 KST 같은 표기는 쓰지 않아요. "
    )
    dates = (
        '답에 날짜를 쓸 때는 "by tomorrow", "December 26"처럼 영어로 쓰고'
        f'(오늘은 "{local:%B} {local.day}"), '
        if turn_lang.get() == "en"
        else '답에 날짜를 쓸 때는 "내일까지", "12월 26일까지"처럼 말하듯 쓰고, '
    )
    if zone is SEOUL:
        return (f"지금은 {local.year}년 {local.month}월 {local.day}일 {_WEEKDAYS[local.weekday()]}요일 "
                f"{local:%H:%M}, 한국 시간(Asia/Seoul)이에요. "
                f"오늘·이번 주·내일 같은 말은 이 날짜로 계산해요. "
                f"이번 주는 {_week_start(local):%Y-%m-%d}(월)부터예요. "
                f"{dates}"
                f"{unspoken}"
                "도구 결과에 due_text가 있으면 그 말을 써요.")
    return (f"지금은 {local.year}년 {local.month}월 {local.day}일 {_WEEKDAYS[local.weekday()]}요일 {local:%H:%M}, 사용자의 시간대({zone.key}, UTC{local:%:z})예요. "
            f"사용자가 말하는 시각은 모두 이 시간대예요. 도구에 넣는 시각에도 이 시간대의 오프셋({local:%:z})을 붙여요. {_shift_note(local.replace(hour=12))}"
            f"오늘·이번 주·내일 같은 말은 이 날짜로 계산해요. "
            f"이번 주는 {_week_start(local):%Y-%m-%d}(월)부터예요. "
            f"{dates}"
            f"{unspoken}"
            "도구 결과에 due_text가 있으면 그 말을 써요.")


def calendar_window(start: str | None, end: str | None, now: datetime) -> tuple[str, str]:
    zone = turn_zone.get()

    def parse(value: str | None) -> datetime | None:
        if value is None:
            return None
        try:
            parsed = datetime.fromisoformat(value)
        except ValueError:
            return None
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=zone)
        return parsed

    start_at = parse(start)
    if start_at is None:
        start_at = _week_start(now.astimezone(zone))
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
    zone = turn_zone.get()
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
        busy.append((starts.astimezone(zone), ends.astimezone(zone)))
    start_local = start.astimezone(zone)
    end_local = end.astimezone(zone)
    day = start_local.date()
    start_hour, start_minute = (int(part) for part in day_start.split(":"))
    end_hour, end_minute = (int(part) for part in day_end.split(":"))
    slots: list[dict[str, str]] = []
    while day <= end_local.date() and len(slots) < limit:
        if include_weekends or day.weekday() < 5:
            work_start = datetime.combine(day, time(start_hour, start_minute), tzinfo=zone)
            work_end = datetime.combine(day, time(end_hour, end_minute), tzinfo=zone)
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
    starts, ends = local_times(event.get("startsAt")), local_times(event.get("endsAt"))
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
