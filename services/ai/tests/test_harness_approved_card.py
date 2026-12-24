"""After a tap on the card the tool does it, and the words match. PG tests need BILLING_PG_URL."""

from __future__ import annotations

from uuid import UUID, uuid4

import pytest
from langgraph.types import Command

from app.harness.core_client import CoreError
from app.harness.graph import _tool_event
from app.harness.personal import tools as personal_tools
from app.harness.personal.memories import remember
from app.harness.personal.resume.tools import RESUME_TOOLS
from app.harness.policy import Exposure, Tier
from app.harness.tools import ToolContext, ToolSpec, run_tool
from push_agent.harness.tools import EMPLOYER_TOOLS
from tests import test_bot_own_job_pg as own_job
from tests import test_bot_tasks_pg as tasks_pg
from tests.test_harness_graph import IdArgs, MemApprovals
from tests.test_harness_tool_result import _call, _graph, _input, _results, _run

db = tasks_pg.db
DONE = "사용자가 카드에서 승인했고 이미 끝난 일이에요. 카드에서 확인해 달라고 말하지 않아요."
NOT_DONE = "사용자가 승인했지만 실행되지 않았어요. 됐다고 말하지 말고 이유를 짧게 말해요."
UNKNOWN = (
    "실행됐는지 확인되지 않았어요. 됐다고 말하지 말고 다시 하지도 말고, 확인되지 않았다고 말해요."
)
FINISHED = "이 기억을 지웠어요"
# Fixed ids: some random ones read as a bank account to outbound_guard.
FIRST = UUID("aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa")
SECOND = UUID("bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb")


def _tools(*names):
    return [tool for tool in personal_tools.PERSONAL_TOOLS if tool.name in names]


async def _preference(db, user, text, new_id):
    """Saved under a known id."""
    await db.q().execute(
        "UPDATE user_consents SET conversation_memory = true WHERE user_id = $1", user
    )
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr("app.harness.personal.memories.uuid4", lambda: new_id)
        saved = await remember(db, user, text, kind="preference", user_request=True)
    assert saved["memory_id"] == str(new_id)


async def _ids(db, user):
    rows = await db.q().fetch("SELECT id FROM user_memories WHERE user_id = $1", user)
    return {row["id"] for row in rows}


def _forget(call_id, memory_id):
    return _call("forget_memory", call_id, memory_id=str(memory_id))


async def _asked(db, *replies):
    """A turn that recalls, then asks to forget FIRST: it stops at the card."""
    user = await own_job.agreed(db)
    conv = await tasks_pg.conversation(db, user)
    await _preference(db, user, "짧게 답하는 걸 좋아해요", FIRST)
    await _preference(db, user, "존댓말을 좋아해요", SECOND)
    graph, model = _graph(
        _tools("recall_memories", "forget_memory"),
        [
            {"tool_calls": [_call("recall_memories", "c1")]},
            {"tool_calls": [_forget("c2", FIRST)]},
            *replies,
            {"content": "ok"},
        ],
        db,
    )
    events = await _run(graph, _input(user, conv, await own_job.job(db, user, conv)))
    [card] = [event for event in events if event["type"] == "approval"]
    return user, graph, model, card


async def _answer(graph, option="approve"):
    return await _run(graph, Command(resume={"option_id": option}))


def _last(events, name="forget_memory"):
    return [e for e in events if e.get("type") == "tool" and e["name"] == name][-1]


@tasks_pg.pytestmark
async def test_approving_the_card_forgets_the_preference(db):
    user, graph, model, card = await _asked(db)
    assert "짧게 답하는 걸 좋아해요" in str(card)
    events = await _answer(graph)
    assert await _ids(db, user) == {SECOND}
    assert (_last(events)["state"], _last(events)["summary"]) == ("ok", FINISHED)
    assert _results(model)["c2"]["note"] == DONE


@tasks_pg.pytestmark
async def test_rejecting_the_card_keeps_the_memory(db):
    user, graph, model, _card = await _asked(db)
    events = await _answer(graph, "reject")
    assert await _ids(db, user) == {FIRST, SECOND}
    assert (_last(events)["state"], _last(events)["status"]) == ("err", "cancelled")
    assert FINISHED not in str(events)
    assert "note" not in _results(model)["c2"]


@tasks_pg.pytestmark
async def test_a_memory_changed_after_the_card_stays(db):
    user, graph, model, _card = await _asked(db)
    await db.q().execute(
        "UPDATE user_memories SET text = '길게 답해 주세요', "
        "updated_at = now() + interval '1 minute' "
        "WHERE id = $1",
        FIRST,
    )
    events = await _answer(graph)
    assert await _ids(db, user) == {FIRST, SECOND}
    assert _last(events)["state"] == "err"
    result = _results(model)["c2"]
    assert (result["reason"], result["note"]) == ("CHANGED", NOT_DONE)


@tasks_pg.pytestmark
async def test_the_tap_covers_one_call_and_the_next_gets_its_own_card(db):
    user, graph, _model, _card = await _asked(db, {"tool_calls": [_forget("c3", SECOND)]})
    events = await _answer(graph)
    assert [e["type"] for e in events if e.get("type") == "approval"] == ["approval"]
    assert await _ids(db, user) == {SECOND}


@tasks_pg.pytestmark
@pytest.mark.parametrize(
    "fields",
    [{"origin": "check"}, {"origin": "routine"}, {"exposure": Exposure.RUN}],
    ids=["check", "routine", "after-a-read"],
)
async def test_without_a_card_a_preference_stays(db, fields):
    user = await own_job.agreed(db)
    await _preference(db, user, "짧게 답하는 걸 좋아해요", FIRST)
    ctx = ToolContext(
        user_id=str(user),
        company_id=None,
        conversation_id=str(uuid4()),
        job_id=str(uuid4()),
        tool_call_id="c1",
        db=db,
        core=object(),
        **fields,
    )
    [tool] = _tools("forget_memory")
    result, ok = await run_tool(tool, ctx, tool.args_model(memory_id=FIRST))
    assert (result["reason"], ok) == ("USER_ONLY", False)
    assert await _ids(db, user) == {FIRST}


@tasks_pg.pytestmark
async def test_approved_without_a_card_row_deletes_nothing(db):
    user = await own_job.agreed(db)
    await _preference(db, user, "짧게 답하는 걸 좋아해요", FIRST)
    ctx = ToolContext(
        user_id=str(user),
        company_id=None,
        conversation_id=str(uuid4()),
        job_id=str(uuid4()),
        tool_call_id="c1",
        db=db,
        core=object(),
        approved=True,
    )
    [tool] = _tools("forget_memory")
    result, ok = await run_tool(tool, ctx, tool.args_model(memory_id=FIRST))
    assert (result, ok) == ({"forgotten": False}, False)
    assert await _ids(db, user) == {FIRST}


# name, result, what write_done must say: the event is "ok" only for True.
_RESULTS = [
    *[
        (name, {"error": "CONFLICT"}, False)
        for name in sorted(
            {
                tool.name
                for tool in [*personal_tools.PERSONAL_TOOLS, *EMPLOYER_TOOLS, *RESUME_TOOLS]
                if tool.tier in (Tier.SAFE_WRITE, Tier.RISKY_WRITE)
            }
        )
    ],
    ("forget_memory", {"forgotten": False}, False),
    ("remember", {"saved": False, "reason": "TOMBSTONE"}, False),
    ("write_memory_topic", {"saved": False}, False),
    ("edit_document", {"error": "NOTHING_TO_CHANGE"}, False),
    ("edit_document", {"skipped": True}, False),
    ("open_code_session", {"error": "ALREADY_OPENED"}, True),
    ("site_open", {"status": "busy"}, False),
    ("site_click", {"status": "needs_approval"}, False),
    ("site_click", {"status": "left_site"}, None),
    ("site_type", {"status": "needs_approval"}, True),
    ("site_select", {"status": "blocked", "reason": "captcha"}, None),
    ("site_upload", {"status": "file_not_found"}, False),
    ("site_submit", {"status": "blocked", "submitted": False}, False),
    ("site_submit", {"status": "left_site", "submitted": True}, True),
    ("site_fill_secret", {"filled": False, "reason": "no_value"}, False),
    ("site_close", {"status": "no_session"}, True),
    ("fill_form", {"status": "refused", "reason": "BAD_FIELDS"}, False),
    ("submit_form", {"status": "changed"}, False),
    ("bookmark_posting", {"status": "blocked"}, True),
    ("prepare_interview", {"status": "SUCCEEDED", "error": None}, True),
]


@pytest.mark.parametrize(("name", "answer", "done"), _RESULTS)
async def test_a_write_that_did_nothing_is_not_shown_as_finished(name, answer, done):
    async def run(ctx, args):
        return answer

    tool = ToolSpec(name, Tier.SAFE_WRITE, IdArgs, run, lambda _args: "저장해요")
    ctx = ToolContext("u", None, "c", "j", "t", None, None)
    result, ok = await run_tool(tool, ctx, IdArgs(id="p1"))
    event = _tool_event(name, "ok" if ok else "err", "저장해요", "SAFE_WRITE", result)
    assert ok is (done is True)
    assert (event["summary"] == "저장해요") is (done is not True)


@pytest.mark.parametrize(
    ("name", "answer", "note"),
    [
        ("follow", CoreError(409, "CONFLICT", ""), NOT_DONE),
        ("site_upload", {"status": "blocked", "reason": "captcha"}, UNKNOWN),
        ("copy", {"note": "원본은 그대로예요."}, f"원본은 그대로예요. {DONE}"),
    ],
    ids=["core-error", "unknown", "keeps-the-tool-note"],
)
async def test_the_note_after_an_approved_card(name, answer, note):
    async def run(ctx, args):
        if isinstance(answer, Exception):
            raise answer
        return answer

    tool = ToolSpec(name, Tier.RISKY_WRITE, IdArgs, run, lambda _args: "보내요")
    graph, model = _graph(
        [tool], [{"tool_calls": [_call(name, "c1", id="p1")]}, {"content": "ok"}], MemApprovals()
    )
    await _run(graph, _input(UUID(int=2), "conv-1", "job-1"))
    events = await _answer(graph)
    assert _last(events, name)["state"] == ("ok" if note.endswith(DONE) else "err")
    assert _results(model)["c1"]["note"] == note


@pytest.mark.parametrize(("option", "note"), [("apply", DONE), ("skip", None)])
async def test_the_document_card(monkeypatch, option, note):
    async def hunks(ctx, args, found):
        return found

    async def apply(core, user_id, diff, target=None):
        return {}

    monkeypatch.setattr(personal_tools, "_page_hunks", hunks)
    monkeypatch.setattr(personal_tools, "apply_edit", apply)
    edit = _call("edit_document", "c1", document_id=str(FIRST), before="가", after="나")
    graph, model = _graph(
        _tools("edit_document"), [{"tool_calls": [edit]}, {"content": "ok"}], MemApprovals()
    )
    await _run(graph, {**_input(UUID(int=2), "conv-1", "job-1"), "access_mode": "ALWAYS_ASK"})
    events = await _answer(graph, option)
    assert _last(events, "edit_document")["state"] == ("ok" if note else "err")
    assert _results(model)["c1"].get("note") == note
