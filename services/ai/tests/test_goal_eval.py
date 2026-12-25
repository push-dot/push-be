"""N-236/M-154/R-03: the 12 Korean goal cases pass against the fake core-api world."""

from __future__ import annotations

from eval.goals.run_goal_eval import case_dirs, run_once
from eval.goals.world import FakeCoreWorld, grade_world


def test_every_goal_case_reaches_its_expected_world_state(tmp_path):
    found = case_dirs()
    assert len(found) == 12
    for case_dir in found:
        result = run_once(case_dir, tmp_path / case_dir.name)
        assert result["passed"] is True, (case_dir.name, result)
        assert (tmp_path / case_dir.name / "grade.json").exists()


def test_world_grading_fails_when_the_expected_write_is_missing():
    world = FakeCoreWorld()
    checks = grade_world(
        {"bookmarks": ["11111111-1111-4111-8111-111111111111"], "writes": 1}, world, []
    )
    assert {check["name"] for check in checks if not check["passed"]} == {
        "world:bookmarks",
        "world:writes",
    }
