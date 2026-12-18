"""X-18: the Korean fake Google fixture answers Gmail and Calendar over httpx."""

from __future__ import annotations

import base64

import httpx

from tests.fake_google import FakeGoogle


def test_fake_google_serves_korean_mailbox_and_calendar():
    google = FakeGoogle()
    with httpx.Client(
        transport=google.transport(), base_url="https://gmail.googleapis.com"
    ) as client:
        page = client.get("/gmail/v1/users/me/messages", params={"maxResults": 2}).json()
        assert [m["id"] for m in page["messages"]] == ["gm-001", "gm-002"]
        assert page["historyId"] == "1005"

        found = client.get("/gmail/v1/users/me/messages", params={"q": "면접"}).json()
        assert [m["id"] for m in found["messages"]] == ["gm-001"]

        full = client.get("/gmail/v1/users/me/messages/gm-001", params={"format": "full"}).json()
        body = base64.urlsafe_b64decode(full["payload"]["body"]["data"] + "==").decode()
        assert "1차 면접" in body

        events = client.get(
            "https://www.googleapis.com/calendar/v3/calendars/primary/events",
            params={"maxResults": 100, "singleEvents": "true"},
        ).json()
        assert [event["summary"] for event in events["items"]] == ["ACME 1차 면접", "점심 약속"]
        assert events["nextSyncToken"] == "sync-token-1"

        token = client.post("https://oauth2.googleapis.com/token").json()
        assert token["access_token"] == "fake-access-token"

    assert len(google.requests) == 5


def test_fake_google_rejects_unknown_messages_and_stale_sync_tokens():
    google = FakeGoogle()
    with httpx.Client(transport=google.transport()) as client:
        assert (
            client.get("https://gmail.googleapis.com/gmail/v1/users/me/messages/nope").status_code
            == 404
        )
        stale = client.get(
            "https://www.googleapis.com/calendar/v3/calendars/primary/events",
            params={"syncToken": "stale"},
        )
        assert stale.status_code == 410
