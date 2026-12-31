"""A turn's checkpointer calls. A plain answer is stored once, at its end."""
from __future__ import annotations

import copy
from collections.abc import Sequence
from contextvars import ContextVar
from typing import Any, NamedTuple, cast

from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.base import (
    ChannelVersions,
    Checkpoint,
    CheckpointMetadata,
    CheckpointTuple,
    copy_checkpoint,
    get_checkpoint_id,
    get_checkpoint_metadata,
)

# Writes of these nodes are already in the next checkpoint. The start node is one of them:
# its writes are the input, and keeping them would store a checkpoint the next read never uses.
_ABSORBED = frozenset({"__start__", "route", "agent"})
_DIRECT_CHANNELS = frozenset({"__interrupt__", "__resume__"})
_DEFER_NODES = frozenset({"__start__", "route", "agent"})

turn_saves: ContextVar[TurnSaves | None] = ContextVar("turn_saves", default=None)


class _Save(NamedTuple):
    config: RunnableConfig
    checkpoint: Checkpoint
    metadata: CheckpointMetadata


class _Writes(NamedTuple):
    checkpoint_id: str
    config: RunnableConfig
    writes: Sequence[tuple[str, Any]]
    task_id: str
    task_path: str


class _Empty:
    """A start-of-turn read that found no checkpoint."""


_UNREAD = object()
_NONE = _Empty()


def _configurable(config: RunnableConfig | None) -> dict[str, Any]:
    if not config:
        return {}
    found = config.get("configurable")
    return found if isinstance(found, dict) else {}


def _namespace(config: RunnableConfig | None) -> str:
    return _configurable(config).get("checkpoint_ns") or ""


def _frozen(config: RunnableConfig) -> RunnableConfig:
    """The parent id as it is now. The caller reuses the config dict for the next step."""
    configurable = dict(_configurable(config))
    configurable.setdefault("checkpoint_ns", "")
    frozen: RunnableConfig = {"configurable": configurable}
    if "metadata" in config:
        frozen["metadata"] = config["metadata"]
    return frozen


def _waits(checkpoint: Checkpoint) -> set[str]:
    names: set[str] = set()
    for key in checkpoint.get("channel_values") or {}:
        if key.startswith("branch:to:"):
            names.add(key.removeprefix("branch:to:"))
    if "__start__" in (checkpoint.get("channel_values") or {}):
        names.add("__start__")
    return names


def _node(task_path: str) -> str:
    if not task_path:
        return ""
    part = task_path.split(", ")[-1]
    return part[1:] if part.startswith("~") else part


def _versions(
    checkpoint: Checkpoint, merged: ChannelVersions, current: ChannelVersions,
) -> ChannelVersions:
    have = checkpoint.get("channel_versions") or {}
    return {name: have[name] for name in set(merged) | set(current) if name in have}


def _held_copy(saved: CheckpointTuple) -> CheckpointTuple:
    checkpoint = copy_checkpoint(saved.checkpoint)
    values = checkpoint["channel_values"]
    if isinstance(values.get("messages"), list):
        values["messages"] = list(values["messages"])
    for key, value in list(values.items()):
        if key != "messages":
            values[key] = copy.deepcopy(value)
    metadata = cast(CheckpointMetadata, copy.deepcopy(dict(saved.metadata)))
    return CheckpointTuple(
        saved.config, checkpoint, metadata, saved.parent_config, saved.pending_writes)


def _ended_tuple(
    config: RunnableConfig, checkpoint: Checkpoint, metadata: CheckpointMetadata,
) -> CheckpointTuple:
    configurable = _configurable(config)
    stored = copy_checkpoint(checkpoint)
    values = stored["channel_values"]
    if isinstance(values.get("messages"), list):
        values["messages"] = list(values["messages"])
    for key, value in list(values.items()):
        if key != "messages":
            values[key] = copy.deepcopy(value)
    parent_id = configurable.get("checkpoint_id")
    parent = _frozen(config) if parent_id else None
    head = cast(RunnableConfig, {
        "configurable": {
            "thread_id": configurable.get("thread_id"),
            "checkpoint_ns": configurable.get("checkpoint_ns") or "",
            "checkpoint_id": checkpoint["id"],
        }
    })
    kept = cast(CheckpointMetadata, copy.deepcopy(dict(get_checkpoint_metadata(config, metadata))))
    return CheckpointTuple(head, stored, kept, parent, None)


class TurnSaves:
    """What one turn has not written yet, and the two reads a turn repeats."""

    def __init__(self, thread_id: str) -> None:
        self.thread_id = thread_id
        self.deferred: _Save | None = None
        self.merged: ChannelVersions = {}
        self.parent: RunnableConfig | None = None
        self.before: set[str] | None = None
        self.writes: list[_Writes] = []
        self.held: Any = _UNREAD
        self.held_fresh = False
        self.ended: CheckpointTuple | None = None
        self.ended_fresh = False
        self.done = False
        self.busy = False

    def changed(self) -> None:
        self.held_fresh = False
        self.ended_fresh = False

    def put_off(self, config: RunnableConfig, checkpoint: Checkpoint, metadata: CheckpointMetadata, new_versions: ChannelVersions) -> RunnableConfig:
        self.done = False
        if self.parent is None:
            self.parent = _frozen(config)
        self.merged.update(new_versions)
        self.deferred = _Save(_frozen(config), checkpoint, metadata)
        checkpoint_id = checkpoint["id"]
        self.writes = [item for item in self.writes if item.checkpoint_id == checkpoint_id]
        configurable = _configurable(config)
        return {
            "configurable": {
                "thread_id": configurable.get("thread_id"),
                "checkpoint_ns": configurable.get("checkpoint_ns") or "",
                "checkpoint_id": checkpoint_id,
            }
        }

    def defer_writes(self, config: RunnableConfig, writes: Sequence[tuple[str, Any]], task_id: str, task_path: str) -> None:
        self.done = False
        checkpoint_id = str(_configurable(config).get("checkpoint_id") or "")
        self.writes.append(_Writes(checkpoint_id, _frozen(config), writes, task_id, task_path))

    async def finish(self, saver: Any) -> None:
        """Write a save a failure or a stop left unsent. The second call does nothing."""
        if self.done or self.busy:
            return
        self.busy = True
        try:
            deferred = self.deferred
            if deferred is not None:
                parent = self.parent or deferred.config
                combined = _versions(deferred.checkpoint, self.merged, {})
                returned = await saver._saver_base.aput(
                    saver, parent, deferred.checkpoint, deferred.metadata, combined)
                self.parent = returned
                self.deferred = None
                self.merged = {}
            pending = list(self.writes)
            self.writes = []
            for item in pending:
                await saver._saver_base.aput_writes(
                    saver, item.config, item.writes, item.task_id, item.task_path)
            self.done = True
        finally:
            self.busy = False


def _active(config: RunnableConfig | None) -> TurnSaves | None:
    saves = turn_saves.get()
    if saves is None:
        return None
    if _namespace(config) != "":
        return None
    thread_id = _configurable(config).get("thread_id")
    if thread_id is None or str(thread_id) != saves.thread_id:
        return None
    return saves


def saver_class(base: type) -> type:
    """A checkpointer that skips the saves a later one in the same turn replaces."""

    class TurnSaver(base):  # type: ignore[misc]  # the base class is only known at run time
        is_turn_saver = True
        _saver_base = base

        async def aput(
            self,
            config: RunnableConfig,
            checkpoint: Checkpoint,
            metadata: CheckpointMetadata,
            new_versions: ChannelVersions,
        ) -> RunnableConfig:
            saves = _active(config)
            if saves is None:
                return await super().aput(config, checkpoint, metadata, new_versions)
            saves.changed()
            waits = _waits(checkpoint)
            source = metadata.get("source")
            route_same = (
                saves.before == {"route"}
                and all(str(key).startswith("branch:to:") for key in new_versions)
            )
            defer = (
                source in ("input", "loop")
                and bool(waits)
                and waits <= _DEFER_NODES
                and (source == "input" or saves.before == {"__start__"} or route_same)
            )
            if defer:
                returned = saves.put_off(config, checkpoint, metadata, new_versions)
                saves.before = waits
                return returned
            parent = saves.parent if saves.deferred is not None or saves.merged else config
            if parent is None:
                parent = config
            combined = _versions(checkpoint, saves.merged, new_versions)
            returned = await super().aput(parent, checkpoint, metadata, combined)
            saves.deferred = None
            saves.merged = {}
            saves.writes = [item for item in saves.writes if item.checkpoint_id == checkpoint["id"]]
            saves.parent = returned
            saves.before = waits
            if not waits:
                saves.ended = _ended_tuple(parent, checkpoint, metadata)
                saves.ended_fresh = True
            return returned

        async def aput_writes(
            self,
            config: RunnableConfig,
            writes: Sequence[tuple[str, Any]],
            task_id: str,
            task_path: str = "",
        ) -> None:
            saves = _active(config)
            if saves is None:
                await super().aput_writes(config, writes, task_id, task_path)
                return
            saves.changed()
            channels = {channel for channel, _value in writes}
            if _node(task_path) in _ABSORBED and not (channels & _DIRECT_CHANNELS):
                saves.defer_writes(config, writes, task_id, task_path)
                return
            await super().aput_writes(config, writes, task_id, task_path)

        async def aget_tuple(self, config: RunnableConfig) -> CheckpointTuple | None:
            saves = _active(config)
            if saves is None or get_checkpoint_id(config):
                return await super().aget_tuple(config)
            if saves.ended_fresh and saves.ended is not None:
                return saves.ended
            if saves.deferred is not None:
                await saves.finish(self)
                return await super().aget_tuple(config)
            if saves.held is not _UNREAD and saves.held_fresh:
                held = saves.held
                saves.held = _UNREAD
                saves.held_fresh = False
                return None if held is _NONE else held
            if saves.held is _UNREAD:
                found = await super().aget_tuple(config)
                if found is None:
                    saves.held = _NONE
                    saves.held_fresh = True
                elif not found.pending_writes:
                    saves.held = _held_copy(found)
                    saves.held_fresh = True
                return found
            return await super().aget_tuple(config)

    TurnSaver.__name__ = f"{base.__name__}TurnSaver"
    return TurnSaver
