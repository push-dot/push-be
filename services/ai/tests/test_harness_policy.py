import pytest

from app.domain.access_mode import AccessMode
from app.harness.personal.tools import PERSONAL_TOOLS
from app.harness.policy import (
    ALWAYS_ASK_TOOLS,
    Decision,
    Exposure,
    Origin,
    Tier,
    decide,
    standing_options,
)
from app.harness.registry import REGISTRY

_ASK = {
    (AccessMode.ALWAYS_ASK, Tier.EXTERNAL_READ),
    (AccessMode.AUTO, Tier.EXTERNAL_READ),
    (AccessMode.ALWAYS_ASK, Tier.SAFE_WRITE),
    (AccessMode.ALWAYS_ASK, Tier.RISKY_WRITE),
    (AccessMode.AUTO, Tier.RISKY_WRITE),
    (AccessMode.READ_ONLY, Tier.SAFE_WRITE),
    (AccessMode.READ_ONLY, Tier.RISKY_WRITE),
}


@pytest.mark.parametrize("mode", list(AccessMode))
@pytest.mark.parametrize("tier", list(Tier))
def test_policy_matrix(mode, tier):
    expected = Decision.ASK if (mode, tier) in _ASK else Decision.EXECUTE
    assert decide(mode, tier) is expected


@pytest.mark.parametrize("mode", list(AccessMode))
@pytest.mark.parametrize("tool", sorted(ALWAYS_ASK_TOOLS))
def test_apply_accept_and_stage_change_ask_in_every_mode(mode, tool):
    assert decide(mode, Tier.RISKY_WRITE, tool) is Decision.ASK


def test_always_ask_names_real_tools():
    names = {tool.name for tool in PERSONAL_TOOLS}
    names |= {tool.name for spec in REGISTRY.values() for tool in spec.tools}
    assert {
        "apply_to_posting", "accept_offer", "change_applicant_stage", "propose_followup",
        "watch_calendar", "create_google_event",
    } == ALWAYS_ASK_TOOLS
    assert names >= ALWAYS_ASK_TOOLS


@pytest.mark.parametrize("mode", [AccessMode.AUTO, AccessMode.BYPASS])
def test_a_profile_edit_runs_without_a_card_and_the_app_reviews_it(mode):
    assert decide(mode, Tier.RISKY_WRITE, "update_my_profile") is Decision.EXECUTE
    assert decide(mode, Tier.RISKY_WRITE, "create_post") is (
        Decision.EXECUTE if mode is AccessMode.BYPASS else Decision.ASK)


def test_always_ask_mode_still_asks_before_a_profile_edit():
    assert decide(AccessMode.ALWAYS_ASK, Tier.RISKY_WRITE, "update_my_profile") is Decision.ASK


@pytest.mark.parametrize("mode", list(AccessMode))
def test_a_calendar_entry_waits_for_a_yes_in_every_mode(mode):
    assert decide(mode, Tier.SAFE_WRITE, "create_calendar_event") is Decision.ASK
    assert not standing_options("create_calendar_event", Tier.SAFE_WRITE)
    assert decide(mode, Tier.SAFE_WRITE, "open_code_session") is Decision.ASK
    assert not standing_options("open_code_session", Tier.SAFE_WRITE)


def test_read_only_reads_but_never_writes():
    assert decide(AccessMode.READ_ONLY, Tier.READ) is Decision.EXECUTE
    assert decide(AccessMode.READ_ONLY, Tier.EXTERNAL_READ) is Decision.EXECUTE
    assert decide(AccessMode.READ_ONLY, Tier.SAFE_WRITE) is Decision.ASK
    assert decide(AccessMode.READ_ONLY, Tier.RISKY_WRITE, "apply_to_posting") is Decision.ASK


@pytest.mark.parametrize("origin", [Origin.CHECK, Origin.BRIEFING, Origin.ROUTINE])
def test_background_writes_ask_in_every_mode(origin):
    for mode in AccessMode:
        assert decide(mode, Tier.SAFE_WRITE, "bookmark_posting", origin=origin) is Decision.ASK
        assert decide(mode, Tier.RISKY_WRITE, "create_post", origin=origin) is Decision.ASK
    assert decide(AccessMode.BYPASS, Tier.READ, "get_posting", origin=origin) is Decision.EXECUTE


def test_standing_options_need_a_watching_user_and_a_safe_tool():
    assert standing_options("read_page", tier=Tier.EXTERNAL_READ)
    assert not standing_options("read_page", tier=Tier.EXTERNAL_READ, origin=Origin.CHECK)
    assert not standing_options("read_page", tier=Tier.EXTERNAL_READ, exposure=Exposure.RUN)
    assert not standing_options("apply_to_posting", tier=Tier.RISKY_WRITE)
    assert not standing_options("create_post", tier=Tier.RISKY_WRITE)
    assert not standing_options("create_google_event", tier=Tier.RISKY_WRITE)
    assert not standing_options("read_page", tier=Tier.EXTERNAL_READ, external=True)


@pytest.mark.parametrize(("why", "mode", "tier", "more"), [
    ("an own-data write asks unless cards are off", AccessMode.AUTO, Tier.SAFE_WRITE,
     {"tool": "update_application_stage"}),
    ("a check never writes on its own", AccessMode.BYPASS, Tier.SAFE_WRITE, {"origin": "check"}),
    ("a write after outside text waits", AccessMode.BYPASS, Tier.SAFE_WRITE, {"exposure": "RUN"}),
    ("an address outside text could have built asks", AccessMode.BYPASS, Tier.EXTERNAL_READ,
     {"dictated": True, "granted": True}),
    ("a risky write of a quick start asks", AccessMode.BYPASS, Tier.RISKY_WRITE, {"quick_start": True}),
])
def test_a_card_is_asked_for(why, mode, tier, more):
    assert decide(mode, tier, **more) is Decision.ASK, why


def test_no_standing_approval_is_offered_for_a_tool_that_leaves_push():
    for tool in ("apply_to_posting", "submit_form", "send_offer"):
        assert not standing_options(tool, Tier.READ), tool
