from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pytest
from langchain_core.messages import AIMessage, ToolMessage

from app.framework.untrusted import as_data
from app.harness.personal import reading_tools
from app.harness.personal.reading_tools import _read_guide
from app.harness.personal.tool_args import ReadGuideArgs
from app.harness.personal.tools import PERSONAL_TOOLS
from app.harness.policy import Tier
from app.harness.tools import ToolContext
from app.harness.turn_context import _guides_read

GUIDES = Path(__file__).resolve().parents[1] / "src" / "app" / "harness" / "guides"


@pytest.fixture(autouse=True)
def _site_actions_on(monkeypatch):
    monkeypatch.setenv("BOT_SITE_ACTIONS_ENABLED", "true")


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
    assert again["tools"] == first["tools"]


async def test_read_guide_sends_the_new_text_when_the_guide_changed(monkeypatch, tmp_path):
    guide = tmp_path / "site_apply.md"
    guide.write_text("old", encoding="utf-8")
    monkeypatch.setattr(reading_tools, "_GUIDES", tmp_path)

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


async def test_read_guide_strips_the_tools_line_and_returns_it():
    result = await _read_guide(_ctx(), ReadGuideArgs(name="documents"))

    assert "<!-- tools:" not in result["text"]
    assert result["text"].startswith("# 서류 작성·수정 절차")
    assert result["tools"] == ["edit_document", "start_document"]
    assert result["hash"] == hashlib.sha256(result["text"].encode("utf-8")).hexdigest()[:12]


def test_every_guide_declares_only_registered_write_tools():
    write_tools = {
        tool.name for tool in PERSONAL_TOOLS
        if tool.tier in (Tier.SAFE_WRITE, Tier.RISKY_WRITE)
    }
    for name in ("site_apply", "documents", "job_search"):
        text = (GUIDES / f"{name}.md").read_text(encoding="utf-8")
        assert reading_tools.GUIDE_TOOLS_LINE.match(text), name
        declared = reading_tools.guide_tools(text)
        assert declared, name
        assert declared <= write_tools, (name, sorted(declared - write_tools))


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
