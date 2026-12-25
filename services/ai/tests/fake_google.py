"""X-18: the same Korean mailbox and calendar fixtures as core-api's fake Google.

Pass ``fake.transport()`` to ``httpx.Client`` or ``CoreClient``; no server, credentials or network.
"""

from __future__ import annotations

import json
from email.utils import formatdate
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

import httpx

FIXTURES = (
    Path(__file__).resolve().parents[2]
    / "core-api"
    / "test-support"
    / "fake-google"
    / "fixtures.json"
)


def load_fixtures() -> dict[str, Any]:
    return json.loads(FIXTURES.read_text(encoding="utf-8"))


class FakeGoogle:
    """A tiny Gmail + Calendar responder for httpx, backed by the shared Korean fixtures."""

    def __init__(self, fixtures: dict[str, Any] | None = None):
        self.fixtures = fixtures or load_fixtures()
        self.requests: list[tuple[str, str]] = []

    def transport(self) -> httpx.MockTransport:
        return httpx.MockTransport(self.handle)

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append((request.method, str(request.url)))
        url = urlsplit(str(request.url))
        query = parse_qs(url.query)
        if url.hostname == "oauth2.googleapis.com" and url.path == "/token":
            return httpx.Response(
                200,
                json={
                    "access_token": "fake-access-token",
                    "refresh_token": "fake-refresh-token",
                    "expires_in": 3600,
                    "scope": "gmail.readonly calendar.events.owned",
                },
            )
        if url.hostname == "oauth2.googleapis.com" and url.path == "/revoke":
            return httpx.Response(200, json={})
        if url.hostname == "gmail.googleapis.com":
            if url.path == "/gmail/v1/users/me/messages":
                return self._messages(query)
            if url.path.startswith("/gmail/v1/users/me/messages/"):
                message_id = url.path.rsplit("/", 1)[-1]
                return self._message(message_id, query)
            if url.path == "/gmail/v1/users/me/profile":
                return httpx.Response(200, json=self.fixtures["profile"])
        if (
            url.hostname == "www.googleapis.com"
            and url.path == "/calendar/v3/calendars/primary/events"
        ):
            return self._events(query)
        return httpx.Response(404, json={"error": {"code": 404, "message": "no fake route"}})

    def _messages(self, query: dict[str, list[str]]) -> httpx.Response:
        limit = max(1, min(100, int((query.get("maxResults") or ["25"])[0])))
        page = max(0, int((query.get("pageToken") or ["0"])[0]))
        q = (query.get("q") or [""])[0].strip().lower()
        found = [
            message
            for message in self.fixtures["messages"]
            if not q
            or q in f"{message['sender']} {message['subject']} {message['snippet']}".lower()
        ]
        start = page * limit
        body: dict[str, Any] = {
            "messages": [
                {"id": message["id"], "threadId": message["threadId"]}
                for message in found[start : start + limit]
            ],
            "historyId": self.fixtures["profile"]["historyId"],
        }
        if start + limit < len(found):
            body["nextPageToken"] = str(page + 1)
        return httpx.Response(200, json=body)

    def _message(self, message_id: str, query: dict[str, list[str]]) -> httpx.Response:
        message = next(
            (item for item in self.fixtures["messages"] if item["id"] == message_id), None
        )
        if message is None:
            return httpx.Response(404, json={"error": {"code": 404, "message": "not found"}})
        headers = [
            {"name": "From", "value": message["sender"]},
            {"name": "Subject", "value": message["subject"]},
            {"name": "Date", "value": formatdate(int(message["internalDate"]) / 1000, usegmt=True)},
        ]
        payload: dict[str, Any] = {"headers": headers}
        if (query.get("format") or [""])[0] == "full":
            payload.update({"mimeType": "text/plain", "body": {"data": message["bodyData"]}})
        return httpx.Response(
            200,
            json={
                "id": message["id"],
                "threadId": message["threadId"],
                "snippet": message["snippet"],
                "internalDate": message["internalDate"],
                "payload": payload,
            },
        )

    def _events(self, query: dict[str, list[str]]) -> httpx.Response:
        sync = (query.get("syncToken") or [""])[0]
        if sync and sync != self.fixtures["calendar"]["nextSyncToken"]:
            return httpx.Response(
                410, json={"error": {"code": 410, "message": "sync token expired"}}
            )
        return httpx.Response(
            200,
            json={
                "items": self.fixtures["calendar"]["events"],
                "nextSyncToken": self.fixtures["calendar"]["nextSyncToken"],
            },
        )
