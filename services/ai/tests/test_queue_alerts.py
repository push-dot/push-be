"""Operator alerts that must work without Datadog: refused provider calls, 5xx answers, money left at OpenRouter."""
import asyncio
import json
import logging
from datetime import UTC, datetime, timedelta

import httpx
import pytest
from fastapi.testclient import TestClient

from app.framework.tasks import running
from app.queue.alerts import (
    SERVER_ERROR_LIMIT,
    SERVER_ERROR_WINDOW,
    Alerts,
    balance_conditions,
    provider_conditions,
    record_balance,
    record_server_error,
    redis_conditions,
    report_conditions,
)
from app.queue.circuit import ProviderCircuit
from app.queue.dispatcher import Dispatcher, kick_app
from app.queue.streams import StreamQueue
from tests.queue_redis import GroupCheckedRedis as FakeRedis

NOW = datetime(2026, 12, 23, 3, 0, tzinfo=UTC)
SECRET = "dispatch-secret-for-tests"


def _client(answer) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.MockTransport(answer))


async def test_one_refused_provider_call_is_an_alert():
    queue = StreamQueue(FakeRedis(decode_responses=True))
    assert (await redis_conditions(queue, NOW))["provider_refused"][0] is False
    await ProviderCircuit(queue.redis).record_failure("openrouter", NOW)
    firing, detail = (await redis_conditions(queue, NOW))["provider_refused"]
    assert firing and detail.endswith("openrouter")


async def test_server_errors_alert_at_the_limit_and_only_within_the_window():
    queue = StreamQueue(FakeRedis(decode_responses=True))
    for _ in range(SERVER_ERROR_LIMIT - 1):
        await record_server_error(queue.redis, NOW)
    assert (await redis_conditions(queue, NOW))["server_errors"][0] is False
    await record_server_error(queue.redis, NOW)
    assert (await redis_conditions(queue, NOW))["server_errors"][0] is True
    later = NOW + SERVER_ERROR_WINDOW + timedelta(seconds=1)
    assert (await redis_conditions(queue, later))["server_errors"][0] is False


@pytest.mark.parametrize(("left", "below_10", "below_5"), [(10, False, False), (9.99, True, False), (4.99, True, True)])
async def test_the_balance_alerts_below_10_and_below_5_dollars(left, below_10, below_5):
    redis = FakeRedis(decode_responses=True)
    await record_balance(redis, NOW, left)
    out = await balance_conditions(redis, NOW)
    assert (out["ai_balance_10"][0], out["ai_balance_5"][0], out["ai_balance_unread"][0]) == (below_10, below_5, False)


async def test_an_unread_balance_is_an_alert_and_no_recovery_of_a_low_one():
    redis = FakeRedis(decode_responses=True)
    assert await balance_conditions(redis, NOW) == {}
    late = await balance_conditions(redis, NOW + timedelta(hours=3, seconds=1))
    assert late["ai_balance_unread"][0] is True
    await record_balance(redis, NOW, None, "OpenRouter answered 403")
    out = await balance_conditions(redis, NOW)
    assert list(out) == ["ai_balance_unread"]
    assert out["ai_balance_unread"][0] is True and "403" in out["ai_balance_unread"][1]


def _key_answer(**limit) -> dict:
    # GET /api/v1/key as OpenRouter answered on 2026-12-23, shortened; a key without a limit has null here.
    return {"data": {"label": "sk-or-v1-abc...123", "is_management_key": False, "limit": None, "limit_reset": None,
                     "limit_remaining": None, "usage": 0, "usage_daily": 0, "is_free_tier": False, **limit}}


@pytest.mark.parametrize(("answer", "used", "unread"), [
    (httpx.Response(200, json=_key_answer()), None, False),
    (httpx.Response(200, json=_key_answer(limit=50, limit_remaining=10, usage=40)), True, False),
    # A normal key asking for the credit got 403 on production on 2026-12-23; the key route refuses the same way.
    (httpx.Response(403, json={"error": {"code": 403, "message": "Only management keys can perform this operation"}}), None, True),
    (httpx.Response(200, text="<html>"), None, True),
])
async def test_the_key_limit_alerts_and_an_answer_other_than_200_is_a_failed_check(answer, used, unread):
    async with _client(lambda _request: answer) as client:
        out = await provider_conditions(client, "k", "https://openrouter.test/api/v1")
    assert out.get("ai_key_limit", (None,))[0] is used
    assert out["ai_key_unread"][0] is unread


async def test_the_dispatcher_checks_the_key_with_its_own_client_and_the_alert_follows(monkeypatch):
    monkeypatch.setenv("OPENROUTER_API_KEY", "k")
    seen = []

    class Told:
        async def evaluate(self, conditions, _now, redis):
            seen.append(conditions)

    async with _client(lambda _request: httpx.Response(200, json=_key_answer(limit=50, limit_remaining=1))) as client:
        box = Dispatcher(StreamQueue(FakeRedis(decode_responses=True)), None, SECRET, alerts=Told(), client=client)
        await box.check_provider(NOW)
        await box.check_alerts(NOW)
    assert seen[0]["ai_key_limit"][0] is True


async def test_core_hands_the_balance_to_the_dispatcher():
    queue = StreamQueue(FakeRedis(decode_responses=True))
    box = Dispatcher(queue, None, SECRET, now=lambda: NOW)
    transport = httpx.ASGITransport(app=kick_app(box))
    async with httpx.AsyncClient(transport=transport, base_url="http://box") as client:
        async def send(body, secret=SECRET):
            return (await client.post("/internal/ai-balance", json=body, headers={"x-push-dispatch-secret": secret})).status_code

        assert await send({"usd": 1}, "wrong") == 401
        assert await send({"usd": 9.5}) == 200
        assert (await balance_conditions(queue.redis, NOW))["ai_balance_10"][0] is True
        assert await send({"error": "OpenRouter answered 403"}) == 200
        assert (await balance_conditions(queue.redis, NOW))["ai_balance_unread"][0] is True


async def test_a_refused_mail_is_logged_and_reported_in_discord_once(caplog):
    told = []

    def answer(request):
        if request.url.host == "api.resend.com":
            # Resend answered 403 on 2026-12-23: the sender's domain was not verified.
            return httpx.Response(403)
        told.append(request.content.decode())
        return httpx.Response(204)  # Discord's answer to a webhook message, seen on 2026-12-23

    redis = FakeRedis(decode_responses=True)
    async with _client(answer) as client:
        alerts = Alerts(client, discord_url="https://discord.test/hook", resend_key="k", email_from="a@test", email_to="b@test")
        for minutes in (0, 31):
            await alerts.evaluate({"queue_wait": (True, "q:chat 180s")}, NOW + timedelta(minutes=minutes), redis=redis)
    assert ["alert_mail_failed" in body for body in told] == [False, True, False]
    assert "answered 403" in told[1]
    assert "operator alert by mail failed: answered 403" in caplog.text


async def test_a_low_balance_is_told_once_a_day():
    sent = []

    def answer(request):
        sent.append(request)
        return httpx.Response(204)

    redis = FakeRedis(decode_responses=True)
    async with _client(answer) as client:
        alerts = Alerts(client, discord_url="https://discord.test/hook", resend_key="", email_from="", email_to="")
        low = {"ai_balance_10": (True, "9.00 USD left at OpenRouter")}
        for hours in (0, 1, 23, 24, 25):
            await alerts.evaluate(low, NOW + timedelta(hours=hours), redis=redis)
    assert len(sent) == 2


def test_the_server_error_route_needs_the_dispatch_secret():
    queue = StreamQueue(FakeRedis(decode_responses=True))
    client = TestClient(kick_app(Dispatcher(queue, None, SECRET)))
    assert client.post("/internal/server-error").status_code == 401
    assert client.post("/internal/server-error", headers={"x-push-dispatch-secret": SECRET}).status_code == 200


async def test_the_operators_test_message_goes_to_both_channels_and_says_which_one_failed():
    sent = []

    def answer(request):
        sent.append((request.url.host, request.content.decode()))
        return httpx.Response(422 if request.url.host == "api.resend.com" else 204)

    async with _client(answer) as client:
        alerts = Alerts(client, discord_url="https://discord.test/hook", resend_key="k", email_from="a@test", email_to="b@test")
        assert await alerts.send_test(NOW) == {"discord": True, "mail": False}
        assert await Alerts(client, discord_url="", resend_key="", email_from="", email_to="").send_test(NOW) == {
            "discord": False, "mail": False}
    assert [host for host, _ in sent] == ["discord.test", "api.resend.com"]
    assert all("alert_test" in body for _, body in sent)


async def test_each_new_report_is_told_once_without_a_recovery_also_after_a_restart():
    told = []

    def answer(request):
        told.append(request.content.decode())
        return httpx.Response(204)

    redis = FakeRedis(decode_responses=True)
    async with _client(answer) as client:
        def alerts():
            return Alerts(client, discord_url="https://discord.test/hook", resend_key="", email_from="", email_to="")

        first = report_conditions([("post", "a"), ("comment", "b"), ("message", "c")])
        await alerts().announce(first, NOW, redis=redis)
        await alerts().announce(first, NOW + timedelta(hours=2), redis=redis)
        await alerts().announce(report_conditions([("post", "a"), ("offer", "d")]), NOW, redis=redis)
        await alerts().announce(report_conditions([]), NOW, redis=redis)
    assert len(told) == 2
    assert "신고 3건 (글 1, 댓글 1, AI 답변 1)" in told[0]
    assert "신고 2건 (글 1, 제안 1)" in told[1]


@pytest.mark.parametrize("stored", [True, False])
async def test_a_report_no_channel_took_is_told_on_a_later_pass_once(stored):
    taken, refuse = [], [True]

    def answer(request):
        if refuse[0]:
            return httpx.Response(500)
        if request.url.host == "discord.test":
            taken.append(request.content.decode())
            return httpx.Response(204)
        return httpx.Response(500)

    redis = FakeRedis(decode_responses=True) if stored else None
    async with _client(answer) as client:
        alerts = Alerts(client, discord_url="https://discord.test/hook", resend_key="k", email_from="a@test", email_to="b@test")
        reports = report_conditions([("post", "a")])
        await alerts.announce(reports, NOW, redis=redis)
        refuse[0] = False
        await alerts.announce(reports, NOW, redis=redis)
        await alerts.announce(reports, NOW, redis=redis)
    assert len(taken) == 1


@pytest.mark.parametrize(("status", "word"), [(204, "sent"), (429, "failed"), (None, "failed")])
async def test_each_notice_leaves_one_line_without_its_text_or_an_address(caplog, status, word):
    def answer(request):
        if status is None:
            raise httpx.ConnectError("secret answer")
        return httpx.Response(status, text="secret answer")

    async with _client(answer) as client:
        alerts = Alerts(client, discord_url="https://discord.test/hook", resend_key="", email_from="", email_to="")
        with caplog.at_level(logging.INFO, logger="app.queue.alerts"):
            await alerts.send("db_size", "secret detail", NOW, recovered=True)
    [line] = [json.loads(r.message) for r in caplog.records if r.message.startswith("{")]
    assert line == {"event": "alert.sent", "alert": "db_size", "recovered": True, "discord": word, "mail": "off",
                    **({"discordStatus": status} if word == "failed" else {})}


class _Reports:
    def __init__(self):
        self.open: list = []

    async def new_reports(self):
        return list(self.open)


async def _sent():
    await asyncio.gather(*running("dispatcher.reports"))


def _telling(client) -> Dispatcher:
    alerts = Alerts(client, discord_url="https://discord.test/hook", resend_key="k", email_from="a@test",
                    email_to="b@test")
    return Dispatcher(StreamQueue(FakeRedis(decode_responses=True)), None, SECRET, alerts=alerts, now=lambda: NOW)


async def test_a_read_tells_what_is_open_at_that_moment_and_only_once():
    taken, down = [], [True]

    def answer(request):
        if down[0]:
            return httpx.Response(500)
        taken.append(request.url.host)
        return httpx.Response(204)

    db = _Reports()
    async with _client(answer) as client:
        dispatcher = _telling(client)
        # Both channels down, the report is handled before the next read: it is never told.
        db.open = [("post", "a")]
        await dispatcher._read_reports(db)
        await _sent()
        down[0] = False
        db.open = []
        await dispatcher._read_reports(db)
        await _sent()
        assert taken == []
        # Down at the first read, up at the next: told once, however often it is read.
        down[0] = True
        db.open = [("post", "b")]
        await dispatcher._read_reports(db)
        await _sent()
        down[0] = False
        for _ in range(3):
            await dispatcher._read_reports(db)
            await _sent()
        assert sorted(taken) == ["api.resend.com", "discord.test"]
        # Two reads at the same moment.
        taken.clear()
        db.open = [("post", "c")]
        await asyncio.gather(dispatcher._read_reports(db), dispatcher._read_reports(db))
        await _sent()
        assert sorted(taken) == ["api.resend.com", "discord.test"]


async def test_a_channel_that_does_not_answer_does_not_hold_the_read():
    release = asyncio.Event()

    async def answer(request):
        await release.wait()
        return httpx.Response(204)

    db = _Reports()
    db.open = [("post", "a")]
    async with _client(answer) as client:
        dispatcher = _telling(client)
        await asyncio.wait_for(dispatcher._read_reports(db), 1)
        assert running("dispatcher.reports")
        release.set()
        await _sent()
