"""docs/ai-providers.json is what the privacy policy and the consent text are written from: it must match the code."""
import json
import re
from pathlib import Path

import pytest

from app.config import Config
from app.domain.plan_levers import _ROWS, levers_for, provider_for
from app.domain.services.ai import _SEARCH_MODEL
from app.harness.evidence_loop.subagent import LIGHT_MODEL
from app.harness.memory import _SUMMARY_MODEL

ROOT = Path(__file__).resolve().parents[3]
USES = json.loads((ROOT / "docs/ai-providers.json").read_text())["uses"]


def rows(use: str) -> list[dict]:
    found = [row for row in USES if row["use"] == use]
    assert found, use
    return found


def test_every_plan_has_its_model_and_providers():
    table = {(row["audience"], plan): (row["models"], row["providers"])
             for row in rows("chat, documents and scoring") for plan in row["plans"]}
    code = {}
    for who, plan in _ROWS:
        model = levers_for(who, plan, Config()).model
        code[(who, plan)] = ([model], provider_for(model)["only"])
    assert table == code


@pytest.mark.parametrize(("use", "model", "vision"), [
    ("reading and sorting material", LIGHT_MODEL, False),
    ("conversation summary", _SUMMARY_MODEL, False),
    ("web search and company research", _SEARCH_MODEL, False),
    ("scanned documents", Config().model_free, True),
])
def test_uses_with_one_model_for_every_plan(use, model, vision):
    [row] = rows(use)
    assert row["models"] == [model]
    assert row["providers"] == provider_for(model, vision=vision)["only"]


@pytest.mark.parametrize("name", ["compose.yaml", "compose.staging.yaml"])
def test_the_second_try_on_the_servers(name):
    [row] = rows("second try when the model of a paid plan fails")
    text = (ROOT / "infra/vps" / name).read_text()
    assert set(re.findall(r"MODEL_FALLBACK: (?:\$\{MODEL_FALLBACK:-)?([\w./-]+)", text)) == set(row["models"])
    assert row["providers"] == provider_for(row["models"][0])["only"]


def test_the_search_index_reaches_no_company():
    [row] = rows("search index of the user's own material")
    assert row["providers"] == []
