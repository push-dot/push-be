"""Operator alerts that must work without Datadog: refused provider calls, 5xx answers, money left at OpenRouter."""
from datetime import UTC, datetime, timedelta

import httpx
import pytest
from fakeredis.aioredis import FakeRedis
from fastapi.testclient import TestClient

from app.queue.alerts import (
    SERVER_ERROR_LIMIT,
    SERVER_ERROR_WINDOW,
    Alerts,
    provider_conditions,
    record_server_error,
    redis_conditions,
)
from app.queue.circuit import ProviderCircuit
from app.queue.dispatcher import Dispatcher, kick_app
from app.queue.streams import StreamQueue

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
    def answer(request):
        if request.url.path.endswith("/credits"):
            return httpx.Response(200, json={"data": {"total_credits": 100, "total_usage": 100 - left}})
        return httpx.Response(200, json={"data": {"limit": 50, "limit_remaining": 10, "usage": 40}})

    async with _client(answer) as client:
        out = await provider_conditions(client, "k", "https://openrouter.test/api/v1")
    assert (out["ai_balance_10"][0], out["ai_balance_5"][0], out["ai_key_limit"][0]) == (below_10, below_5, True)


@pytest.mark.parametrize("answer", [
    lambda _request: httpx.Response(403, json={"error": "no"}),
    lambda _request: httpx.Response(200, json={"data": {}}),
    lambda _request: httpx.Response(200, text="<html>"),
])
async def test_a_failed_balance_check_says_nothing_instead_of_recovered(answer):
    async with _client(answer) as client:
        assert await provider_conditions(client, "k", "https://openrouter.test/api/v1") == {}


async def test_the_dispatcher_reads_the_balance_with_its_own_client_and_the_alert_follows(monkeypatch):
    monkeypatch.setenv("OPENROUTER_API_KEY", "k")
    monkeypatch.setenv("AI_BASE_URL", "https://openrouter.test/api/v1")
    seen = []

    class Told:
        async def evaluate(self, conditions, _now, redis):
            seen.append(conditions)

    def answer(request):
        path = request.url.path
        data = {"total_credits": 10, "total_usage": 6} if path.endswith("/credits") else {"limit": None}
        return httpx.Response(200, json={"data": data})

    async with _client(answer) as client:
        box = Dispatcher(StreamQueue(FakeRedis(decode_responses=True)), None, SECRET, alerts=Told(), client=client)
        await box.check_provider(NOW)
        await box.check_alerts(NOW)
    assert (seen[0]["ai_balance_10"][0], seen[0]["ai_balance_5"][0]) == (True, True)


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
