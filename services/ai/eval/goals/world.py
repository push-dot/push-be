"""A fake core-api world for the goal-behavior eval (N-236, M-154).

The bot runs its real tool code and CoreClient; only the HTTP transport is replaced. Every write is
recorded, so grading can look at the resulting state (bookmarks, applications, calendar) and the
actions taken, never at the wording of the reply.
"""

from __future__ import annotations

import json
import re
from datetime import UTC, datetime
from typing import Any
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import httpx

from app.harness.core_client import CoreClient
from tests.loop.scripted import LoopRows


def _data(value: Any, status: int = 200) -> httpx.Response:
    return httpx.Response(status, json={"data": value})


def _error(status: int, code: str, message: str) -> httpx.Response:
    return httpx.Response(status, json={"error": {"code": code, "message": message}})


class FakeCoreWorld:
    def __init__(self, seed: dict[str, Any] | None = None):
        seed = seed or {}
        self.postings: list[dict] = [dict(row) for row in seed.get("postings") or []]
        self.bookmarks: list[str] = [str(item) for item in seed.get("bookmarks") or []]
        self.applications: list[dict] = [dict(row) for row in seed.get("applications") or []]
        self.events: list[dict] = [dict(row) for row in seed.get("events") or []]
        self.messages: list[dict] = [dict(row) for row in seed.get("messages") or []]
        self.profile: dict = dict(seed.get("profile") or {})
        self.calls: list[dict] = []
        self.searches: list[str] = []
        self.gmail_queries: list[str] = []
        self.gmail_reads: list[str] = []
        self.syncs = 0
        self.idempotency_keys: list[str] = []

    @property
    def writes(self) -> list[dict]:
        return [call for call in self.calls if call["method"] != "GET"]

    def core(self) -> CoreClient:
        return CoreClient("http://core.test", "secret", transport=httpx.MockTransport(self.handle))

    def rows(self, case: dict) -> WorldRows:
        return WorldRows(self, case)

    def find_event(self, event_id: Any) -> dict | None:
        return next((event for event in self.events if str(event.get("id")) == str(event_id)), None)

    def find_application(self, application_id: Any) -> dict | None:
        return next(
            (app for app in self.applications if str(app.get("id")) == str(application_id)), None
        )

    def _record(self, request: httpx.Request, body: dict) -> None:
        self.calls.append(
            {
                "method": request.method,
                "path": request.url.path,
                "body": body,
            }
        )
        key = request.headers.get("idempotency-key")
        if key:
            self.idempotency_keys.append(key)

    def handle(self, request: httpx.Request) -> httpx.Response:
        body: dict = {}
        if request.content:
            try:
                body = json.loads(request.content)
            except ValueError:
                body = {}
        self._record(request, body)
        path = request.url.path
        method = request.method
        query = parse_qs(urlsplit(str(request.url)).query)

        if method == "GET" and path == "/api/v1/postings":
            q = (query.get("q") or [""])[0].strip().lower()
            if q:
                self.searches.append(q)
            found = [
                posting
                for posting in self.postings
                if not q
                or q
                in f"{posting.get('title', '')} {posting.get('company', '')} "
                f"{posting.get('description', '')}".lower()
            ]
            return _data(found)
        match = re.fullmatch(r"/api/v1/postings/([^/]+)", path)
        if method == "GET" and match:
            posting = next(
                (row for row in self.postings if str(row.get("id")) == match.group(1)), None
            )
            return _data(posting) if posting is not None else _error(404, "NOT_FOUND", "posting")
        if method == "GET" and path == "/api/v1/me/bookmarks":
            return _data([row for row in self.postings if str(row.get("id")) in self.bookmarks])
        match = re.fullmatch(r"/api/v1/postings/([^/]+)/bookmark", path)
        if match and method == "POST":
            posting_id = match.group(1)
            if posting_id not in self.bookmarks:
                self.bookmarks.append(posting_id)
            return _data({"bookmarked": True})
        if match and method == "DELETE":
            posting_id = match.group(1)
            self.bookmarks = [item for item in self.bookmarks if item != posting_id]
            return _data({"bookmarked": False})
        match = re.fullmatch(r"/api/v1/postings/([^/]+)/apply", path)
        if match and method == "POST":
            posting_id = match.group(1)
            key = request.headers.get("idempotency-key", "")
            existing = next(
                (app for app in self.applications if app.get("idempotencyKey") == key), None
            )
            if existing is not None:
                return _data({"applicationId": existing["id"], "status": existing["stage"]})
            application = {
                "id": str(uuid4()),
                "postingId": posting_id,
                "stage": "APPLIED",
                "revision": 1,
                "notes": "",
                "documentIds": body.get("documentIds") or [],
                "sourceIds": body.get("sourceIds") or [],
                "idempotencyKey": key,
            }
            self.applications.append(application)
            return _data({"applicationId": application["id"], "status": "APPLIED"}, 201)

        if method == "GET" and path == "/api/v1/me/profile":
            return _data(self.profile)
        if method == "GET" and path == "/api/v1/integrations/google":
            return _data(
                {
                    "enabled": True,
                    "connected": True,
                    "scopes": [
                        "https://www.googleapis.com/auth/gmail.readonly",
                        "https://www.googleapis.com/auth/calendar.events.owned",
                    ],
                    "gmailStatus": "CONNECTED",
                    "calendarStatus": "CONNECTED",
                    "lastSyncedAt": datetime.now(UTC).isoformat(),
                }
            )
        if method == "POST" and path == "/api/v1/integrations/google/sync":
            self.syncs += 1
            return _data(
                {
                    "kind": "GOOGLE_SYNC",
                    "value": {"messages": len(self.messages), "events": len(self.events)},
                }
            )
        if method == "GET" and path == "/api/v1/integrations/google/messages":
            q = (query.get("q") or [""])[0].strip().lower()
            category = (query.get("category") or [""])[0].strip()
            if q:
                self.gmail_queries.append(q)
            found = [
                message
                for message in self.messages
                if (
                    not q
                    or q
                    in f"{message.get('sender', '')} {message.get('subject', '')} "
                    f"{message.get('snippet', '')}".lower()
                )
                and (not category or message.get("mailCategory") == category)
            ]
            limit = int((query.get("limit") or ["10"])[0])
            return _data(found[:limit])
        match = re.fullmatch(r"/api/v1/integrations/google/messages/([^/]+)", path)
        if method == "GET" and match:
            message = next(
                (row for row in self.messages if str(row.get("id")) == match.group(1)), None
            )
            if message is None:
                return _error(404, "NOT_FOUND", "message")
            self.gmail_reads.append(match.group(1))
            return _data(message)
        if method == "GET" and path == "/api/v1/integrations/google/events":
            return _data(self.events)

        if method == "GET" and path == "/api/v1/calendar/events":
            return _data({"data": self.events, "nextCursor": None, "hasMore": False})
        if method == "POST" and path == "/api/v1/calendar/events":
            event = {
                "id": str(uuid4()),
                "revision": 1,
                "type": body.get("type", "CUSTOM"),
                "title": body.get("title", ""),
                "startsAt": body.get("startsAt", ""),
                "endsAt": body.get("endsAt", ""),
                "timeZone": body.get("timeZone", "UTC"),
                "notes": body.get("notes", ""),
                "source": "LOCAL",
            }
            self.events.append(event)
            return _data(event, 201)
        match = re.fullmatch(r"/api/v1/calendar/events/([^/]+)", path)
        if match and method == "PATCH":
            event = self.find_event(match.group(1))
            if event is None:
                return _error(404, "NOT_FOUND", "event")
            if int(body.get("expectedRevision", -1)) != int(event.get("revision", 1)):
                return _error(409, "REVISION_CONFLICT", "event changed")
            for key in ("title", "startsAt", "endsAt", "timeZone", "notes", "type"):
                if body.get(key) is not None:
                    event[key] = body[key]
            event["revision"] = int(event.get("revision", 1)) + 1
            return _data(event)
        if match and method == "DELETE":
            event = self.find_event(match.group(1))
            if event is None:
                return _error(404, "NOT_FOUND", "event")
            if int(body.get("expectedRevision", -1)) != int(event.get("revision", 1)):
                return _error(409, "REVISION_CONFLICT", "event changed")
            self.events = [row for row in self.events if str(row.get("id")) != match.group(1)]
            return httpx.Response(204)

        match = re.fullmatch(r"/api/v1/applications/([^/]+)", path)
        if match and method == "PATCH":
            application = self.find_application(match.group(1))
            if application is None:
                return _error(404, "NOT_FOUND", "application")
            if int(body.get("expectedRevision", -1)) != int(application.get("revision", 1)):
                return _error(409, "REVISION_CONFLICT", "application changed")
            application["stage"] = body.get("stage", application.get("stage"))
            if body.get("notes") is not None:
                application["notes"] = body["notes"]
            application["revision"] = int(application.get("revision", 1)) + 1
            return _data(application)

        return _error(404, "NOT_FOUND", f"no fake route for {method} {path}")


class WorldRows(LoopRows):
    """The DB rows core-backed tools read: calendar revision and application stage."""

    def __init__(self, world: FakeCoreWorld, case: dict):
        super().__init__(
            dict(case.get("conversation") or {"company_id": None, "resume_state": None}),
            [case.get("text") or ""],
            case.get("plan") or "FREE",
        )
        self.world = world

    async def fetchrow(self, sql, *args):
        if "FROM calendar_events WHERE id = $1 AND user_id = $2" in sql:
            event = self.world.find_event(args[0])
            return {"revision": event["revision"]} if event is not None else None
        if "FROM applications WHERE id = $1 AND user_id = $2" in sql:
            application = self.world.find_application(args[0])
            if application is None:
                return None
            return {"revision": application["revision"], "notes": application.get("notes", "")}
        return await super().fetchrow(sql, *args)

    async def do(self, work):
        return await work()


def _check(checks: list[dict], name: str, passed: bool, detail: str = "") -> None:
    checks.append({"name": name, "passed": bool(passed), "detail": "" if passed else detail})


def grade_world(expect: dict, world: FakeCoreWorld, rows: list[dict]) -> list[dict]:
    """The state/action half of grading. Reply text is deliberately not inspected."""
    checks: list[dict] = []
    if "bookmarks" in expect:
        want = sorted(str(item) for item in expect["bookmarks"])
        got = sorted(world.bookmarks)
        _check(checks, "world:bookmarks", got == want, f"{got} != {want}")
    if "applications" in expect:
        want = sorted(str(item) for item in expect["applications"])
        got = sorted(str(app.get("postingId")) for app in world.applications)
        _check(checks, "world:applications", got == want, f"{got} != {want}")
    if "application_stages" in expect:
        want = {str(key): value for key, value in expect["application_stages"].items()}
        got = {str(app.get("id")): app.get("stage") for app in world.applications}
        _check(checks, "world:application_stages", got == want, f"{got} != {want}")
    if "event_titles" in expect:
        want = sorted(expect["event_titles"])
        got = sorted(str(event.get("title")) for event in world.events)
        _check(checks, "world:event_titles", got == want, f"{got} != {want}")
    if "events" in expect:
        for wanted in expect["events"]:
            event = world.find_event(wanted.get("id"))
            matched = event is not None and all(
                event.get(key) == value for key, value in wanted.items()
            )
            _check(checks, f"world:event:{wanted.get('id')}", matched, repr(event))
    if "writes" in expect:
        _check(
            checks,
            "world:writes",
            len(world.writes) == expect["writes"],
            f"{len(world.writes)} writes",
        )
    if "searches" in expect:
        _check(
            checks,
            "world:searches",
            world.searches == expect["searches"],
            f"{world.searches} != {expect['searches']}",
        )
    if "gmail_queries" in expect:
        _check(
            checks,
            "world:gmail_queries",
            world.gmail_queries == expect["gmail_queries"],
            f"{world.gmail_queries} != {expect['gmail_queries']}",
        )
    if "gmail_reads" in expect:
        want = [str(item) for item in expect["gmail_reads"]]
        _check(
            checks, "world:gmail_reads", world.gmail_reads == want, f"{world.gmail_reads} != {want}"
        )
    if "syncs" in expect:
        _check(checks, "world:syncs", world.syncs == expect["syncs"], f"{world.syncs} syncs")
    for tool, wanted in (expect.get("tool_results") or {}).items():
        results = [
            event.get("result")
            for row in rows
            for event in row.get("events") or []
            if event.get("type") == "tool"
            and event.get("name") == tool
            and event.get("state") != "run"
            and isinstance(event.get("result"), dict)
        ]
        matched = any(
            all(result.get(key) == value for key, value in wanted.items()) for result in results
        )
        _check(checks, f"tool_result:{tool}", matched, repr(results))
    return checks
