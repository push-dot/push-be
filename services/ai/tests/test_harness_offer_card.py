"""The "확인해 볼까요?" card: it stays tappable when the turn ends, and "네" starts one answer.

On a migrated Postgres (BILLING_PG_URL).
"""

from __future__ import annotations

from dataclasses import replace
from typing import ClassVar
from uuid import UUID, uuid4

import pytest
from langchain_core.messages import HumanMessage

from app.harness.jobs import run_queue_turn
from app.harness.personal.tools import enabled_personal_tools
from app.harness.registry import REGISTRY
from app.harness.runtime import HarnessRuntime
from tests import test_bot_tasks_pg as tasks_pg
from tests.harness_fakes import ScriptedLC, managed_ai, service

db, person = tasks_pg.db, tasks_pg.person
pytestmark = tasks_pg.pytestmark

_NOTE = (
    '사용자가 확인 카드에서 "네"를 눌렀어요. 아래 내용을 지금 확인하고 결과를 알려 줘요. '
    "확인 카드를 다시 띄우지 않아요."
)
_TITLE, _QUESTION = "면접 일정", "캘린더에서 확인해 볼까요?"
_OFFER = {
    "name": "offer_check",
    "args": {"title": _TITLE, "question": _QUESTION},
    "id": "c1",
    "type": "tool_call",
}


class _Model(ScriptedLC):
    """Keeps what each call read, and runs `after_tool` before the second answer."""

    seen: ClassVar[list] = []
    after_tool = None

    async def ainvoke(self, messages, **kwargs):
        _Model.seen.append(messages)
        if len(_Model.seen) == 2 and _Model.after_tool is not None:
            await _Model.after_tool()
        return await super().ainvoke(messages, **kwargs)


@pytest.fixture(autouse=True)
def _tasks_on(monkeypatch):
    """offer_check is a tool only while tasks are on; the registry was built at import."""
    monkeypatch.setenv("BOT_TASKS_ENABLED", "true")
    spec = REGISTRY["personal"]
    monkeypatch.setitem(REGISTRY, "personal", replace(spec, tools=enabled_personal_tools()))


async def _chat(db):
    """An agreed user, their Bot's thread, and a service on the real rows."""
    user = await person(db)
    await db.q().execute(
        "INSERT INTO user_consents (user_id, terms_version, age14_at, service_terms_at, "
        "privacy_at) VALUES ($1, '1.4', now(), now(), now())",
        user,
    )
    bot, conv = uuid4(), uuid4()
    await db.q().execute(
        "INSERT INTO bots (id, user_id, kind, display_name) VALUES ($1, $2, 'push', 'Push Bot')",
        bot,
        user,
    )
    await db.q().execute(
        "INSERT INTO conversations (id, user_id, bot_id) VALUES ($1, $2, $3)", conv, user, bot
    )
    svc = service(db)
    svc.graph = HarnessRuntime(svc, model_cls=_Model)
    return svc, user, conv


async def _turn(svc, user, conv, replies: list, **payload) -> list:
    """One queued job; the frames core would stream."""
    ScriptedLC.replies = list(replies)
    _Model.seen.clear()
    frames: list = []

    class _Ctx:
        job: ClassVar[dict] = {
            "id": uuid4(),
            "user_id": user,
            "conversation_id": conv,
            "payload": {"ai": managed_ai(), **payload},
        }

        async def emit(self, kind, body):
            frames.append((kind, body))

    async def cancelled(_job_id):
        return False

    await run_queue_turn(svc, _Ctx(), cancelled)
    return frames


async def _offered(svc, user, conv) -> tuple[str, list]:
    frames = await _turn(
        svc,
        user,
        conv,
        [{"tool_calls": [_OFFER]}, {"content": "원하면 확인할게요"}],
        text="면접이 언제였지",
    )
    [card] = [body for kind, body in frames if kind == "choice"]
    return card["id"], frames


async def test_the_turn_ends_waiting_on_the_card(db):
    _Model.after_tool = None
    card_id, frames = await _offered(*await _chat(db))

    status = [body for kind, body in frames if kind == "status"][-1]
    assert (status["phase"], status["cardId"], status["for"]) == ("waiting", card_id, "answer")
    assert frames.index(("status", status)) > max(
        index for index, (kind, _) in enumerate(frames) if kind == "token"
    )
    kind, done = frames[-1]
    assert kind == "done" and "awaiting" not in done


async def test_an_answered_card_is_not_waited_on(db):
    async def answer():
        await db.q().execute("UPDATE approvals SET status = 'APPROVED' WHERE kind = 'CHECK_OFFER'")

    _Model.after_tool = answer
    _card_id, frames = await _offered(*await _chat(db))
    _Model.after_tool = None

    status = [body for kind, body in frames if kind == "status"][-1]
    assert status["phase"] != "waiting"


def _note(messages: list) -> str:
    return str([m for m in messages if isinstance(m, HumanMessage)][-1].content)


async def test_yes_runs_one_answer_from_a_note(db):
    svc, user, conv = await _chat(db)
    card_id, _ = await _offered(svc, user, conv)
    svc.messages.clear()

    await _turn(
        svc,
        user,
        conv,
        [{"content": "금요일이에요"}],
        resume={"approvalId": card_id, "optionId": "yes"},
    )

    [seen] = _Model.seen
    assert _note(seen) == (f'{_NOTE}\n<data source="offer_card">\n{_TITLE}\n{_QUESTION}\n</data>')
    assert [(m.role, m.text) for m in svc.messages] == [("ASSISTANT", "금요일이에요")]


async def test_card_words_and_a_carried_intent_start_no_flow(db):
    svc, user, conv = await _chat(db)
    card_id = str(uuid4())
    await db.q().execute(
        "INSERT INTO approvals (id, user_id, kind, target_id, payload_hash, status, "
        "conversation_id, title, options, tool_args) VALUES ($1, $2, 'CHECK_OFFER', $1, "
        "repeat('0', 64), 'APPROVED', $3, '포트폴리오 웹사이트 만들어 줘', '[]'::jsonb, "
        '\'{"gate": "offer_check"}\'::jsonb)',
        UUID(card_id),
        user,
        conv,
    )

    await _turn(
        svc,
        user,
        conv,
        [{"content": "확인했어요"}],
        intent="find_postings",
        resume={"approvalId": card_id, "optionId": "yes"},
    )

    [seen] = _Model.seen
    # A card stored before its words were kept in tool_args: the row's title stands in.
    assert '<data source="offer_card">\n포트폴리오 웹사이트 만들어 줘\n</data>' in _note(seen)
    assert [m.text for m in svc.messages] == ["확인했어요"]


async def test_later_calls_no_model(db):
    svc, user, conv = await _chat(db)
    card_id, _ = await _offered(svc, user, conv)
    svc.messages.clear()

    await _turn(svc, user, conv, [], resume={"approvalId": card_id, "optionId": "later"})

    assert _Model.seen == []
    assert svc.messages == []
