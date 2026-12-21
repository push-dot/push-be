from __future__ import annotations

from app.harness.personal.prompt import fixed_prompt
from app.harness.personal.site_tools import SITE_TOOLS
from app.harness.personal.tools import (
    FLAG_TOOL_ENV,
    SITE_ACTIONS_FLAG,
    ReadGuideArgs,
    _read_guide,
    enabled_personal_tools,
)
from app.harness.personal.vault import VAULT_TOOLS
from app.harness.tools import ToolContext

SITE_NAMES = {tool.name for tool in SITE_TOOLS}
VAULT_NAMES = {tool.name for tool in VAULT_TOOLS}


def _ctx() -> ToolContext:
    return ToolContext(
        user_id="u",
        company_id=None,
        conversation_id="c",
        job_id="j",
        tool_call_id="call-1",
        db=None,
        core=None,
    )


def test_site_and_vault_tools_are_off_unless_the_flag_is_true(monkeypatch):
    monkeypatch.delenv(SITE_ACTIONS_FLAG, raising=False)
    names = {tool.name for tool in enabled_personal_tools()}
    assert not names & (SITE_NAMES | VAULT_NAMES)

    monkeypatch.setenv(SITE_ACTIONS_FLAG, "false")
    names = {tool.name for tool in enabled_personal_tools()}
    assert not names & (SITE_NAMES | VAULT_NAMES)

    monkeypatch.setenv(SITE_ACTIONS_FLAG, "true")
    names = {tool.name for tool in enabled_personal_tools()}
    assert names >= (SITE_NAMES | VAULT_NAMES)


def test_every_site_and_vault_tool_maps_to_the_flag():
    assert all(FLAG_TOOL_ENV[name] == SITE_ACTIONS_FLAG for name in SITE_NAMES | VAULT_NAMES)


def test_prompt_drops_site_actions_and_guide_when_the_flag_is_off(monkeypatch):
    monkeypatch.delenv(SITE_ACTIONS_FLAG, raising=False)
    prompt = fixed_prompt()
    assert "site_open" not in prompt
    assert "하지 않아요" in prompt
    assert "site_apply" not in prompt

    monkeypatch.setenv(SITE_ACTIONS_FLAG, "true")
    prompt = fixed_prompt()
    assert "site_open" in prompt
    assert "site_apply" in prompt


async def test_site_apply_guide_is_not_available_when_the_flag_is_off(monkeypatch):
    monkeypatch.delenv(SITE_ACTIONS_FLAG, raising=False)
    assert await _read_guide(_ctx(), ReadGuideArgs(name="site_apply")) == {"error": "NOT_FOUND"}

    monkeypatch.setenv(SITE_ACTIONS_FLAG, "true")
    result = await _read_guide(_ctx(), ReadGuideArgs(name="site_apply"))
    assert "site_submit" in result["text"]
