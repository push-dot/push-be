"""The Python tool policy must hold exactly the shared table TypeScript checks."""

from __future__ import annotations

import json
from pathlib import Path

from app.domain.access_mode import AccessMode
from app.harness.policy import (
    _DECISIONS,
    ALWAYS_ASK_TOOLS,
    BROWSER_SUBMIT_TOOLS,
    Decision,
    Tier,
)

ROOT = Path(__file__).resolve().parents[3]
POLICY = json.loads((ROOT / "packages/contracts/tool-policy.json").read_text())


def test_decision_table_matches_the_shared_table():
    assert {
        mode.value: {tier.value: _DECISIONS[(mode, tier)].value for tier in Tier}
        for mode in AccessMode
    } == POLICY["decisions"]


def test_decision_table_matches_every_shared_vector():
    for vector in POLICY["vectors"]:
        key = (AccessMode(vector["mode"]), Tier(vector["tier"]))
        assert _DECISIONS[key] is Decision(vector["decision"])


def test_vectors_cover_every_mode_and_tier():
    pairs = {(vector["mode"], vector["tier"]) for vector in POLICY["vectors"]}
    assert pairs == {(mode.value, tier.value) for mode in AccessMode for tier in Tier}


def test_always_ask_tools_match_the_shared_list():
    assert frozenset(POLICY["alwaysAsk"]) == ALWAYS_ASK_TOOLS


def test_browser_submit_tools_match_the_shared_list():
    assert frozenset(POLICY["browserSubmit"]) == BROWSER_SUBMIT_TOOLS
