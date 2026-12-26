import json
from collections import Counter
from types import SimpleNamespace
from uuid import UUID

import httpx
import pytest

from app.framework.trace import bind_trace_id
from app.queue.streams import StreamQueue
from app.workers.handlers.notify import (
    EXPO_PUSH,
    EXPO_RECEIPTS,
    RECEIPT_AFTER,
    RECEIPT_KEEP,
    RECEIPTS_KEY,
    ExpoUnavailable,
    check_receipts,
    data_for,
    expo_push,
    make_notify,
    navigate_of,
    remember_tickets,
)
from tests.queue_redis import GroupCheckedRedis as FakeRedis
from tests.test_queue_worker import FIRST, SECOND, USER, MemoryJobs, queued, worker

NOTE = UUID("55555555-5555-4555-8555-555555555555")


class NotifyQuery:
    def __init__(self):
        self.rows = {}
        self.pushed_at = {}

    async def fetchval(self, sql, *args):
        if sql.lstrip().upper().startswith("SELECT PUSHED_AT"):
            return self.pushed_at.get(args[0])
        if args[0] in self.rows:
            return None
        self.rows[args[0]] = args
        return args[0]

    async def fetch(self, sql, *args):
        return [{"token": "ExponentPushToken[abc]", "app": "push"}]

    async def execute(self, sql, *args):
        if "SET pushed_at" in sql:
            self.pushed_at.setdefault(args[0], "now")


def notify_job(id_):
    job = queued(id_, "q:notify")
    job["type"] = "notify"
    job["payload"] = {
        "notificationId": str(NOTE), "userId": str(USER), "kind": "OFFER",
        "title": "새 제안", "body": "hi", "target": {"kind": "offer", "id": "x"},
        "createdAt": "2026-10-22T00:00:00.000Z",
    }
    return job


@pytest.mark.asyncio
async def test_notify_handler_is_idempotent_per_notification():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = notify_job(FIRST)
    db.jobs[SECOND] = notify_job(SECOND)
    pushed = []

    async def push(messages, refused):
        pushed.append(messages)
        return len(messages)

    query = NotifyQuery()
    box = worker(redis, db, {"notify": make_notify(lambda: query, push)}, queues=["q:notify"])
    queue = StreamQueue(redis)
    for job_id in (FIRST, SECOND):
        await queue.add("q:notify", job_id)
        msg = (await queue.read("ai", "worker-a", ["q:notify"], 1, 0))[0]
        assert await box.process(msg) == "done"
    assert list(query.rows) == [NOTE]
    assert pushed == [[{"app": "push", "to": "ExponentPushToken[abc]", "title": "새 제안", "body": "hi", "data": {"kind": "offer", "id": "x"}}]]
    assert db.jobs[FIRST]["result"] == {"notificationId": str(NOTE), "pushed": 1}
    assert db.jobs[SECOND]["result"] == {"notificationId": str(NOTE), "pushed": 0}


@pytest.mark.asyncio
async def test_failed_push_is_retried_once_and_not_sent_twice():
    calls = []

    async def push(messages, refused):
        calls.append(messages)
        if len(calls) == 1:
            raise ExpoUnavailable("503")
        return len(messages)

    query = NotifyQuery()
    handler = make_notify(lambda: query, push)
    ctx = type("Ctx", (), {"job": notify_job(FIRST)})()
    with pytest.raises(ExpoUnavailable):
        await handler(ctx)
    assert NOTE not in query.pushed_at

    result = await handler(ctx)
    assert result == {"notificationId": str(NOTE), "pushed": 1}
    assert query.pushed_at[NOTE] == "now"
    assert len(query.rows) == 1

    assert await handler(ctx) == {"notificationId": str(NOTE), "pushed": 0}
    assert len(calls) == 2


@pytest.mark.asyncio
async def test_expo_push_raises_on_503_and_network_error():
    transport = httpx.MockTransport(lambda _r: httpx.Response(503, json={}))
    async with httpx.AsyncClient(transport=transport) as client:
        with pytest.raises(ExpoUnavailable):
            await expo_push("t", client)([{"app": "push", "to": "a"}])

    def down(_request):
        raise httpx.ConnectError("down")

    async with httpx.AsyncClient(transport=httpx.MockTransport(down)) as client:
        with pytest.raises(ExpoUnavailable):
            await expo_push("t", client)([{"app": "push", "to": "a"}])


@pytest.mark.asyncio
async def test_expo_push_sends_without_token_and_sends_bearer_with_one():
    seen = []

    def handler(request):
        seen.append(request)
        return httpx.Response(200, json={})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        await expo_push("", client)([{"app": "push", "to": "t"}])
        await expo_push("expo-secret", client)([{"app": "push", "to": "t"}])
    assert [str(request.url) for request in seen] == [EXPO_PUSH, EXPO_PUSH]
    assert "authorization" not in seen[0].headers
    assert seen[1].headers["authorization"] == "Bearer expo-secret"


@pytest.mark.asyncio
async def test_notify_reads_tokens_only_for_users_not_being_deleted():
    seen = []

    class Query(NotifyQuery):
        async def fetch(self, sql, *args):
            seen.append(sql)
            return []

    pushed = []

    async def push(messages, refused):
        pushed.append(messages)
        return len(messages)

    handler = make_notify(lambda: Query(), push)
    result = await handler(type("Ctx", (), {"job": notify_job(FIRST)})())
    assert "u.deletion_requested_at IS NULL" in seen[0]
    assert pushed == [] and result["pushed"] == 0


@pytest.mark.asyncio
async def test_expo_push_prunes_tokens_expo_says_are_gone():
    def handler(_request):
        return httpx.Response(200, json={"data": [
            {"status": "ok", "id": "t1"},
            {"status": "error", "message": "gone", "details": {"error": "DeviceNotRegistered"}},
            {"status": "error", "message": "slow", "details": {"error": "MessageRateExceeded"}},
            {"status": "error", "message": "ExponentPushToken[d] is odd", "details": {"error": "ExponentPushToken[d]"}},
        ]})

    pruned, refused = [], Counter()

    async def prune(tokens):
        pruned.extend(tokens)

    messages = [{"app": "push", "to": "a"}, {"app": "push", "to": "b"}, {"app": "push", "to": "c"}, {"app": "push", "to": "d"}]
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        assert await expo_push("expo-secret", client, prune)(messages, refused) == 1
    assert pruned == ["b"]
    assert refused == {"DeviceNotRegistered": 1, "MessageRateExceeded": 1, "unknown": 1}


@pytest.mark.asyncio
async def test_expo_push_counts_nothing_when_expo_rejects_the_request():
    transport = httpx.MockTransport(lambda _r: httpx.Response(401, json={}))
    async with httpx.AsyncClient(transport=transport) as client:
        refused = Counter()
        assert await expo_push("bad", client)([{"app": "push", "to": "a"}], refused) == 0
        assert refused == {"http_401": 1}


@pytest.mark.asyncio
async def test_expo_push_saves_ok_tickets_for_the_receipt_check():
    def handler(_request):
        return httpx.Response(200, json={"data": [
            {"status": "ok", "id": "r1"},
            {"status": "error", "details": {"error": "DeviceNotRegistered"}},
        ]})

    saved = []

    async def remember(pairs):
        saved.extend(pairs)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        await expo_push("expo-secret", client, None, remember)([{"app": "push", "to": "a"}, {"app": "push", "to": "b"}])
    assert saved == [("r1", "a", "push")]


@pytest.mark.asyncio
async def test_check_receipts_prunes_a_token_gone_after_the_ticket():
    redis = FakeRedis(decode_responses=True)
    sent = 1_000_000.0
    await redis.zadd(RECEIPTS_KEY, {"r1|a": sent, "r2|b": sent, "r3|c": sent + RECEIPT_AFTER, "old|d": sent - RECEIPT_KEEP})
    seen = []

    def handler(request):
        seen.append(request)
        return httpx.Response(200, json={"data": {
            "r1": {"status": "ok"},
            "r2": {"status": "error", "details": {"error": "DeviceNotRegistered"}},
        }})

    pruned = []

    async def prune(tokens):
        pruned.extend(tokens)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        assert await check_receipts("expo-secret", client, redis, prune, now=sent + RECEIPT_AFTER) == 1
    assert pruned == ["b"]
    assert str(seen[0].url) == EXPO_RECEIPTS
    assert sorted(json.loads(seen[0].content)["ids"]) == ["r1", "r2"]
    assert await redis.zrange(RECEIPTS_KEY, 0, -1) == ["r3|c"]


@pytest.mark.asyncio
async def test_check_receipts_keeps_tickets_when_expo_fails():
    redis = FakeRedis(decode_responses=True)
    await redis.zadd(RECEIPTS_KEY, {"r1|a": 0})

    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda _r: httpx.Response(503))) as client:
        assert await check_receipts("expo-secret", client, redis, lambda _t: None, now=RECEIPT_AFTER) == 0
    assert await redis.zrange(RECEIPTS_KEY, 0, -1) == ["r1|a"]


@pytest.mark.asyncio
async def test_check_receipts_keeps_a_ticket_expo_has_no_receipt_for_yet():
    redis = FakeRedis(decode_responses=True)
    await redis.zadd(RECEIPTS_KEY, {"r1|a": 0, "late|b": 0})
    pruned = []

    async def prune(tokens):
        pruned.extend(tokens)

    def first(_request):
        return httpx.Response(200, json={"data": {"r1": {"status": "ok"}}})

    async with httpx.AsyncClient(transport=httpx.MockTransport(first)) as client:
        await check_receipts("expo-secret", client, redis, prune, now=RECEIPT_AFTER)
    assert await redis.zrange(RECEIPTS_KEY, 0, -1, withscores=True) == [("late|0.0|b", RECEIPT_AFTER)]

    def later(_request):
        return httpx.Response(200, json={"data": {
            "late": {"status": "error", "details": {"error": "DeviceNotRegistered"}}}})

    async with httpx.AsyncClient(transport=httpx.MockTransport(later)) as client:
        assert await check_receipts("expo-secret", client, redis, prune, now=RECEIPT_AFTER + 300) == 0
        assert await check_receipts("expo-secret", client, redis, prune, now=2 * RECEIPT_AFTER) == 1
    assert pruned == ["b"]
    assert await redis.zrange(RECEIPTS_KEY, 0, -1) == []


@pytest.mark.asyncio
async def test_tickets_without_a_receipt_go_to_the_back_and_do_not_starve_newer_ones(monkeypatch):
    import app.workers.handlers.notify as notify

    monkeypatch.setattr(notify, "RECEIPT_BATCH", 2)
    redis = FakeRedis(decode_responses=True)
    await redis.zadd(RECEIPTS_KEY, {"s1|0|a": 0, "s2|0|b": 1, "new|5|c": 5})
    asked = []

    def silent(request):
        asked.append(sorted(json.loads(request.content)["ids"]))
        return httpx.Response(200, json={"data": {}})

    async with httpx.AsyncClient(transport=httpx.MockTransport(silent)) as client:
        await check_receipts("expo-secret", client, redis, lambda _t: None, now=RECEIPT_AFTER + 10)
        await check_receipts("expo-secret", client, redis, lambda _t: None, now=RECEIPT_AFTER + 20)
    assert asked == [["s1", "s2"], ["new"]], "the two slow tickets wait their turn again"
    assert len(await redis.zrange(RECEIPTS_KEY, 0, -1)) == 3


@pytest.mark.asyncio
async def test_a_ticket_without_a_receipt_is_dropped_a_day_after_its_send():
    redis = FakeRedis(decode_responses=True)
    await redis.zadd(RECEIPTS_KEY, {"slow|0|a": RECEIPT_KEEP})
    seen = []

    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda r: seen.append(r) or httpx.Response(200, json={"data": {}}))) as client:
        assert await check_receipts("expo-secret", client, redis, lambda _t: None, now=RECEIPT_KEEP + RECEIPT_AFTER) == 0
    assert seen == []
    assert await redis.zrange(RECEIPTS_KEY, 0, -1) == []


@pytest.mark.asyncio
async def test_remember_keeps_the_send_time_in_the_member():
    redis = FakeRedis(decode_responses=True)
    await remember_tickets(redis)([("t1", "ExponentPushToken[x]", "push")])
    [(member, score)] = await redis.zrange(RECEIPTS_KEY, 0, -1, withscores=True)
    ticket, sent, to, app = member.split("|")
    assert (ticket, to, app) == ("t1", "ExponentPushToken[x]", "push") and float(sent) == score


class RecordingQuery(NotifyQuery):
    def __init__(self):
        super().__init__()
        self.fetched = []

    async def fetch(self, sql, *args):
        self.fetched.append(args)
        return await super().fetch(sql, *args)


@pytest.mark.asyncio
@pytest.mark.parametrize("extra,kind,source", [
    ({"source": "bot"}, "OFFER", "bot"),
    ({}, "AI_DONE", "bot"),  # a job queued before the field existed
    ({}, "OFFER", "push"),
])
async def test_notify_handler_stores_source_and_filters_devices_by_it(extra, kind, source):
    db = RecordingQuery()
    payload = {**notify_job(FIRST)["payload"], "kind": kind, **extra}

    async def push(messages, refused):
        return len(messages)

    await make_notify(lambda: db, push)(type("C", (), {"job": {"payload": payload}})())
    assert db.rows[NOTE][-1] == source
    assert db.fetched == [(USER, source, None)]


@pytest.mark.asyncio
async def test_notify_gives_push_bot_devices_the_target_as_navigate():
    class TwoApps(NotifyQuery):
        async def fetch(self, sql, *args):
            return [{"token": "push-app", "app": "push"}, {"token": "bot-app", "app": "push-bot"}]

    pushed = []

    async def push(messages, refused):
        pushed.extend(messages)
        return len(messages)

    job = notify_job(FIRST)
    job["payload"]["kind"] = "AI_DONE"
    job["payload"]["target"] = {"kind": "bot", "id": "b/1"}
    await make_notify(lambda: TwoApps(), push)(SimpleNamespace(job=job))
    assert {m["to"]: m["data"] for m in pushed} == {
        "push-app": {"kind": "bot", "id": "b/1"},
        "bot-app": {"kind": "bot", "id": "b/1", "navigate": "/bots/b%2F1"},
    }


@pytest.mark.parametrize("target,expected", [
    ({"kind": "code_session", "id": "c1"}, "/code/c1"),
    ({"kind": "bot", "id": "b1"}, "/bots/b1"),
    ({"kind": "posting", "id": "p1"}, "/notification/posting/p1"),
])
def test_navigate_of_matches_core_rule(target, expected):
    assert navigate_of(target) == expected


def test_push_app_devices_get_no_navigate():
    assert data_for("push", {"kind": "bot", "id": "b1"}) == {"kind": "bot", "id": "b1"}


@pytest.mark.asyncio
async def test_notify_job_app_selects_only_that_apps_devices():
    db = RecordingQuery()
    payload = {**notify_job(FIRST)["payload"], "app": "push-bot"}

    async def push(messages, refused):
        return len(messages)

    await make_notify(lambda: db, push)(type("C", (), {"job": {"payload": payload}})())
    assert db.fetched == [(USER, "push", "push-bot")]


def by_project(answers):
    """Expo with two projects: `answers` gives the response per token, and a request that mixes tokens is refused."""
    seen = []

    def handler(request):
        messages = json.loads(request.content)
        seen.append(messages)
        if len(messages) != 1:
            return httpx.Response(400, json={"errors": [{"code": "PUSH_TOO_MANY_EXPERIENCE_IDS"}]})
        return answers[messages[0]["to"]]
    return seen, handler


def ok(ticket):
    return httpx.Response(200, json={"data": [{"status": "ok", "id": ticket}]})


class TwoDevices(NotifyQuery):
    async def fetch(self, sql, *args):
        return [{"token": "push-app", "app": "push"}, {"token": "bot-app", "app": "push-bot"}]


async def notify_two_devices(answers):
    seen, handler = by_project(answers)
    query = TwoDevices()
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        result = await make_notify(lambda: query, expo_push("", client))(SimpleNamespace(job=notify_job(FIRST)))
    return seen, query, result


@pytest.mark.asyncio
async def test_one_user_with_a_device_of_each_app_gets_two_requests_and_both_pushes():
    seen, query, result = await notify_two_devices({"push-app": ok("t1"), "bot-app": ok("t2")})
    assert [[message["to"] for message in messages] for messages in seen] == [["push-app"], ["bot-app"]]
    assert not any("app" in message for messages in seen for message in messages)
    assert result == {"notificationId": str(NOTE), "pushed": 2}
    assert NOTE in query.pushed_at


@pytest.mark.asyncio
@pytest.mark.parametrize("status,code", [(400, "http_400"), (503, "unavailable")])
@pytest.mark.parametrize("bad,good", [("push-app", "bot-app"), ("bot-app", "push-app")])
async def test_a_refused_request_for_one_app_does_not_stop_the_other(status, code, bad, good):
    seen, _, result = await notify_two_devices({bad: httpx.Response(status, json={}), good: ok("t")})
    assert len(seen) == 2
    assert result == {"notificationId": str(NOTE), "pushed": 1, "refused": {code: 1}}


@pytest.mark.asyncio
async def test_a_refused_push_is_recorded_as_a_failure_and_never_as_sent():
    refused = httpx.Response(400, json={})
    _, query, result = await notify_two_devices({"push-app": refused, "bot-app": refused})
    assert result == {"notificationId": str(NOTE), "pushed": 0, "refused": {"http_400": 2}}
    assert query.pushed_at == {}


@pytest.mark.asyncio
async def test_a_device_of_an_unknown_app_is_skipped_and_logged_without_its_token(caplog):
    seen, handler = by_project({"push-app": ok("t1")})
    refused = Counter()
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        assert await expo_push("", client)([
            {"app": "push", "to": "push-app"}, {"app": "other", "to": "secret-token"}, {"to": "secret-token-2"}], refused) == 1
    assert [[message["to"] for message in messages] for messages in seen] == [["push-app"]]
    assert refused == {"unknown_app": 2}
    assert "2 devices skipped, their app is unknown" in caplog.text
    assert "secret-token" not in caplog.text


def refusal_lines(caplog):
    return [json.loads(record.getMessage()) for record in caplog.records
            if record.getMessage().startswith('{"event":"push.')]


def refusal(code, app, event="push.refused"):
    return {"event": event, "level": "warning", "code": code, "app": app}


def error(code, token):
    return {"status": "error", "message": f"{token} was refused", "details": {"error": code}}


@pytest.mark.asyncio
async def test_a_refused_ticket_logs_its_code_and_app_only(caplog):
    first, second = "ExponentPushToken[secret-a]", "ExponentPushToken[secret-b]"
    _, handler = by_project({
        first: httpx.Response(200, json={"data": [error("InvalidCredentials", first)]}),
        second: httpx.Response(200, json={"data": [error("MessageRateExceeded", second)]}),
    })
    caplog.set_level("INFO")
    with bind_trace_id("trace-of-the-job"):
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            await expo_push("", client)(
                [{"app": "push", "to": first}, {"app": "push-bot", "to": second}])
    assert refusal_lines(caplog) == [
        refusal("InvalidCredentials", "push"), refusal("MessageRateExceeded", "push-bot")]
    assert not any(part in caplog.text for part in ("secret-a", "secret-b", "ExponentPushToken"))


@pytest.mark.asyncio
async def test_a_failed_delivery_logs_the_app_of_its_ticket(caplog):
    redis = FakeRedis(decode_responses=True)
    token = "ExponentPushToken[secret-a]"

    def handler(request):
        if str(request.url) == EXPO_PUSH:
            return ok("t1")
        return httpx.Response(200, json={"data": {"t1": error("InvalidCredentials", token),
                                                  "not-asked": error("InvalidCredentials", token)}})

    caplog.set_level("INFO")
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        await expo_push("", client, None, remember_tickets(redis))([{"app": "push", "to": token}])
        [(_, sent)] = await redis.zrange(RECEIPTS_KEY, 0, -1, withscores=True)
        await check_receipts("", client, redis, lambda _t: None, now=sent + RECEIPT_AFTER)
    assert refusal_lines(caplog) == [refusal("InvalidCredentials", "push", "push.undelivered")]
    assert "secret-a" not in caplog.text and "ExponentPushToken" not in caplog.text


@pytest.mark.asyncio
@pytest.mark.parametrize("member,app", [
    ("r1|tok", "unknown"), ("r1|0|tok", "unknown"), ("r1|0|tok|push", "push")])
async def test_every_member_shape_prunes_the_plain_token(caplog, member, app):
    redis = FakeRedis(decode_responses=True)
    await redis.zadd(RECEIPTS_KEY, {member: 0})
    pruned = []

    async def prune(tokens):
        pruned.extend(tokens)

    answer = httpx.Response(200, json={"data": {"r1": error("DeviceNotRegistered", "tok")}})
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda _r: answer)) as client:
        assert await check_receipts("", client, redis, prune, now=RECEIPT_AFTER) == 1
    assert pruned == ["tok"]
    assert refusal_lines(caplog) == [refusal("DeviceNotRegistered", app, "push.undelivered")]


@pytest.mark.asyncio
@pytest.mark.parametrize("member,kept", [
    ("r1|0.0|tok|push-bot", "r1|0.0|tok|push-bot"), ("r1|tok", "r1|0.0|tok")])
async def test_a_waiting_ticket_keeps_its_app_and_token(member, kept):
    redis = FakeRedis(decode_responses=True)
    await redis.zadd(RECEIPTS_KEY, {member: 0})
    silent = httpx.MockTransport(lambda _r: httpx.Response(200, json={"data": {}}))
    async with httpx.AsyncClient(transport=silent) as client:
        await check_receipts("", client, redis, lambda _t: None, now=RECEIPT_AFTER)
    assert await redis.zrange(RECEIPTS_KEY, 0, -1) == [kept]


@pytest.mark.asyncio
@pytest.mark.parametrize("answer,code", [
    (httpx.Response(400, json={}), "http_400"),
    (httpx.Response(503, json={}), "unavailable"),
    (httpx.Response(200, text="<html>"), "unreadable_answer"),
])
async def test_a_refused_request_logs_one_line_per_message_with_its_app(caplog, answer, code):
    def handler(request):
        return answer if json.loads(request.content)[0]["to"].startswith("bot") else ok("t")

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        await expo_push("", client)([{"app": "push", "to": "a"}, {"app": "push-bot", "to": "bot-1"},
                                     {"app": "push-bot", "to": "bot-2"}])
    assert refusal_lines(caplog) == [refusal(code, "push-bot")] * 2
