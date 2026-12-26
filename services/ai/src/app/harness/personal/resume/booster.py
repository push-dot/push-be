from typing import Any

from langgraph.types import interrupt

_MAX_CYCLES = 5


def boost_cycle(state: dict[str, Any]) -> dict[str, Any]:
    scores = [float(score) for score in state.get("scores") or []]
    acked = int(state.get("acked") or 0)
    previous = scores[0] if scores else 0.0
    history: list[Any] = []
    stall = 0
    stopped = "max"
    resumed = None
    pending = None
    deferred = bool(state.get("defer"))
    for after in scores[1:]:
        if len(history) == _MAX_CYCLES:
            break
        gain = round(after - previous, 1)
        step = {"cycle": len(history) + 1, "before": previous, "after": after, "gain": gain}
        history.append(step)
        if len(history) > acked:
            if deferred:
                pending = step
            else:
                resumed = interrupt(step)
        previous = after
        if gain < 0.1:
            stall += 1
            if stall == 2:
                stopped = "stall"
                break
        else:
            stall = 0
        if pending is not None:
            break
    if stopped == "max" and len(history) < _MAX_CYCLES:
        stopped = "continue"
    return {
        "cycles": len(history),
        "score": history[-1]["after"] if history else None,
        "stopped": stopped,
        "history": history,
        "resume": resumed,
        "pending": pending,
    }
