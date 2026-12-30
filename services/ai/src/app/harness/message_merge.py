"""Merge chat messages, and ignore a removal of one the thread does not hold.

A turn that was cut can leave an answer in the pending writes and not in the
checkpoint. The retry asks to remove that answer. The checkpoint never had it,
so the removal is left out and the chat goes on. A removal of a message that
is there is unchanged.
"""

from __future__ import annotations

from typing import Any, cast

from langchain_core.messages import RemoveMessage
from langgraph.graph.message import REMOVE_ALL_MESSAGES, add_messages


def _has_removal(right: Any) -> bool:
    if isinstance(right, RemoveMessage):
        return True
    return isinstance(right, list) and any(isinstance(item, RemoveMessage) for item in right)


def _known_ids(left: Any, index: dict[str, int] | None) -> set[str]:
    if index is not None:
        return set(index)
    found: set[str] = set()
    items = left if isinstance(left, list) else ([] if left is None else [left])
    for item in items:
        mid = getattr(item, "id", None)
        if isinstance(mid, str):
            found.add(mid)
    return found


def _drop_unknown(left: Any, right: Any, index: dict[str, int] | None) -> Any:
    items = right if isinstance(right, list) else [right]
    known = _known_ids(left, index)
    kept: list[Any] = []
    dropped = False
    for item in items:
        mid = getattr(item, "id", None)
        if (isinstance(item, RemoveMessage) and mid != REMOVE_ALL_MESSAGES
                and mid not in known):
            dropped = True
            continue
        if isinstance(mid, str):
            known.add(mid)
        kept.append(item)
    if not dropped:
        return right
    if isinstance(right, list) or len(kept) != 1:
        return kept
    return kept[0]


def merge_messages(left: Any, right: Any) -> list[Any]:
    if _has_removal(right):
        right = _drop_unknown(left, right, None)
    return cast("list[Any]", add_messages(left, right))


_base = getattr(add_messages, "_langgraph_indexed_reducer", None)
if _base is not None:
    def _indexed(
        left: Any, right: Any,
        cached: tuple[list[Any], dict[str, int] | None, set[int] | None] | None = None,
    ) -> Any:
        # Filter first: the indexed reducer changes its cache, then raises.
        if _has_removal(right):
            index = cached[1] if cached is not None else None
            right = _drop_unknown(None if index is not None else left, right, index)
        assert _base is not None
        return _base(left, right, cached)

    merge_messages._langgraph_indexed_reducer = _indexed  # type: ignore[attr-defined]  # langgraph reads the reducer from here
