"""What the nodes of the harness graph take from outside."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class GraphDeps:
    spec: Any
    model: Any
    db: Any
    core: Any
    tools_by_name: dict[str, Any]
    structured: dict[str, Any]
    write_names: frozenset[str]
    labels: dict[str, str]
