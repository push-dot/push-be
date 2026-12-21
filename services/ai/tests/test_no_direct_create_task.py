from pathlib import Path

SRC = Path(__file__).resolve().parents[1] / "src"
ALLOWED = SRC / "app" / "framework" / "tasks.py"


def test_background_tasks_are_created_through_spawn():
    offenders = []
    for path in sorted(SRC.rglob("*.py")):
        if path == ALLOWED:
            continue
        for lineno, line in enumerate(path.read_text().splitlines(), 1):
            if "create_task(" in line or "ensure_future(" in line:
                offenders.append(f"{path}:{lineno}")
    assert not offenders, (
        "direct task creation, use app.framework.tasks.spawn:\n" + "\n".join(offenders)
    )
