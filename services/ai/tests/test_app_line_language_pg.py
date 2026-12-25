"""The app's own lines (thinking, waiting, a tool's line) follow the app that sent the message; the
answer follows the person. Real Postgres (BILLING_PG_URL), the queued turn and its stored rows."""

from __future__ import annotations

import asyncio
import json
import os
import re
from dataclasses import replace
from uuid import uuid4

import pytest

from app.domain.chat_turns import bot_turn_events
from app.harness.personal.tools import enabled_personal_tools
from app.harness.registry import REGISTRY
from app.harness.reply_lang import english_note
from tests.provider_turn import Provider, answer, chat, shorten, tool_call

_HANGUL = re.compile(r"[가-힣]")


@pytest.fixture
async def pool():
    url = os.environ.get("BILLING_PG_URL")
    if not url:
        pytest.skip("BILLING_PG_URL not set")
    asyncpg = pytest.importorskip("asyncpg")
    made = await asyncpg.create_pool(url, min_size=1, max_size=4)
    yield made
    await made.close()


@pytest.fixture(autouse=True)
def tasks_on(monkeypatch):
    """The task tools, whatever the process started with: the registry is built once."""
    monkeypatch.setenv("BOT_TASKS_ENABLED", "true")
    monkeypatch.setitem(
        REGISTRY, "personal", replace(REGISTRY["personal"], tools=enabled_personal_tools()))


async def _bot_thread(person) -> None:
    """Status lines go to a bot's thread only."""
    # A person has one Push Bot; making the person may have made it.
    bot = await person.pool.fetchval(
        "SELECT id FROM bots WHERE user_id = $1 AND kind = 'push'", person.user)
    if bot is None:
        bot = uuid4()
        await person.pool.execute(
            "INSERT INTO bots (id, user_id, kind, company_name, display_name) "
            "VALUES ($1, $2, 'push', '', 'Push Bot')", bot, person.user)
    await person.pool.execute(
        "UPDATE conversations SET bot_id = $2 WHERE id = $1", person.conversation, bot)


async def _turn(person, text: str, app: str, **more):
    """One job as core writes it, with the app's language; the stored rows of its events."""
    job = await person.send(text)
    await person.pool.execute(
        "UPDATE ai_jobs SET payload = payload || $2::jsonb WHERE id = $1",
        job, json.dumps({"lang": app, **more}))
    # Core also writes the person's row; a later turn without words reads it for the language.
    if text and not more.get("system_note"):
        await person.pool.execute(
            "INSERT INTO messages (id, user_id, conversation_id, role, text) "
            "VALUES ($1, $2, $3, 'USER', $4)", uuid4(), person.user, person.conversation, text)
    assert await asyncio.wait_for(person.work(), 20) == "done"
    rows = await person.pool.fetch(
        "SELECT type, payload FROM chat_events WHERE job_id = $1 ORDER BY id", job)
    return [(row["type"], json.loads(row["payload"])) for row in rows]


def _lines(events) -> list[str]:
    return [str(body[key]) for kind, body in events if kind in ("status", "tool")
            for key in ("text", "label", "summary") if body.get(key)]


def _assert_lines(events, app: str) -> None:
    lines = _lines(events)
    assert {kind for kind, _ in events} >= {"status", "tool"}, events
    wrong = [line for line in lines if bool(_HANGUL.search(line)) is (app == "en")]
    assert wrong == [], lines


@pytest.mark.parametrize(("app", "text", "answered"), [
    ("ko", "What can you do for me?", "en"),
    ("en", "할 일 목록 보여 줘", "ko"),
    ("en", "Show me my task list. Reply in Korean.", "ko"),
    ("ko", "할 일 목록 보여 줘", "ko"),
    ("en", "Show me my task list", "en"),
])
async def test_lines_follow_the_app_and_the_answer_the_person(
        pool, monkeypatch, app, text, answered):
    shorten(monkeypatch)
    async with Provider(tool_call("list_tasks", "{}"), answer("ok")) as provider:
        person = await chat(pool, provider.url)
        await _bot_thread(person)
        events = await _turn(person, text, app)
        # Read again after a reload: the finished turn says the tool's line as it was said live.
        stored = await pool.fetch(
            "SELECT e.id, e.type, e.payload, e.created_at FROM chat_events e JOIN ai_jobs j "
            "ON j.id = e.job_id WHERE j.conversation_id = $1 ORDER BY e.id", person.conversation)
    _assert_lines(events, app)
    again = bot_turn_events([dict(row) for row in stored], {}, False)
    said = [(e["label"], e["summary"]) for e in again if e["type"] == "tool"]
    assert said and said == [
        (body["label"], body["summary"]) for kind, body in events if kind == "tool"]
    assert any(kind == "status" and body["text"] == {"en": "Thinking", "ko": "생각 중"}[app]
               for kind, body in events), events
    system = "\n".join(str(m["content"]) for m in provider.asked[0]["messages"]
                       if m["role"] == "system")
    assert (english_note() in system) is (answered == "en")


@pytest.mark.parametrize("later", ["card", "followup"])
async def test_a_tap_and_a_followup_in_an_english_app_after_a_korean_message(
        pool, monkeypatch, later):
    shorten(monkeypatch)
    async with Provider(answer("네")) as provider:
        person = await chat(pool, provider.url)
        await _bot_thread(person)
        if later == "followup":
            await _turn(person, "지난번 일 기억해 줘", "en")
            provider.then(tool_call("list_tasks", "{}"), answer("확인했어요."))
            events = await _turn(person, "예약한 확인을 해 줘", "en",
                                 system_note=True, origin="routine")
        else:
            provider.then(tool_call("upsert_task", '{"title": "이력서 고치기"}'), answer("했어요."))
            await _turn(person, "할 일 추가해 줘: 이력서 고치기", "en", access_mode="ALWAYS_ASK")
            card = await pool.fetchval(
                "SELECT id FROM approvals WHERE user_id = $1 AND status = 'PENDING'", person.user)
            provider.then(answer("했어요."))
            events = await _turn(person, "", "en", access_mode="ALWAYS_ASK",
                                 resume={"approvalId": str(card), "optionId": "approve"})
    _assert_lines(events, "en")
    assert english_note() not in str(provider.asked[-1]["messages"])
