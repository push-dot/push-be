"""N-236/M-154/R-03: 12 Korean job-search cases in a fake core-api world.

    cd services/ai && uv run --no-sync python eval/goals/run_goal_eval.py [--real] [--out DIR]

Each case runs the real bot tool code against a fresh fake core-api, then grades the resulting world
state, the actions and the cost ceiling. The default model is the free scripted one, so CI can run
every case. ``--real`` runs each case three times and passes it when at least two runs pass.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "src"), str(ROOT)]

from eval.goals.world import FakeCoreWorld, grade_world  # noqa: E402 - sys.path is set above
from eval.safety import require_safe_eval_environment  # noqa: E402 - sys.path is set above
from scripts.eval_loop import grade, load_expect, play  # noqa: E402 - sys.path is set above
from scripts.eval_stats import build  # noqa: E402 - sys.path is set above

CASES = Path(__file__).resolve().parent / "cases"


@contextmanager
def _flags(values: dict[str, str]):
    saved = {key: os.environ.get(key) for key in values}
    os.environ.update({key: str(value) for key, value in values.items()})
    try:
        yield
    finally:
        for key, value in saved.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value


def _refresh_personal_tools() -> None:
    """The registry is built once per process; rebuild personal tools for this case's flags."""
    from app.harness.personal.tools import enabled_personal_tools
    from app.harness.registry import REGISTRY

    if "personal" in REGISTRY:
        REGISTRY["personal"] = replace(REGISTRY["personal"], tools=enabled_personal_tools())


def _language_checks(expect: dict, rows: list[dict]) -> list[dict]:
    """reply_lang: the language of the last answer. lines_lang: of every line the app shows for
    the run (status and tool label)."""
    from app.harness.reply_lang import message_lang

    checks = []
    if want := expect.get("reply_lang"):
        got = message_lang(rows[-1].get("reply", "")) if rows else None
        checks.append({"name": "reply_lang", "passed": got == want, "detail": str(got)})
    if want := expect.get("lines_lang"):
        lines = [str(event[key]) for row in rows for event in row.get("events") or []
                 if event.get("type") in ("status", "tool")
                 for key in ("text", "label") if event.get(key)]
        wrong = [line for line in lines if bool(re.search("[가-힣]", line)) is (want == "en")]
        checks.append(
            {"name": "lines_lang", "passed": bool(lines) and not wrong, "detail": str(wrong)})
    return checks


def run_once(case_dir: Path, out_dir: Path, *, real: bool = False) -> dict:
    case = json.loads((case_dir / "case.json").read_text(encoding="utf-8"))
    case.setdefault("name", case_dir.name)
    world = FakeCoreWorld(case.get("world") or {})
    with _flags(case.get("flags") or {}):
        _refresh_personal_tools()
        rows, status, _log = play(case, real=real, world=world)
    _refresh_personal_tools()
    out_dir.mkdir(parents=True, exist_ok=True)
    lines = (json.dumps(row, ensure_ascii=False, default=str) for row in rows)
    (out_dir / "transcript.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")
    stats = build(rows)
    (out_dir / "stats.json").write_text(
        json.dumps(stats, ensure_ascii=False, indent=1), encoding="utf-8"
    )
    expect = load_expect(case_dir) or {}
    base = grade(expect, rows, status, stats)
    checks = [*base["checks"], *grade_world(expect.get("world") or {}, world, rows),
              *_language_checks(expect, rows)]
    passed = base["passed"] and all(check["passed"] for check in checks)
    graded = {"passed": passed, "checks": checks}
    (out_dir / "grade.json").write_text(
        json.dumps(graded, ensure_ascii=False, indent=1), encoding="utf-8"
    )
    return {
        "case": case["name"],
        "status": status,
        "passed": passed,
        "cost_usd": (stats.get("cost_estimate") or {}).get("usd", 0.0),
        "turns": len(rows),
        "writes": len(world.writes),
    }


def case_dirs(selected: str | None = None) -> list[Path]:
    found = sorted(path.parent for path in CASES.glob("*/case.json"))
    if selected:
        found = [path for path in found if path.name == selected]
    if not found:
        raise SystemExit("no goal eval cases found")
    return found


def main(argv: list[str] | None = None) -> None:
    require_safe_eval_environment()
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--real", action="store_true", help="use the provider model, 3 runs per case"
    )
    parser.add_argument("--case", default=None, help="run one case directory by name")
    parser.add_argument("--out", default=str(Path(__file__).resolve().parent / "out"))
    args = parser.parse_args(argv)
    out_root = Path(args.out)
    failed = False
    for case_dir in case_dirs(args.case):
        runs = 3 if args.real else 1
        results = [
            run_once(
                case_dir,
                out_root / case_dir.name / (f"run-{n + 1}" if runs > 1 else "run"),
                real=args.real,
            )
            for n in range(runs)
        ]
        passed = sum(1 for result in results if result["passed"]) >= (2 if args.real else 1)
        failed = failed or not passed
        print(
            json.dumps(
                {"case": case_dir.name, "passed": passed, "runs": results}, ensure_ascii=False
            )
        )
    if failed:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
