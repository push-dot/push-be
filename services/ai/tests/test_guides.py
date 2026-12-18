from __future__ import annotations

from pathlib import Path

from langchain_core.messages import AIMessage

from app.harness.graph import _guides_read
from app.harness.personal.tools import (
    PERSONAL_TOOLS,
    ReadGuideArgs,
    _read_guide,
)
from app.harness.tools import ToolContext

GUIDES = Path(__file__).resolve().parents[1] / "src" / "app" / "harness" / "guides"


def _ctx(read: frozenset[str] = frozenset()) -> ToolContext:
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
    assert (GUIDES / "site_apply.md").is_file()

    again = await _read_guide(_ctx(frozenset({"site_apply"})), ReadGuideArgs(name="site_apply"))
    assert "reference" in again and "text" not in again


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
        )
    ]
    assert _guides_read(messages, "now") == frozenset({"documents"})
