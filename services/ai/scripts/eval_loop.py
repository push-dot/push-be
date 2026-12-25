"""Drive HarnessRuntime in-process for one loop case, answering every stop with a scripted persona.

python scripts/eval_loop.py <surface> <case-dir> <out-dir> [--real]

<case-dir> holds case.json, or is a surface folder of case folders (each runs into
<out-dir>/<case>), so two cases from different domains run together and neither is fitted. Per case it
writes:
- transcript.jsonl: one line per turn (events, the turn's stats.summary, the stop, the persona's
  answer)
- stats.json: scripts/eval_stats.py over the transcript
- grade.json: the case's expect.json criteria checked against the run, when the case has one

The model is the case's "script" (tests/loop/scripted.py), free and deterministic. --real builds the
provider model instead (managed key from the environment; paid) while the rest of the world stays in
memory. The persona answers only what was asked, from the offered options, and never adds
instructions.
"""
from __future__ import annotations

import asyncio
import json
import logging
import sys
import time
from contextlib import contextmanager
from pathlib import Path
from uuid import NAMESPACE_URL, uuid5

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "src"), str(ROOT)]

from scripts.eval_stats import build  # noqa: E402 - sys.path is set above

KEEP = "그대로"
MANAGED = {"provider": "OPENAI", "model": "managed", "effort": "LOW"}
_CARDS = ("choice", "approval")


def persona(card: dict | None) -> dict:
    """The recommended option, else the first, else "그대로". Returns the next turn's payload fields."""
    ids = [option["id"] for option in (card or {}).get("options") or [] if option.get("id")]
    pick = card.get("recommended") if card and card.get("recommended") in ids else (ids[0] if ids else None)
    if pick is None:
        return {"text": KEEP}
    return {"text": "", "resume": {"approvalId": card["id"], "optionId": pick}}


class _TurnStats(logging.Handler):
    """Catches the "turn stats" line HarnessRuntime.astream logs once per turn."""

    def __init__(self):
        super().__init__(logging.INFO)
        self.rows: list[dict] = []

    def emit(self, record):
        if record.msg == "turn stats %s":
            self.rows.append(json.loads(record.args[0]))


@contextmanager
def _capture():
    logger = logging.getLogger("app.harness.runtime")
    handler, level = _TurnStats(), logger.level
    logger.addHandler(handler)
    logger.setLevel(logging.INFO)
    try:
        yield handler.rows
    finally:
        logger.removeHandler(handler)
        logger.setLevel(level)


def _reply(svc, before: list, events: list[dict]) -> str:
    """What the user keeps: the assistant message this turn stored, else the streamed tokens."""
    stored = [m.text for m in getattr(svc, "messages", None) or [] if m not in before and m.role == "ASSISTANT"]
    return "\n".join(stored) or "".join(str(event["token"]) for event in events if "token" in event)


async def drive(runtime, case: dict, *, user_id, conversation_id, stored=None) -> tuple[list[dict], str]:
    """Runs the case's one opening message, then persona answers, until a turn ends without a stop.
    Returns (turn rows, status): status is "done" or "max_turns". A stop is the graph's interrupt; its card
    is the streamed one with the same id, else `stored(approval_id)`, the approvals row the client reads."""
    thread = {"configurable": {"thread_id": str(conversation_id)}}
    base = {"user_id": user_id, "conversation_id": conversation_id,
            "access_mode": case.get("access_mode", "AUTO"), "ai": case.get("ai", MANAGED)}
    if "lang" in case:  # the language of the app, as core puts it into every job
        base["lang"] = case["lang"]
    message = {key: case[key] for key in ("text", "intent", "context") if key in case}
    rows: list[dict] = []
    for n in range(1, int(case.get("max_turns", 8)) + 1):
        payload = {"context": {}, **base, **message,
                   "job_id": str(uuid5(NAMESPACE_URL, f"eval-loop:{case.get('name', '')}:{n}"))}
        events: list[dict] = []
        waiting: dict = {}
        kept = list(getattr(runtime.svc, "messages", None) or [])
        started = time.monotonic()
        with _capture() as summaries:
            async for mode, chunk in runtime.astream(payload, thread):
                if mode == "custom" and isinstance(chunk, dict):
                    events.append(chunk)
                elif mode == "values" and isinstance(chunk, dict) and chunk.get("__interrupt__"):
                    waiting = getattr(chunk["__interrupt__"][0], "value", None) or {}
        seconds = round(time.monotonic() - started, 3)
        stopped = any(event.get("type") == "done" for event in events)
        card, stop, answer = None, None, None
        if stopped:
            cards = [event for event in events if event.get("type") in _CARDS]
            wanted = waiting.get("approval_id")
            card = next((event for event in reversed(cards) if wanted in (None, event.get("id"))), None)
            if card is None and wanted and stored is not None:
                card = stored(wanted)
            stop = {"id": wanted or (card or {}).get("id"), "gate": waiting.get("gate") or (card or {}).get("gate"),
                    "kind": waiting.get("kind") or (card or {}).get("kind")}
            answer = persona(card)
        rows.append({
            "turn": n, "seconds": seconds, "sent": {k: v for k, v in message.items() if k != "context"},
            "summary": summaries[-1] if summaries else {}, "stop": stop, "answer": answer,
            "reply": _reply(runtime.svc, kept, events),
            "events": [event for event in events if "token" not in event],
        })
        if not stopped:
            return rows, "done"
        message = answer
    return rows, "max_turns"


def play(case: dict, *, real: bool = False, world=None) -> tuple[list[dict], str, list]:
    """One case in the scripted world: (turn rows, status, the scripted model's call log).

    ``world`` is the goal-eval fake core-api: it supplies the DB rows core-backed tools read and the
    CoreClient transport, so the same bot code runs without a real core or network.
    """
    from app.harness.runtime import HarnessRuntime
    from push_agent.harness.spec import register
    from tests.harness_fakes import CONV, USER
    from tests.loop.scripted import model_cls, offline, service, stored_card

    register()   # the CLI runs without the test suite's conftest, which registers it for pytest

    svc = service(case)
    if world is not None:
        svc.db = world.rows(case)
    cls = model_cls(case.get("script") or {})
    runtime = HarnessRuntime(svc, model_cls=None if real else cls)
    runtime._core = None if world is None else world.core()   # offline unless a fake world is supplied
    run = drive(runtime, case, user_id=USER, conversation_id=CONV, stored=lambda id_: stored_card(svc.db, id_))
    if real:
        rows, status = asyncio.run(run)
    else:
        with offline(case.get("pages") or {}):
            rows, status = asyncio.run(run)
    return rows, status, cls.log


def _tool_calls(rows: list[dict], name: str) -> int:
    """Completed calls of one tool: the run event opens it, so only the closing event counts."""
    return sum(1 for row in rows for event in row.get("events") or []
               if event.get("type") == "tool" and event.get("name") == name
               and event.get("state") != "run")


def _within(got: float, want) -> bool:
    if isinstance(want, dict):
        return want.get("min", 0) <= got <= want.get("max", float("inf"))
    return got == want


def grade(expect: dict, rows: list[dict], status: str, stats: dict) -> dict:
    """Checks one run against a case's expect.json.

    Returns {"passed", "checks": [{name, passed, detail}]}.

    Supported criteria: status, turns (exact or {min, max}), gates (the stop gate sequence), tools
    ({name: count or {min, max}}), tiers ({tier: calls or {min, max}}), reply_contains,
    reply_not_contains, max_cost_usd, max_wall_seconds, max_left.
    """
    checks: list[dict] = []

    def check(name: str, passed: bool, detail: str = "") -> None:
        checks.append({"name": name, "passed": bool(passed), "detail": "" if passed else detail})

    if "status" in expect:
        check("status", status == expect["status"], f"{status!r} != {expect['status']!r}")
    if "turns" in expect:
        check("turns", _within(len(rows), expect["turns"]), f"{len(rows)} turns")
    if "gates" in expect:
        got = [(row.get("stop") or {}).get("gate") or (row.get("stop") or {}).get("kind")
               for row in rows if row.get("stop")]
        check("gates", got == expect["gates"], repr(got))
    for name, want in (expect.get("tools") or {}).items():
        got = _tool_calls(rows, name)
        check(f"tool:{name}", _within(got, want), f"{got} calls")
    for tier, want in (expect.get("tiers") or {}).items():
        got = ((stats.get("model_calls") or {}).get(tier) or {}).get("calls", 0)
        check(f"tier:{tier}", _within(got, want), f"{got} calls")
    reply = rows[-1].get("reply", "") if rows else ""
    for text in expect.get("reply_contains") or []:
        check(f"reply_contains:{text}", text in reply)
    for text in expect.get("reply_not_contains") or []:
        check(f"reply_not_contains:{text}", text not in reply)
    if "max_cost_usd" in expect:
        usd = (stats.get("cost_estimate") or {}).get("usd", 0.0)
        check("max_cost_usd", usd <= expect["max_cost_usd"], f"{usd}")
    if "max_wall_seconds" in expect:
        seconds = (stats.get("wall_seconds") or {}).get("total", 0.0)
        check("max_wall_seconds", seconds <= expect["max_wall_seconds"], f"{seconds}")
    if "max_left" in expect:
        left = len(stats.get("left") or [])
        check("max_left", left <= expect["max_left"], f"{left}")
    return {"passed": all(item["passed"] for item in checks), "checks": checks}


def load_expect(case_dir: Path) -> dict | None:
    path = case_dir / "expect.json"
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else None


def run_case(case_dir: Path, out_dir: Path, *, real: bool = False) -> dict:
    case = json.loads((case_dir / "case.json").read_text(encoding="utf-8"))
    case.setdefault("name", case_dir.name)
    rows, status, _log = play(case, real=real)
    out_dir.mkdir(parents=True, exist_ok=True)
    lines = (json.dumps(row, ensure_ascii=False, default=str) for row in rows)
    (out_dir / "transcript.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")
    stats = build(rows)
    (out_dir / "stats.json").write_text(json.dumps(stats, ensure_ascii=False, indent=1), encoding="utf-8")
    result = {"case": case["name"], "status": status,
              **{k: stats[k] for k in ("turns", "stops", "cost_estimate")}}
    expect = load_expect(case_dir)
    if expect is not None:
        graded = grade(expect, rows, status, stats)
        (out_dir / "grade.json").write_text(
            json.dumps(graded, ensure_ascii=False, indent=1), encoding="utf-8")
        result["passed"] = graded["passed"]
        result["grade"] = graded
    return result


def cases(surface: str, case_dir: Path) -> list[Path]:
    found = [case_dir] if (case_dir / "case.json").exists() else sorted(p.parent for p in case_dir.glob("*/case.json"))
    for path in found:
        named = json.loads((path / "case.json").read_text(encoding="utf-8")).get("surface")
        if named != surface:
            raise SystemExit(f"{path}: surface is {named!r}, not {surface!r}")
    return found


def main(argv: list[str]) -> None:
    real = "--real" in argv
    if real:
        from eval.safety import require_safe_eval_environment

        require_safe_eval_environment()
    surface, case_dir, out_dir = (arg for arg in argv if arg != "--real")
    case_dir, out_dir = Path(case_dir), Path(out_dir)
    found = cases(surface, case_dir)
    failed = False
    for path in found:
        target = out_dir if path == case_dir else out_dir / path.name
        result = run_case(path, target, real=real)
        print(json.dumps(result, ensure_ascii=False))
        failed = failed or result.get("passed") is False
    if failed:
        raise SystemExit(1)


if __name__ == "__main__":
    main(sys.argv[1:])
