"""The evaluation loop itself: the scripted persona, stats.json, the cases, and every case run to its end
on its own script. Free: no provider, no network."""
from __future__ import annotations

import json
import re
import shutil
from pathlib import Path
from urllib.parse import urlparse

import pytest

from scripts.eval_loop import KEEP, grade, main, persona, run_case
from scripts.eval_stats import RATES, build, left_lines

CASES = Path(__file__).parent / "loop" / "cases"
ALL = sorted(path.parent for path in CASES.glob("*/*/case.json"))
FIELDS = {"turns", "stops", "model_calls", "cost_estimate", "wall_seconds", "late", "left"}
SURFACES = {"personal", "resume", "interview", "employer"}


def _case(path: Path) -> dict:
    return json.loads((path / "case.json").read_text(encoding="utf-8"))


def _card(recommended=None, ids=("a", "b")) -> dict:
    card = {"type": "choice", "id": "g1", "options": [{"id": item, "label": item} for item in ids]}
    if recommended is not None:
        card["recommended"] = recommended
    return card


def test_persona_picks_the_recommended_option():
    assert persona(_card("b")) == {"text": "", "resume": {"approvalId": "g1", "optionId": "b"}}


def test_persona_falls_back_to_the_first_option():
    assert persona(_card())["resume"]["optionId"] == "a"
    assert persona(_card(""))["resume"]["optionId"] == "a"
    assert persona(_card("gone"))["resume"]["optionId"] == "a", "a recommended id not on the card is ignored"


def test_persona_keeps_the_plan_when_nothing_is_offered():
    assert persona(_card(ids=())) == {"text": KEEP}
    assert persona(None) == {"text": KEEP}
    assert KEEP == "그대로"


def _turn(tiers=None, stages=(), stop=None, seconds=1.0, reply=""):
    return {"summary": {"tiers": tiers or {}, "stages": list(stages)}, "stop": stop, "seconds": seconds,
            "reply": reply}


def test_stats_have_exactly_the_planned_fields_and_sum_by_tier():
    reply = "만든 것\n• 초안\n\n확인이 필요한 점\n• 연봉이 비어 있어요\n• 근무지가 없어요\n\n다음\n• 게시"
    stats = build([
        _turn({"main": {"calls": 1, "in": 1_000_000, "out": 0}}, [{"stage": "one", "seconds": 2.0, "late": ["a"]}],
              stop={"id": "x", "gate": "pf_role", "kind": "EMPLOYER_GATE"}, seconds=3.0),
        _turn({"main": {"calls": 2, "in": 0, "out": 1_000_000}, "light": {"calls": 3, "in": 1_000_000, "out": 0},
               "mid": {"calls": 2, "in": 10, "out": 5}},
              [{"stage": "one", "seconds": 1.5, "late": ["a", "b"]}], seconds=4.5, reply=reply),
    ])
    assert set(stats) == FIELDS
    assert stats["turns"] == 2
    assert stats["stops"] == {"count": 1, "gates": ["pf_role"]}
    assert stats["model_calls"]["main"] == {"calls": 3, "input_tokens": 1_000_000, "output_tokens": 1_000_000}
    assert stats["model_calls"]["light"]["calls"] == 3
    main_in, main_out = RATES["main"]
    assert stats["cost_estimate"]["by_tier"]["main"] == pytest.approx(main_in + main_out)
    assert stats["cost_estimate"]["by_tier"]["light"] == pytest.approx(RATES["light"][0])
    assert stats["cost_estimate"]["usd"] == pytest.approx(sum(stats["cost_estimate"]["by_tier"].values()))
    assert stats["wall_seconds"] == {"total": 7.5, "stages": {"one": 3.5}}
    assert stats["late"] == ["a", "b"]
    assert stats["left"] == ["연봉이 비어 있어요", "근무지가 없어요"]


def test_a_tier_with_no_rate_is_named_not_priced():
    stats = build([_turn({"other": {"calls": 1, "in": 5, "out": 5}})])
    assert stats["cost_estimate"]["unpriced_tiers"] == ["other"] and stats["cost_estimate"]["usd"] == 0


def test_left_lines_stop_at_the_next_heading():
    assert left_lines("확인이 필요한 점\n• 하나\n\n다음\n• 둘") == ["하나"]
    assert left_lines("그냥 답이에요") == []


def test_every_surface_has_two_cases_from_different_domains_and_levels():
    by_surface: dict[str, list[dict]] = {}
    for path in ALL:
        case = _case(path)
        assert case["surface"] == path.parent.name
        assert (path / "expect.json").exists(), f"{path}: no expect.json"
        by_surface.setdefault(case["surface"], []).append(case)
    assert set(by_surface) == SURFACES
    for surface, cases in by_surface.items():
        assert len(cases) >= 2, surface
        assert len({case["domain"] for case in cases}) == len(cases), surface
        assert len({case["seniority"] for case in cases}) == len(cases), surface


_URL = re.compile(r"https?://[^\s\"']+")


@pytest.mark.parametrize("path", ALL, ids=lambda p: f"{p.parent.name}/{p.name}")
def test_cases_are_synthetic(path):
    text = (path / "case.json").read_text(encoding="utf-8")
    for url in _URL.findall(text):
        host = urlparse(url).hostname or ""
        assert host.endswith((".example.com", ".example.org")), url
    assert "github.com" not in text.lower()


@pytest.mark.parametrize("path", ALL, ids=lambda p: f"{p.parent.name}/{p.name}")
def test_every_case_runs_to_its_end_on_its_script(path, tmp_path):
    result = run_case(path, tmp_path)
    stats = json.loads((tmp_path / "stats.json").read_text(encoding="utf-8"))
    rows = [json.loads(line) for line in (tmp_path / "transcript.jsonl").read_text(encoding="utf-8").splitlines()]
    assert result["status"] == "done"
    assert result["passed"] is True, result.get("grade")
    assert set(stats) == FIELDS
    assert stats["turns"] == len(rows) == stats["stops"]["count"] + 1
    assert stats["model_calls"].get("main", {}).get("calls", 0) >= 1
    # The persona never adds instructions: every answer is an offered option or "그대로".
    for row in rows[:-1]:
        assert row["stop"]["id"] and (row["answer"].get("resume") or row["answer"] == {"text": KEEP})
    assert rows[-1]["reply"].strip()


def _row(reply="", events=(), stop=None):
    return {"reply": reply, "events": list(events), "stop": stop, "summary": {}}


def test_grade_passes_only_when_every_criterion_holds():
    rows = [
        _row(events=[{"type": "tool", "name": "read_sources", "state": "run"},
                     {"type": "tool", "name": "read_sources", "state": "ok"}], stop={"gate": "g1"}),
        _row(reply="만든 것\n• 초안\n\n확인이 필요한 점\n• 없음",
             events=[{"type": "tool", "name": "prepare_interview", "state": "ok"}]),
    ]
    stats = {"model_calls": {"main": {"calls": 2}, "light": {"calls": 1}},
             "cost_estimate": {"usd": 0.01}, "wall_seconds": {"total": 1.5}, "left": ["없음"]}
    expect = {"status": "done", "turns": 2, "gates": ["g1"],
              "tools": {"read_sources": 1, "prepare_interview": {"min": 1}},
              "tiers": {"main": {"min": 2}, "light": 1},
              "reply_contains": ["만든 것"], "reply_not_contains": ["30%"],
              "max_cost_usd": 0.02, "max_wall_seconds": 2, "max_left": 1}
    result = grade(expect, rows, "done", stats)
    assert result["passed"] is True, result
    assert all(item["passed"] for item in result["checks"])


def test_grade_names_each_failed_criterion():
    rows = [_row(reply="30% 늘었어요")]
    stats = {"model_calls": {}, "cost_estimate": {"usd": 0.5},
             "wall_seconds": {"total": 9}, "left": ["a", "b"]}
    result = grade({"status": "done", "turns": 2, "gates": ["g"],
                    "tools": {"read_sources": 1}, "reply_contains": ["만든 것"],
                    "reply_not_contains": ["30%"], "max_cost_usd": 0.1,
                    "max_wall_seconds": 5, "max_left": 1}, rows, "max_turns", stats)
    failed = {item["name"] for item in result["checks"] if not item["passed"]}
    assert result["passed"] is False
    assert failed == {"status", "turns", "gates", "tool:read_sources", "reply_contains:만든 것",
                      "reply_not_contains:30%", "max_cost_usd", "max_wall_seconds", "max_left"}


def test_run_case_writes_grade_json_from_expect(tmp_path):
    case_dir = tmp_path / "case"
    shutil.copytree(CASES / "personal" / "logistics-junior", case_dir)
    (case_dir / "expect.json").write_text(
        json.dumps({"status": "done", "turns": 1, "reply_contains": ["자기소개"]}),
        encoding="utf-8")
    result = run_case(case_dir, tmp_path / "out")
    assert result["passed"] is True, result.get("grade")
    grade_file = json.loads((tmp_path / "out" / "grade.json").read_text(encoding="utf-8"))
    assert grade_file["passed"] is True


def test_a_real_run_is_graded_too(tmp_path, monkeypatch):
    case_dir = tmp_path / "case"
    case_dir.mkdir()
    (case_dir / "case.json").write_text(
        json.dumps({"surface": "personal", "name": "real"}), encoding="utf-8")
    (case_dir / "expect.json").write_text(
        json.dumps({"status": "done", "reply_contains": ["만든 것"]}), encoding="utf-8")
    rows = [_row(reply="만든 것\n• 초안")]
    monkeypatch.setattr("scripts.eval_loop.play", lambda case, real=False: (rows, "done", []))
    result = run_case(case_dir, tmp_path / "out", real=True)
    assert result["passed"] is True, result.get("grade")
    assert (tmp_path / "out" / "grade.json").exists()


def test_main_exits_nonzero_when_a_case_fails_its_expectation(tmp_path, monkeypatch):
    case_dir = tmp_path / "case"
    case_dir.mkdir()
    (case_dir / "case.json").write_text(json.dumps({"surface": "personal"}), encoding="utf-8")
    (case_dir / "expect.json").write_text(json.dumps({"status": "done"}), encoding="utf-8")
    monkeypatch.setattr("scripts.eval_loop.play",
                        lambda case, real=False: ([_row(reply="x")], "max_turns", []))
    with pytest.raises(SystemExit) as stop:
        main(["personal", str(case_dir), str(tmp_path / "out")])
    assert stop.value.code == 1


def test_a_scripted_run_is_deterministic(tmp_path):
    path = CASES / "resume" / "hotel-newgrad"
    run_case(path, tmp_path / "one")
    run_case(path, tmp_path / "two")
    one, two = (json.loads((tmp_path / name / "stats.json").read_text(encoding="utf-8")) for name in ("one", "two"))
    for key in FIELDS - {"wall_seconds"}:
        assert one[key] == two[key], key
