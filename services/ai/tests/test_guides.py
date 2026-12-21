from __future__ import annotations

import json
from pathlib import Path

from langchain_core.messages import AIMessage, ToolMessage

from app.framework.untrusted import as_data
from app.harness.graph import _guides_read
from app.harness.personal import tools as personal_tools
from app.harness.personal.tools import (
    PERSONAL_TOOLS,
    ReadGuideArgs,
    _read_guide,
)
from app.harness.tools import ToolContext

GUIDES = Path(__file__).resolve().parents[1] / "src" / "app" / "harness" / "guides"


def _ctx(read: frozenset[tuple[str, str]] = frozenset()) -> ToolContext:
    return ToolContext(
        user_id="u",
        company_id=None,
        conversation_id="c",
        job_id="j",
        tool_call_id="call-1",
        db=None,
        core=None,
        read_guides=read,
    )


async def test_read_guide_returns_the_document_once_then_a_reference():
    first = await _read_guide(_ctx(), ReadGuideArgs(name="site_apply"))
    assert "site_submit" in first["text"]
    assert first["hash"]
    assert (GUIDES / "site_apply.md").is_file()

    again = await _read_guide(
        _ctx(frozenset({("site_apply", first["hash"])})), ReadGuideArgs(name="site_apply")
    )
    assert "reference" in again and "text" not in again
    assert again["hash"] == first["hash"]


async def test_read_guide_sends_the_new_text_when_the_guide_changed(monkeypatch, tmp_path):
    guide = tmp_path / "site_apply.md"
    guide.write_text("old", encoding="utf-8")
    monkeypatch.setattr(personal_tools, "_GUIDES", tmp_path)

    first = await _read_guide(_ctx(), ReadGuideArgs(name="site_apply"))
    assert first["text"] == "old"

    guide.write_text("new", encoding="utf-8")
    again = await _read_guide(
        _ctx(frozenset({("site_apply", first["hash"])})), ReadGuideArgs(name="site_apply")
    )
    assert again["text"] == "new"
    assert again["hash"] != first["hash"]


async def test_read_guide_reads_again_when_the_earlier_result_has_no_hash():
    messages = [
        AIMessage(
            content="",
            tool_calls=[
                {"name": "read_guide", "args": {"name": "site_apply"}, "id": "old"},
            ],
        ),
        ToolMessage(
            content=json.dumps({"name": "site_apply", "text": "예전 결과"}),
            tool_call_id="old",
        ),
    ]
    read = _guides_read(messages, "now")
    assert read == frozenset()

    again = await _read_guide(_ctx(read), ReadGuideArgs(name="site_apply"))
    assert "text" in again


def test_every_guide_name_has_a_file_and_the_tool_is_registered():
    names = {tool.name for tool in PERSONAL_TOOLS}
    assert {"read_guide", "recall_result"} <= names
    for name in ("site_apply", "documents", "job_search"):
        assert (GUIDES / f"{name}.md").is_file()


def test_guides_read_ignores_the_call_being_answered():
    messages = [
        AIMessage(
            content="",
            tool_calls=[
                {"name": "read_guide", "args": {"name": "documents"}, "id": "old"},
                {"name": "read_guide", "args": {"name": "site_apply"}, "id": "now"},
            ],
        ),
        ToolMessage(
            content=as_data(
                json.dumps({"name": "documents", "text": "…", "hash": "abc123"}),
                "read_guide",
            ),
            tool_call_id="old",
        ),
        ToolMessage(
            content=as_data(
                json.dumps({"name": "site_apply", "text": "…", "hash": "def456"}),
                "read_guide",
            ),
            tool_call_id="now",
        ),
    ]
    assert _guides_read(messages, "now") == frozenset({("documents", "abc123")})


def test_guides_read_uses_the_original_of_a_shortened_result():
    full = as_data(
        json.dumps({"name": "documents", "text": "긴 안내", "hash": "abc123"}),
        "read_guide",
    )
    messages = [
        AIMessage(
            content="",
            tool_calls=[
                {"name": "read_guide", "args": {"name": "documents"}, "id": "old"},
            ],
        ),
        ToolMessage(
            content='{"name": "documents", "text": "…',
            tool_call_id="old",
            additional_kwargs={"original_tool_result": full},
        ),
    ]
    assert _guides_read(messages, "now") == frozenset({("documents", "abc123")})
