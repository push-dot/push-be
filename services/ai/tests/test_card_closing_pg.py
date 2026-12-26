"""Which open cards a new message or a tap closes: two conversations hold cards of every kind, open and decided, and
only the named conversation's open ones change. Real Postgres (BILLING_PG_URL); plus the pure checks around a card."""

from __future__ import annotations

import os
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from uuid import uuid4

import pytest
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage

from app.browser.site_session import SiteSession
from app.domain import entities as ent
from app.harness import runtime_cards as cards
from app.harness.approvals import card_options, insert_chat_approval
from app.harness.personal.code_session import OPEN_CODE_GATE
from app.harness.policy import Exposure, Tier
from app.harness.write_gate import _exposure, _given_text, _placeholders
from tests import test_cov_svc_fakes as f
from tests.test_cov_svc_approval import A, _raises, _run, _svc

URL = os.environ.get("BILLING_PG_URL", "")

# name -> (kind, has a job, tool_args)
KINDS = {
    "gate": ("RESUME_GATE", True, None),
    "tool": ("TOOL_ACTION", False, None),
    "offer": ("CHECK_OFFER", True, None),
    "plain": ("DOCUMENT_EDIT", False, None),
    "code": ("DOCUMENT_EDIT", False, {"gate": OPEN_CODE_GATE}),
}


@pytest.fixture
async def db():
    if not URL:
        pytest.skip("BILLING_PG_URL is not set")
    asyncpg = pytest.importorskip("asyncpg")
    from app.db import DB, _init_conn

    conn = await asyncpg.connect(URL)
    await _init_conn(conn)
    tx = conn.transaction()
    await tx.start()
    try:
        yield DB(conn)
    finally:
        await tx.rollback()
        await conn.close()


async def put(db, table, **values):
    slots = ", ".join(f"${n}" for n in range(1, len(values) + 1))
    await db.q().execute(f"INSERT INTO {table} ({', '.join(values)}) VALUES ({slots})", *values.values())


async def two_conversations(db):
    """{(conversation name, card name, status): card id} and {conversation name: id}."""
    made, talks = {}, {}
    for talk in ("mine", "theirs"):
        user, talks[talk] = uuid4(), uuid4()
        await put(db, "users", id=user, provider="test", provider_subject=str(user), display_name="u")
        await put(db, "conversations", id=talks[talk], user_id=user)
        for name, (kind, has_job, args) in KINDS.items():
            for status in ("PENDING", "APPROVED"):
                job = uuid4() if has_job else None
                if job:
                    await put(db, "ai_jobs", id=job, type="chat", queue="q:chat", user_id=user, status="DONE",
                              max_attempts=1, payload={})
                card = made[talk, name, status] = uuid4()
                await put(db, "approvals", id=card, user_id=user, conversation_id=talks[talk], kind=kind,
                          target_id=card, payload_hash="h", status=status, tool_args=args, job_id=job)
    return made, talks


async def changed(db, made):
    """{(conversation, card): new status} of the cards that are not as they were made."""
    now = {r["id"]: r["status"] for r in await db.q().fetch(
        "SELECT id, status FROM approvals WHERE id = ANY($1::uuid[])", list(made.values()))}
    return {(talk, name, was): now[card] for (talk, name, was), card in made.items() if now[card] != was}


def mine(*names, to):
    return {("mine", name, "PENDING"): to for name in names}


async def test_a_new_message_closes_only_this_conversations_code_card(db):
    made, talks = await two_conversations(db)

    await cards._close_code_cards(db, talks["mine"])

    assert await changed(db, made) == mine("code", to="SUPERSEDED")


async def test_a_new_message_passes_by_only_this_conversations_choice_cards(db):
    made, talks = await two_conversations(db)

    await cards._supersede_choices(db, talks["mine"])

    assert await changed(db, made) == mine("gate", to="SUPERSEDED")


async def test_a_new_message_rejects_only_this_conversations_waiting_work(db):
    made, talks = await two_conversations(db)

    await cards._reject_waiting(db, talks["mine"])

    assert await changed(db, made) == mine("tool", "offer", to="REJECTED")


@pytest.mark.parametrize(("name", "to"), [("gate", "SUPERSEDED"), ("tool", "REJECTED")])
async def test_leaving_a_card_closes_that_card_only_while_it_is_open(db, name, to):
    made, talks = await two_conversations(db)

    await cards._close_card(db, made["mine", name, "PENDING"], talks["mine"])
    await cards._close_card(db, made["theirs", name, "APPROVED"], talks["mine"])

    assert await changed(db, made) == mine(name, to=to)


async def test_an_answer_approves_that_card_only_while_it_is_open(db):
    made, _ = await two_conversations(db)
    rejected = made["theirs", "tool", "PENDING"]
    await db.q().execute("UPDATE approvals SET status = 'REJECTED' WHERE id = $1", rejected)

    await cards._answer_gate(db, made["mine", "gate", "PENDING"])
    await cards._answer_gate(db, rejected)

    assert await changed(db, made) == {**mine("gate", to="APPROVED"), ("theirs", "tool", "PENDING"): "REJECTED"}


async def test_a_decided_card_is_not_opened_again_by_a_rerun(db):
    made, talks = await two_conversations(db)
    card = made["mine", "tool", "APPROVED"]
    user = await db.q().fetchval("SELECT user_id FROM approvals WHERE id = $1", card)

    await insert_chat_approval(db, user, talks["mine"], {"id": str(card), "kind": "TOOL_ACTION", "title": "t"}, None)

    assert await changed(db, made) == {}


async def test_only_the_code_button_opens_a_session_from_the_card(db):
    made, _ = await two_conversations(db)
    card = str(made["mine", "code", "PENDING"])

    async def tap(option):
        return await cards._card_tap(db, SimpleNamespace(id="personal"), {"text": ""}, None,
                                     {"approvalId": card, "optionId": option})

    assert await tap("close") is None
    assert (await tap("code"))[3] == card


def test_a_card_accepts_each_option_once_and_none_from_a_row_list():
    event = {"options": [{"id": "a"}, {"id": "a"}],
             "sections": [{"kind": "rows", "options": [{"id": "row"}]}, {"options": [{"id": "b"}]}]}

    assert [o["id"] for o in card_options(event)] == ["a", "b"]


def test_a_placeholder_passes_only_when_the_user_or_a_read_gave_it_word_for_word():
    args = SimpleNamespace(model_dump=lambda **_: {"text": "[이름]"})
    refusal = ToolMessage(content='{"error": "PLACEHOLDER_ARGS", "found": ["[이름]"]}', tool_call_id="1")

    assert _placeholders(args, _given_text({"messages": [refusal]})) == ["[이름]"]
    assert _placeholders(args, _given_text({"messages": [HumanMessage("[이름] 그대로 써")]})) == []


def test_how_far_outside_text_reaches():
    tools = {name: SimpleNamespace(name=name, tier=tier) for name, tier in
             (("open_page", Tier.EXTERNAL_READ), ("get_my_profile", Tier.READ), ("save", Tier.SAFE_WRITE))}

    def turn(tool):
        call = AIMessage(content="", tool_calls=[{"name": tool, "args": {}, "id": tool}])
        return [HumanMessage("hi"), call, ToolMessage(content="x", tool_call_id=tool)]

    def seen(messages, **more):
        return _exposure({"messages": messages, **more}, tools)

    assert seen(turn("open_page")) is Exposure.RUN
    assert seen([*turn("open_page"), HumanMessage("next")]) is Exposure.THREAD
    assert seen(turn("get_my_profile")) is Exposure.NONE
    assert seen(turn("save")) is Exposure.NONE
    assert seen([HumanMessage("hi")], summary="earlier") is Exposure.THREAD
    assert seen([HumanMessage("hi")], others_in_prompt=True) is Exposure.THREAD


async def test_a_project_run_card_cannot_be_bound_to_another_application():
    s = _svc()
    run = s.projects.put(_run(A, uuid4()))

    other = s.applications.put(f.application(A))

    await _raises("NOT_FOUND", s.create(A, ent.APPROVAL_PROJECT_RUN, other.id, run.id, 1))


def test_the_tab_is_the_users_until_the_handover_ends():
    session = SiteSession(None, user_id="u", domain="a.example.com", core=None, context=None, page=None)
    now = datetime.now(UTC)
    session.handover_until = now + timedelta(minutes=1)

    assert session.in_handover(now)
    assert not session.in_handover(now + timedelta(minutes=2))
