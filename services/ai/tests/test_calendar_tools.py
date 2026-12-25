"""N-69/N-70: calendar reads refresh a stale sync and free slots avoid busy events."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import httpx

from app.harness.core_client import CoreClient
from app.harness.personal.google_tools import OUTSIDE_GOOGLE_DAYS, free_slots, google_window
from app.harness.personal.tools import PERSONAL_TOOLS, enabled_personal_tools
from app.harness.policy import ALWAYS_ASK_TOOLS, Tier
from app.harness.tools import ToolContext

USER = "99999999-9999-4999-8999-999999999999"


def _tool(name):
    return next(tool for tool in PERSONAL_TOOLS if tool.name == name)


def _ctx(handler) -> ToolContext:
    return ToolContext(
        user_id=USER,
        company_id=None,
        conversation_id="77777777-7777-4777-8777-777777777777",
        job_id="job-1",
        tool_call_id="call-1",
        db=None,
        core=CoreClient("http://core.test", "secret", transport=httpx.MockTransport(handler)),
        access_mode="AUTO",
    )


def test_free_slots_skips_busy_time_and_weekends():
    events = [
        {
            "startsAt": "2026-12-21T01:00:00+00:00",
            "endsAt": "2026-12-21T02:00:00+00:00",
        }
    ]
    start = datetime(2026, 12, 21, 0, 0, tzinfo=UTC)  # Monday 09:00 KST
    end = datetime(2026, 12, 21, 3, 0, tzinfo=UTC)  # Monday 12:00 KST
    slots = free_slots(events, start, end, duration_minutes=60, day_start="09:00", day_end="12:00")
    assert [slot["startsAt"] for slot in slots] == [
        "2026-12-21T09:00:00+09:00",
        "2026-12-21T11:00:00+09:00",
    ]

    saturday = datetime(2026, 12, 26, 0, 0, tzinfo=UTC)
    assert free_slots([], saturday, saturday.replace(hour=3), duration_minutes=60) == []
    assert (
        len(
            free_slots(
                [], saturday, saturday.replace(hour=3), duration_minutes=60, include_weekends=True
            )
        )
        == 3
    )


async def test_find_free_slots_syncs_stale_calendar_first(monkeypatch):
    monkeypatch.setattr(
        "app.harness.personal.google_tools.GOOGLE_DAYS_BACK", 36_500)  # fixed dates below
    monkeypatch.setenv("GOOGLE_CALENDAR_ENABLED", "true")
    seen: list[tuple[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append((request.method, request.url.path))
        if request.url.path == "/api/v1/integrations/google":
            return httpx.Response(
                200,
                json={
                    "data": {
                        "connected": True,
                        "calendarStatus": "CONNECTED",
                        "lastSyncedAt": "2026-12-18T00:00:00Z",
                    }
                },
            )
        if request.url.path == "/api/v1/integrations/google/sync":
            assert request.headers["idempotency-key"]
            return httpx.Response(200, json={"data": {}})
        if request.url.path == "/api/v1/integrations/google/events":
            return httpx.Response(
                200,
                json={
                    "data": [
                        {
                            "id": "e1",
                            "title": "면접",
                            "startsAt": "2026-12-21T01:00:00Z",
                            "endsAt": "2026-12-21T02:00:00Z",
                        }
                    ]
                },
            )
        return httpx.Response(404, json={"error": {"code": "NOT_FOUND"}})

    tool = _tool("find_free_slots")
    result = await tool.run(
        _ctx(handler),
        tool.args_model.model_validate(
            {
                "start": "2026-12-21T00:00:00+00:00",
                "end": "2026-12-21T03:00:00+00:00",
                "duration_minutes": 60,
            }
        ),
    )

    assert [step[1] for step in seen] == [
        "/api/v1/integrations/google",
        "/api/v1/integrations/google/sync",
        "/api/v1/integrations/google/events",
    ]
    assert result["count"] == 2
    assert result["text"].startswith('<data source="google_calendar">')


async def test_search_calendar_events_filters_by_title(monkeypatch):
    monkeypatch.setenv("GOOGLE_CALENDAR_ENABLED", "true")
    now = datetime.now(UTC).isoformat()

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/integrations/google":
            return httpx.Response(
                200,
                json={
                    "data": {
                        "connected": True,
                        "calendarStatus": "CONNECTED",
                        "lastSyncedAt": now,
                    }
                },
            )
        if request.url.path == "/api/v1/integrations/google/events":
            return httpx.Response(
                200,
                json={
                    "data": [
                        {
                            "id": "e1",
                            "title": "면접",
                            "startsAt": "2026-12-21T01:00:00Z",
                            "endsAt": "2026-12-21T02:00:00Z",
                        },
                        {
                            "id": "e2",
                            "title": "점심",
                            "startsAt": "2026-12-21T03:00:00Z",
                            "endsAt": "2026-12-21T04:00:00Z",
                        },
                    ]
                },
            )
        return httpx.Response(404, json={"error": {"code": "NOT_FOUND"}})

    tool = _tool("search_calendar_events")
    result = await tool.run(_ctx(handler), tool.args_model.model_validate({"query": "면접"}))
    assert result["count"] == 1
    assert "면접" in result["text"] and "점심" not in result["text"]


def test_calendar_tools_are_flag_gated_and_watch_always_asks():
    assert _tool("search_calendar_events").tier is Tier.READ
    assert _tool("find_free_slots").tier is Tier.READ
    assert _tool("watch_calendar").tier is Tier.RISKY_WRITE
    assert "watch_calendar" in ALWAYS_ASK_TOOLS


def test_the_google_event_card_holds_the_keys_core_checks():
    tool = _tool("create_google_event")
    args = tool.args_model(
        title="면접", starts_at="2026-12-29T23:00:00+09:00", ends_at="2026-12-29T23:15:00+09:00")
    # core-api internal-auth.ts APPROVAL_ROUTES binds title, startsAt and endsAt.
    assert tool.card_args(args) == {
        "title": "면접", "startsAt": "2026-12-29T23:00:00+09:00",
        "endsAt": "2026-12-29T23:15:00+09:00"}


async def test_list_offers_reads_the_received_box():
    seen: list[tuple[str, str, str | None]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append((request.method, request.url.path, request.url.params.get("box")))
        return httpx.Response(200, json={"data": []})

    tool = _tool("list_offers")
    await tool.run(_ctx(handler), tool.args_model.model_validate({}))
    assert seen == [("GET", "/api/v1/me/offers", "received")]


def test_create_google_event_is_absent_without_the_calendar_flag(monkeypatch):
    monkeypatch.delenv("GOOGLE_CALENDAR_ENABLED", raising=False)
    assert "create_google_event" not in {tool.name for tool in enabled_personal_tools()}
    monkeypatch.setenv("GOOGLE_CALENDAR_ENABLED", "true")
    assert "create_google_event" in {tool.name for tool in enabled_personal_tools()}


def test_the_asked_range_is_cut_to_the_kept_days_and_says_so():
    now = datetime(2026, 12, 21, tzinfo=UTC)
    start, end, note = google_window("2026-12-22T00:00:00+09:00", "2026-12-23T00:00:00+09:00", now)
    assert (end - start, note) == (timedelta(days=1), {})
    start, end, note = google_window("2026-10-01T00:00:00+09:00", "2026-12-23T00:00:00+09:00", now)
    assert start == now - timedelta(days=30) and note == {"note": OUTSIDE_GOOGLE_DAYS}
    start, end, note = google_window("2027-08-01T00:00:00+09:00", None, now)
    assert start == end and note == {"note": OUTSIDE_GOOGLE_DAYS}


async def test_a_date_past_the_kept_days_is_not_called_free(monkeypatch):
    monkeypatch.setenv("GOOGLE_CALENDAR_ENABLED", "true")
    paths = []

    def handler(request: httpx.Request) -> httpx.Response:
        paths.append(request.url.path)
        return httpx.Response(200, json={"data": {
            "connected": True, "calendarStatus": "CONNECTED",
            "lastSyncedAt": datetime.now(UTC).isoformat(),
        }})

    far = (datetime.now(UTC) + timedelta(days=300)).isoformat()
    for name in ("find_free_slots", "search_calendar_events"):
        tool = _tool(name)
        result = await tool.run(_ctx(handler), tool.args_model.model_validate({"start": far}))
        assert (result["count"], result["note"]) == (0, OUTSIDE_GOOGLE_DAYS)
    assert set(paths) == {"/api/v1/integrations/google"}
