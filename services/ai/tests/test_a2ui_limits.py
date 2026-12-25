"""The largest card the server sends. Big inputs answer fast and stay under the limits, a real card
goes through byte for byte, and nothing a person approves is hidden without saying so."""

from __future__ import annotations

import json
import logging
import time

import pytest

from app.domain import a2ui, a2ui_limits
from app.domain.a2ui import V1, VERSIONS, surfaces, to_a2ui
from app.domain.chat_turns import turn_events
from app.domain.services.conversation import _live_event
from app.harness.approval import CARDS, tool_action_event
from app.harness.personal import document_tools
from app.harness.personal.resume import gates, progress, progress_closing, progress_fit
from tests.test_a2ui import VALIDATORS

KO = "가"
MANY = 100_000
BUTTONS = [{"id": "approve", "label": "승인"}, {"id": "reject", "label": "거절"}]


def _depth(value) -> int:
    inner = value.values() if isinstance(value, dict) else value
    if not isinstance(value, (dict, list)):
        return 0
    return 1 + max(map(_depth, inner), default=0)


def _lists(value):
    if isinstance(value, list):
        yield value
    if isinstance(value, (dict, list)):
        for item in value.values() if isinstance(value, dict) else value:
            yield from _lists(item)


def _parts(surface: dict) -> list[dict]:
    return surface["messages"][1]["updateComponents"]["components"]


def _part(surface: dict, name: str) -> dict:
    return next(part for part in _parts(surface) if part["component"] == name)


def _said(surface: dict) -> str:
    return "\n".join(part["text"] for part in _parts(surface) if part["component"] == "Text")


def _drawn(kind: str, card: dict, version: str = V1) -> dict:
    started = time.process_time()
    surface = to_a2ui(kind, {"id": "c", "sid": "s", **card}, None, version)
    # CPU time, not wall time: a busy runner is not a failure, square work still is.
    assert time.process_time() - started < 5
    assert len(json.dumps(surface, ensure_ascii=False).encode()) <= a2ui_limits.MAX_BYTES
    assert len(_parts(surface)) <= a2ui_limits.MAX_COMPONENTS
    assert max(map(len, _lists(surface))) <= a2ui_limits.MAX_ITEMS
    assert _depth(surface) <= a2ui_limits.MAX_DEPTH
    return surface


def _rows(count: int, value: str = "v") -> list[dict]:
    return [{"label": f"항목{i}", "value": value, "verbatim": True} for i in range(count)]


def _approval(rows: list[dict], **more) -> dict:
    return {"kind": "TOOL_ACTION", "title": "제출할까요?", "rows": rows, "options": BUTTONS, **more}


def _buttons(surface: dict) -> list[str]:
    return [c["id"] for q in _part(surface, "PushChoice")["questions"] for c in q["choices"]]


def test_a_plan_with_100000_rows_is_cut_and_says_how_many_are_missing():
    surface = _drawn("plan", {"title": "전략", "rows": [{"label": "a"}] * MANY})
    rows = _part(surface, "PushPlan")["rows"]
    assert rows[-1]["label"] == f"외 {MANY - len(rows) + 1}개 생략"


def test_a_cut_list_says_it_in_english():
    card = {"lang": "en", "rows": [{"label": "a"}] * MANY, "keywords": ["k"] * MANY}
    surface = _drawn("plan", card)
    plan = _part(surface, "PushPlan")
    assert plan["rows"][-1]["label"] == f"{MANY - 199} more not shown"
    assert plan["keywords"][-1] == f"{MANY - 199} more not shown"


def test_a_todo_with_100000_items_is_cut():
    surface = _drawn("todo", {"items": [{"text": "a", "state": "todo"}] * MANY})
    items = surface["messages"][2]["updateDataModel"]["value"]["items"]
    assert items[-1] == {"text": f"외 {MANY - 199}개 생략", "state": "waiting"}


def test_a_choice_with_100000_options_is_text_only():
    options = [{"id": f"o{i}", "label": f"선택 {i}"} for i in range(MANY)]
    surface = _drawn("choice", {"title": "어느 것으로 할까요?", "options": options})
    assert [part["component"] for part in _parts(surface)] == ["Column", "Text", "Text"]
    assert _said(surface).startswith("어느 것으로 할까요?\n• 선택 0\n• 선택 1")
    assert len(_said(surface)) <= 2_000


@pytest.mark.parametrize("kind, card", [
    ("plan", {"title": "t", "rows": [{"label": KO * 5_000_000}]}),
    ("todo", {"items": [{"text": KO * 5_000_000}]}),
    ("paper", {"label": KO * 5_000_000}),
    ("diff", {"hunks": [{"sign": "+", "text": KO * 5_000_000}]}),
    ("fit", {"score": 5.0, "summary": KO * 5_000_000}),
    ("result", {"title": KO * 5_000_000}),
])
def test_5_mb_in_one_item_becomes_plain_text(kind, card):
    surface = _drawn(kind, card)
    assert len(_said(surface)) <= 2_000 and KO * 100 in _said(surface)


def test_a_nested_value_cannot_make_a_card_deep():
    nested: object = "x"
    for _ in range(200):
        nested = [nested]
    _drawn("plan", {"rows": [{"label": "a"}], "keywords": [nested]})


@pytest.mark.parametrize("lang, words", [
    ("ko", "1개 항목은 여기에 보이지 않아요."),
    ("en", "1 fields are not shown here."),
])
def test_an_approval_replaced_by_text_keeps_its_buttons_and_says_what_is_hidden(lang, words):
    surface = _drawn("approval", _approval(_rows(1, KO * 5_000_000), lang=lang))
    assert _buttons(surface) == ["reject", "approve"]
    assert words in _said(surface)


@pytest.mark.parametrize("lang, words", [
    ("ko", "4줄은 여기에 보이지 않아요."),
    ("en", "4 lines are not shown here."),
])
def test_a_document_edit_says_how_many_lines_are_hidden(lang, words):
    hunks = [{"sign": sign, "text": KO * 5_000_000} for sign in "-+-+"]
    card = document_tools._document_event("job", "call", "doc", hunks)
    surface = _drawn("approval", {**card, "lang": lang})
    assert words in _said(surface)
    assert len(_buttons(surface)) == 2


@pytest.mark.parametrize("lang, words", [
    ("ko", "항목은 여기에 보이지 않아요."),
    ("en", "fields are not shown here."),
])
def test_200_rows_reach_the_component_limit_and_are_cut_not_replaced(lang, words):
    surface = _drawn("approval", _approval(_rows(200), lang=lang))
    shown = [part for part in _parts(surface) if part["id"].startswith("row")]
    assert 150 < len(shown) < 200
    assert f"{200 - len(shown)}" in _said(surface) and words in _said(surface)
    assert _buttons(surface) == ["reject", "approve"]


def test_no_approval_becomes_text_only_because_its_buttons_are_fixed():
    for name, card in CARDS.items():
        event = tool_action_event("c", KO * 5_000_000, name, {}, _rows(1_000, KO * 2_000))
        surface = _drawn("approval", event)
        assert sorted(_buttons(surface)) == sorted(option["id"] for option in card.options)


def test_the_stored_change_is_not_touched():
    card = document_tools._document_event(
        "job", "call", "doc", [{"sign": "+", "text": KO * 5_000_000}])
    before = json.dumps(card)
    surfaces("approval", {**card, "sid": "s"})
    assert json.dumps(card) == before


def test_a_result_keeps_its_action_when_it_is_replaced_by_text():
    action = {"id": "undo_memory", "label": "되돌리기", "method": "DELETE", "path": "/x"}
    surface = _drawn("result", {"title": KO * 5_000_000, "actions": [action]})
    assert _part(surface, "PushDocument")["actions"] == [action]


@pytest.mark.parametrize("version", VERSIONS)
def test_the_text_that_replaces_a_card_is_in_the_clients_catalog(version):
    huge = KO * 5_000_000
    action = {"id": "undo_memory", "label": "되돌리기", "method": "DELETE", "path": "/x"}
    for kind, card in [
        ("approval", _approval(_rows(1, huge))),
        ("choice", {"title": huge, "options": [{"id": "a", "label": "가"}]}),
        ("plan", {"rows": [{"label": huge}]}),
        ("result", {"title": huge, "actions": [action]}),
    ]:
        for message in _drawn(kind, card, version)["messages"]:
            VALIDATORS[version].validate(message)


def test_read_again_later_gives_the_same_as_live():
    chunk = {"type": "plan", "id": "strategy", "title": "t", "rows": [{"label": "a"}] * MANY}
    kind, payload = _live_event(chunk, "job")
    for version in VERSIONS:
        row = {"id": 1, "type": kind, "payload": {k: v for k, v in payload.items() if k != "a2ui"}}
        (read,) = turn_events([row], {}, version)
        assert read["messages"] == payload["a2ui"][version]["messages"]


def test_one_log_line_per_cut_with_no_text_of_the_card(caplog):
    with caplog.at_level(logging.INFO, logger="app.events"):
        surfaces("plan", {"sid": "s", "rows": [{"label": "비밀"}] * 300})
    (record,) = caplog.records
    line = json.loads(record.getMessage())
    assert line["event"] == "card.cut" and line["kind"] == "plan" and line["limit"] == "longest"
    assert line["longest"] == 300 and line["components"] == 1 and line["bytes"] and line["depth"]
    assert "비밀" not in record.getMessage()


def _largest_real() -> list[tuple[str, dict]]:
    line = [{"sign": sign, "text": KO * 500} for sign in "-+" for _ in range(10)]
    projects = {"blueprints": {"projects": [{"id": f"p{i}", "title": KO * 100} for i in range(6)]}}
    sections = [{"action": "modify", "section": KO * 100, "reason": KO * 300}] * 20
    markdown = "# " + KO * 100 + "\n" + "\n".join(["- " + KO * 300] * 50)
    found = {"github": {"username": "a"}, "job": {"company": "a"}}
    steps, added = progress.analyze_steps({}, found, company=True)
    fix = {"line": 1, "before": KO * 200, "after": "나" * 200}
    parts = dict.fromkeys(("techStack", "experienceLink", "careerLevel", "keyword", "domain"), 4.0)
    view = {"fitScore": 5.0, "parts": parts, "plan": "ULTRA", "topGap": KO * 200}
    return [
        ("approval", document_tools._document_event("job", "call", "doc", line)),
        ("approval", _approval(_rows(30, KO * 2_000))),
        ("choice", gates._choice(projects, "projects", auto=False)),
        ("plan", progress_closing.strategy_plan({"sections": sections})),
        ("paper", progress_closing.paper_event("resume", 3, markdown)),
        ("todo", progress.todo_event("analyze", steps, 1, added)),
        ("diff", progress_closing.quality_diff([fix] * 100)),
        ("fit", progress_fit.fit_card(view, [KO * 30] * 9, "", [KO * 200] * 3)),
        ("result", {"source": "briefing", "title": KO * 100, "bullets": [KO * 200] * 30}),
    ]


def test_the_largest_real_card_of_each_kind_goes_through_unchanged(monkeypatch, caplog):
    cards = [(kind, {**card, "id": "c", "sid": "s"}) for kind, card in _largest_real()]
    with caplog.at_level(logging.INFO, logger="app.events"):
        limited = [json.dumps(surfaces(kind, card)) for kind, card in cards]
    monkeypatch.setattr(a2ui.a2ui_limits, "limit", lambda _kind, built, _lang: built)
    assert limited == [json.dumps(surfaces(kind, card)) for kind, card in cards]
    assert not caplog.records
