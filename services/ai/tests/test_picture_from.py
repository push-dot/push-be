"""services/core-api/test/picture-from.test.ts reads the same file."""

import json
from datetime import datetime
from pathlib import Path

import pytest

from app.ingest.picture_from import on

CASES = json.loads((Path(__file__).parents[3] / "db/tests/picture-reader-from-cases.json").read_text())


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_rule(case):
    assert on(case["from"], datetime.fromisoformat(case["now"])) is case["expected"]


def test_unset_is_the_same_as_empty():
    now = datetime.fromisoformat("2027-06-02T00:00:00+09:00")
    assert on(None, now) is on("", now) is False


def test_five_seconds_either_side_of_midnight():
    assert on("2027-06-02", datetime.fromisoformat("2027-06-01T23:59:55+09:00")) is False
    assert on("2027-06-02", datetime.fromisoformat("2027-06-02T00:00:05+09:00")) is True
