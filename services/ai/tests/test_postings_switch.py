"""REAL_POSTINGS_ENABLED: while it is off, the company agent has no tool that opens a posting."""

import pytest

from push_agent.harness import spec
from push_agent.harness.tools import EMPLOYER_TOOLS, enabled_employer_tools, postings_off

OPENS = {"publish_posting", "update_published_posting"}
SAYS = "공고 등록은 준비 중이에요. 지금은 초안으로 저장할 수 있어요."


@pytest.fixture
def registered(monkeypatch):
    """register() without touching the harness the rest of the suite uses."""
    seen = []
    monkeypatch.setattr(spec, "register_harness", seen.append)

    def run():
        spec.register()
        return seen[-1]

    return run


def test_off_on_production_until_the_setting_is_true(monkeypatch, registered):
    monkeypatch.setenv("APP_ENV", "production")
    monkeypatch.delenv("REAL_POSTINGS_ENABLED")
    assert postings_off()
    off = registered()
    assert {t.name for t in EMPLOYER_TOOLS} - {t.name for t in off.tools} == OPENS
    assert {"draft_posting", "update_posting_draft", "close_posting"} <= {t.name for t in off.tools}
    assert SAYS in off.prompt
    context = spec.employer_context({"own_posting": {"id": "p", "title": "t"}})
    assert "update_posting_draft" in context and "update_published_posting" not in context


@pytest.mark.parametrize("env", [{"REAL_POSTINGS_ENABLED": "true"}, {"APP_ENV": "development", "REAL_POSTINGS_ENABLED": ""}])
def test_on_with_the_setting_and_in_development(monkeypatch, registered, env):
    monkeypatch.setenv("APP_ENV", "production")
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    assert enabled_employer_tools() == EMPLOYER_TOOLS
    on = registered()
    assert SAYS not in on.prompt
    assert "update_published_posting" in spec.employer_context({"own_posting": {"id": "p", "title": "t"}})
