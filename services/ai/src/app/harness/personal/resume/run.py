"""What one built resume graph gives its nodes."""
from __future__ import annotations

from dataclasses import (
    dataclass,
)
from typing import (
    Any,
)

from app.harness.personal.resume.state import (
    ResumeGraphState,
    ResumeState,
)


@dataclass(frozen=True)
class ResumeRun:
    db: Any
    model: Any


def current_of(state: ResumeGraphState) -> dict[str, Any]:
    return ResumeState.model_validate(state).model_dump()
