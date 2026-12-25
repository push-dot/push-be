"""update_application_stage moves the user's own application with an old -> new card."""

from __future__ import annotations

import json
from uuid import uuid4

import httpx
import pytest
from pydantic import ValidationError

import app.harness.personal.tools as tools
from app.domain.access_mode import AccessMode
from app.harness.approval import approval_conversation_id
from app.harness.core_client import CoreClient
from app.harness.personal import card_rows, tool_args
from app.harness.policy import Tier
from app.harness.tools import ToolContext, run_tool
from app.harness.write_gate import write_needs_approval

USER = "99999999-9999-4999-8999-999999999999"
CONV = "77777777-7777-4777-8777-777777777777"
APPLICATION = uuid4()


class _Db:
    def __init__(self, row):
        self.row = row
        self.queries = []

    def q(self):
        return self

    async def fetchrow(self, sql, *args):
        self.queries.append((sql, args))
        return self.row


class _Core:
    def __init__(self):
        self.sent = []

    def client(self):
        def handler(request: httpx.Request) -> httpx.Response:
            self.sent.append(request)
            return httpx.Response(200, json={"data": {"stage": "INTERVIEW"}})

        return CoreClient("http://core.test", "secret", httpx.MockTransport(handler))


def _ctx(db, core):
    return ToolContext(
        user_id=USER,
        company_id=None,
        conversation_id=CONV,
        job_id="job-1",
        tool_call_id="call-1",
        db=db,
        core=core.client(),
    )


def _tool():
    return next(tool for tool in tools.PERSONAL_TOOLS if tool.name == "update_application_stage")


async def _run(args, db, core):
    tool = _tool()
    return await run_tool(tool, _ctx(db, core), tool.args_model.model_validate(args))


async def test_update_sends_the_stage_revision_and_appends_the_note():
    db = _Db({"revision": 3, "notes": "서류 냄"})
    core = _Core()

    result, ok = await _run(
        {"application_id": str(APPLICATION), "stage": "INTERVIEW", "note": "면접 준비"},
        db,
        core,
    )

    assert ok, result
    request = core.sent[0]
    assert (request.method, request.url.path) == ("PATCH", f"/api/v1/applications/{APPLICATION}")
    assert json.loads(request.content) == {
        "stage": "INTERVIEW",
        "expectedRevision": 3,
        "notes": "서류 냄\n면접 준비",
    }
    assert request.headers["idempotency-key"]
    assert "x-push-approval" not in request.headers


async def test_update_without_a_note_leaves_notes_out():
    db = _Db({"revision": 2, "notes": "서류 냄"})
    core = _Core()

    result, ok = await _run({"application_id": str(APPLICATION), "stage": "SCREENING"}, db, core)

    assert ok, result
    assert json.loads(core.sent[0].content) == {"stage": "SCREENING", "expectedRevision": 2}


async def test_another_users_application_is_not_found_and_core_is_not_called():
    core = _Core()

    result, ok = await _run(
        {"application_id": str(APPLICATION), "stage": "INTERVIEW"}, _Db(None), core
    )

    assert (result, ok) == ({"error": "NOT_FOUND"}, False)
    assert core.sent == []


class _RowsDb:
    def __init__(self, owner_id, application):
        self.owner_id = owner_id
        self.application = application

    def q(self):
        return self

    async def fetchrow(self, sql, *args):
        if "FROM conversations" in sql:
            return {"user_id": self.owner_id} if self.owner_id is not None else None
        if "FROM applications" in sql:
            return self.application
        return None


async def _rows(db, **overrides):
    args = _tool().args_model.model_validate(
        {"application_id": str(APPLICATION), "stage": "INTERVIEW", **overrides}
    )
    token = approval_conversation_id.set(CONV)
    try:
        return await card_rows._stage_rows(args, db)
    finally:
        approval_conversation_id.reset(token)


async def test_stage_rows_show_the_title_and_old_to_new_stage():
    db = _RowsDb(uuid4(), {"stage": "SCREENING", "title": "백엔드 엔지니어"})

    assert await _rows(db) == [
        {"label": "지원", "value": "백엔드 엔지니어", "verbatim": True},
        {"label": "단계", "value": "서류 심사 → 면접"},
    ]


async def test_stage_rows_include_the_note():
    db = _RowsDb(uuid4(), {"stage": "APPLIED", "title": "백엔드 엔지니어"})

    assert (await _rows(db, note="면접 일정 조율"))[-1] == {
        "label": "메모", "verbatim": True,
        "value": "면접 일정 조율",
    }


async def test_withdrawing_says_that_applying_again_is_not_possible():
    row = {"stage": "APPLIED", "title": "백엔드 엔지니어"}
    line = {"label": "바뀌는 것", "value": "이 공고에는 다시 지원할 수 없어요"}

    assert (await _rows(_RowsDb(uuid4(), {**row, "posting_id": uuid4()}), stage="WITHDRAWN"))[-1] == line
    assert line not in await _rows(_RowsDb(uuid4(), {**row, "posting_id": None}), stage="WITHDRAWN")
    assert line not in await _rows(_RowsDb(uuid4(), {**row, "posting_id": uuid4()}), stage="REJECTED")


async def test_stage_rows_for_an_unknown_application_are_empty():
    assert await _rows(_RowsDb(uuid4(), None)) == []


@pytest.mark.parametrize("stage", ["APPLIED", "PHONE_SCREEN"])
def test_stage_args_reject_applied_and_unknown_stages(stage):
    with pytest.raises(ValidationError):
        tool_args.StageArgs.model_validate({"application_id": str(APPLICATION), "stage": stage})


@pytest.mark.parametrize("mode", [AccessMode.ALWAYS_ASK, AccessMode.AUTO])
def test_the_stage_change_asks_outside_bypass(mode):
    assert write_needs_approval(mode, Tier.SAFE_WRITE, None, "update_application_stage") is True


def test_the_stage_change_runs_without_a_card_in_bypass():
    assert (
        write_needs_approval(AccessMode.BYPASS, Tier.SAFE_WRITE, None, "update_application_stage")
        is False
    )
