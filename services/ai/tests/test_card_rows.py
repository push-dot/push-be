import os
import re
from datetime import UTC, datetime
from uuid import uuid4

import pytest

from app.domain.a2ui import to_a2ui
from app.domain.ui_text import english_text
from app.harness import card_rows as cards
from app.harness.approval import APPROVE_LABELS, CARDS, create_tool_approval
from app.harness.personal.tools import PERSONAL_TOOLS
from app.harness.policy import Tier
from app.harness.reply_lang import turn_lang
from app.harness.status import waiting_text
from push_agent.harness.tools import EMPLOYER_TOOLS

HANGUL = re.compile("[가-힣]")
# read_page asks with the whole address in its summary; edit_document is a diff card.
OWN_CARD = {"read_page", "edit_document"}
ASKING = [
    tool for tool in [*PERSONAL_TOOLS, *EMPLOYER_TOOLS]
    if tool.tier is not Tier.READ and tool.name not in OWN_CARD
]
ID = "00000000-0000-4000-8000-00000000000a"
EVENT = {"title": "일정을 추가해요", "startsAt": "2026-12-29T23:00:00+09:00",
         "endsAt": "2026-12-29T23:15:00+09:00"}


NAMED = {"name": "결제팀 면접", "company": "푸시", "title": "백엔드", "user_id": ID,
         "starts_at": datetime(2026, 12, 24, 1, tzinfo=UTC),
         "ends_at": datetime(2026, 12, 24, 2, tzinfo=UTC)}


class Db:
    """No approval stored yet; names come from `row`."""

    def __init__(self, row=NAMED, calendar=None, stored=None):
        self.row, self.calendar, self.stored, self.written = row, calendar, stored, []

    def q(self):
        return self

    async def fetchrow(self, sql, *args):
        return self.stored if "FROM approvals" in sql else self.row

    async def fetch(self, *_args):
        return []

    async def fetchval(self, sql, *_args):
        return self.calendar if "calendar_name" in sql else None

    async def execute(self, *args):
        self.written.append(args)


def _sample(tool):
    """Arguments for any tool, filled from its own JSON schema."""
    schema = tool.args_model.model_json_schema()

    def value(spec, name):
        if "$ref" in spec:
            spec = schema["$defs"][spec["$ref"].rsplit("/", 1)[1]]
        if "anyOf" in spec:
            spec = next(one for one in spec["anyOf"] if one.get("type") != "null")
        if "enum" in spec:
            return spec["enum"][0]
        if "const" in spec:
            return spec["const"]
        if spec.get("format") == "uuid" or name.endswith("Id") or name.endswith("_id"):
            return ID
        if spec.get("format") == "date-time" or name.lower().endswith("at"):
            return "2026-12-29T23:00:00+09:00"
        if spec.get("type") == "integer":
            return 1
        if spec.get("type") == "boolean":
            return True
        if spec.get("type") == "array":
            return [value(spec["items"], name)]
        if spec.get("type") == "object":
            return {key: value(one, key) for key, one in spec["properties"].items()} if (
                "properties" in spec) else {"이름": "값"}
        if name == "url":
            return "https://example.com/a"
        if name == "slug":
            return "note"
        return "a" * 64 if name == "form_hash" else "example.com" if name == "site" else "문장 하나"

    return {key: value(spec, key) for key, spec in schema.get("properties", {}).items()}


async def _card(tool, args, db=None, **kwargs):
    model = tool.args_model.model_construct(**args) if kwargs.pop("raw", False) else (
        tool.args_model.model_validate(args))
    event, _created = await create_tool_approval(
        db or Db(), user_id=ID, conversation_id=str(uuid4()), job_id=str(uuid4()),
        tool=tool, args=model, tool_call_id="call", **kwargs)
    return event


def _drawn(event, lang="ko"):
    surface = to_a2ui("approval", {**event, "lang": lang}, None, "v0.9.1")
    update = next(m["updateComponents"] for m in surface["messages"] if "updateComponents" in m)
    return [c["text"] for c in update["components"] if c["component"] == "Text"]


def _tool(name, tools=PERSONAL_TOOLS):
    return next(tool for tool in tools if tool.name == name)


@pytest.mark.asyncio
@pytest.mark.parametrize("tool", ASKING, ids=lambda tool: tool.name)
async def test_no_approval_card_is_without_detail_rows(tool):
    event = await _card(tool, _sample(tool))
    assert event["rows"], tool.name
    assert len(_drawn(event)) >= 2


@pytest.mark.parametrize("tool", ASKING, ids=lambda tool: tool.name)
def test_every_argument_and_button_has_words(tool):
    assert [f for f in tool.args_model.model_fields if not cards.shows(f)] == []
    assert tool.name in APPROVE_LABELS or tool.name in CARDS


def test_every_word_of_a_card_is_in_the_english_table():
    words = [
        cards.UNKNOWN, cards.CALENDAR, *cards.LABELS.values(), *cards.VALUES.values(),
        *cards._TOOL_LABELS.values(), *APPROVE_LABELS.values(),
        *(label for label, _sql in cards._NAMES.values()),
        *(word for rows in cards._FIXED.values() for row in rows for word in row),
        "날짜", "시간", "시작", "끝", "예", "아니요", "비어 있음",
        "첨부 서류", "첨부 파일", "메모", "캘린더",
    ]
    assert sorted({word for word in words if HANGUL.search(english_text(word))}) == []


@pytest.mark.asyncio
async def test_a_google_event_card_says_exactly_what_is_sent():
    event = await _card(_tool("create_google_event"), EVENT)
    # The user's title equals a sentence of the English table and still stays as it is.
    assert _drawn(event) == [
        "Google 캘린더에 일정을 추가해요",
        "일정 · 일정을 추가해요",
        "날짜 · 2026년 12월 29일 (화)",
        "시간 · 오후 11:00 ~ 오후 11:15 (한국 시간, UTC+9)",
        "캘린더 · 연결한 Google 계정의 기본 캘린더",
    ]
    assert [o["label"] for o in event["options"]] == ["일정 추가", "닫기"]
    token = turn_lang.set("en")
    try:
        event = await _card(_tool("create_google_event"), EVENT)
    finally:
        turn_lang.reset(token)
    assert _drawn(event, "en") == [
        "Add an event to Google Calendar",
        "Event · 일정을 추가해요",
        "Date · Tue, Dec 29, 2026",
        "Time · 11:00 PM ~ 11:15 PM (Korea time, UTC+9)",
        "Calendar · Main calendar of the connected Google account",
    ]


@pytest.mark.asyncio
async def test_place_and_guests_are_shown_when_a_tool_sends_them():
    rows = await cards.argument_rows(
        "create_google_event", {**EVENT, "location": "강남역", "attendees": ["a@x.kr", "b@x.kr"]},
        Db(), ID)
    said = {row["label"]: row["value"] for row in rows}
    assert said["장소"] == "강남역" and said["참석자"] == "a@x.kr, b@x.kr"


@pytest.mark.parametrize(("starts", "ends", "rows"), [
    ("2026-12-29T23:00:00-05:00", "2026-12-29T23:30:00-05:00",
     [("날짜", "2026년 12월 29일 (화)"), ("시간", "오후 11:00 ~ 오후 11:30 (UTC-5)")]),
    ("2026-12-29T14:00:00Z", "2026-12-29T14:15:00Z",
     [("날짜", "2026년 12월 29일 (화)"), ("시간", "오후 11:00 ~ 오후 11:15 (한국 시간, UTC+9)")]),
    ("2026-12-29T23:00:00+09:00", "2026-12-30T01:00:00+09:00",
     [("시작", "2026년 12월 29일 (화) 오후 11:00 (한국 시간, UTC+9)"),
      ("끝", "2026년 12월 30일 (수) 오전 1:00 (한국 시간, UTC+9)")]),
    ("내일", None, [("시작", "내일")]),
])
def test_times_keep_their_zone(starts, ends, rows):
    assert [(row["label"], row["value"]) for row in cards.when_rows(starts, ends)] == rows


@pytest.mark.asyncio
async def test_a_google_event_card_names_the_connected_calendar():
    event = await _card(_tool("create_google_event"), EVENT, Db(calendar="me@example.com"))
    assert _drawn(event)[-1] == "캘린더 · me@example.com"


@pytest.mark.asyncio
async def test_a_delete_card_names_the_event():
    known = await _card(_tool("delete_calendar_event"), {"event_id": ID})
    assert _drawn(known)[1:] == [
        "일정 · 결제팀 면접", "날짜 · 2026년 12월 24일 (목)",
        "시간 · 오전 10:00 ~ 오전 11:00 (한국 시간, UTC+9)"]


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["delete_calendar_event", "forget_memory", "accept_offer"])
async def test_a_missing_item_is_never_asked_about(name):
    tool, db = _tool(name), Db(row=None)
    with pytest.raises(cards.MissingItem):
        await _card(tool, _sample(tool), db)
    assert db.written == []


@pytest.mark.asyncio
async def test_an_answered_card_survives_its_item_being_gone():
    tool = _tool("delete_calendar_event")
    event = await _card(tool, {"event_id": ID}, Db(row=None, stored={"id": ID}))
    assert event["toolName"] == "delete_calendar_event"


@pytest.mark.asyncio
async def test_a_failed_display_hook_still_shows_the_arguments():
    async def broken():
        raise RuntimeError("db")

    rows = await cards.card_rows("update_my_profile", {"headline": "개발자"}, Db(), ID, own=broken)
    assert rows == [{"label": "헤드라인", "value": "개발자", "verbatim": True}]


def test_a_profile_change_keeps_the_users_words_in_an_english_turn():
    row = {"name": "헤드라인", "from": "비어 있음", "to": "마케팅"}
    drawn = _drawn({"id": ID, "title": "t", "rows": [row], "options": []}, "en")
    assert drawn[1].startswith("Headline · ") and drawn[1].endswith(" → 마케팅")
    assert "비어 있음" not in drawn[1]


def test_the_waiting_row_does_not_say_it_is_running():
    assert waiting_text("confirm", "Google 캘린더에 일정 추가") == (
        "Google 캘린더에 일정 추가 · 확인을 기다리는 중")
    assert set(CARDS) == {"apply_to_posting", "read_page"}


@pytest.mark.skipif(not os.environ.get("BILLING_PG_URL"), reason="BILLING_PG_URL is not set")
async def test_every_name_lookup_runs_on_the_real_schema(caplog):
    """A broken lookup only shows "unknown" on the card, so each one runs here."""
    asyncpg = pytest.importorskip("asyncpg")
    from app.db import DB, _init_conn

    pool = await asyncpg.create_pool(
        os.environ["BILLING_PG_URL"], init=_init_conn, min_size=0, max_size=1)
    try:
        for field in cards._NAMES:
            with pytest.raises(cards.MissingItem):
                await cards._named(DB(pool), uuid4(), field, uuid4())
        with pytest.raises(cards.MissingItem):
            await cards._named(DB(pool), uuid4(), "file_id", "1AbCdEfGhIjKlMnOp")
        assert (await cards._calendar_row(DB(pool), uuid4()))["value"] == cards.CALENDAR
        assert not caplog.records
    finally:
        await pool.close()
