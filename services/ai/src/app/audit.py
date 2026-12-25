from __future__ import annotations

import logging
import re
from collections.abc import Iterable, Mapping
from contextlib import suppress
from dataclasses import dataclass
from datetime import datetime
from typing import Literal
from uuid import UUID, uuid4

from app.db import DB
from app.framework.log_event import AUDIT_RECORDED, log_event

AuditActorKind = Literal["user", "bot_turn", "check"]

_ARG_KEY = re.compile(r"[A-Za-z_][A-Za-z0-9_.-]{0,63}")


@dataclass(frozen=True)
class AuditActor:
    """Who acted. ``act_as_user_id`` is the internal act-as header's user, when present."""

    kind: AuditActorKind
    user_id: UUID | str | None = None
    act_as_user_id: UUID | str | None = None


def argument_keys(args: Mapping[str, object] | Iterable[str] | None) -> list[str]:
    """Names only: values never leave this function, so they cannot reach the audit row."""
    if args is None:
        return []
    keys: Iterable[object] = args.keys() if isinstance(args, Mapping) else args
    return sorted({key for key in keys if isinstance(key, str) and _ARG_KEY.fullmatch(key)})


def _uuid(value: UUID | str | None) -> UUID | None:
    if value is None or isinstance(value, UUID):
        return value
    return UUID(str(value))


async def record_audit_event(
    db: DB,
    *,
    event_code: str,
    trigger: str,
    step: str,
    actor: AuditActor,
    target_id: str | None = None,
    args: Mapping[str, object] | Iterable[str] | None = None,
    refusal_reason: str | None = None,
    created_at: datetime | None = None,
) -> UUID:
    """Append one immutable audit row. Pass server-owned trigger/step values, never headers.

    ``args`` is the tool/request argument object; only its key names are stored.
    """
    event_id = uuid4()
    await db.q().fetchval(
        "SELECT record_bot_audit_event($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
        event_id,
        event_code,
        trigger,
        step,
        actor.kind,
        _uuid(actor.user_id),
        _uuid(actor.act_as_user_id),
        target_id,
        argument_keys(args),
        refusal_reason,
        created_at,
    )
    # The audit row is already committed; a logging failure must not fail the write.
    with suppress(Exception):  # the row is written; only its log line goes
        log_event(
            AUDIT_RECORDED,
            level=logging.WARNING if refusal_reason else logging.INFO,
            event_code=event_code,
            trigger=trigger,
            step=step,
            actor_kind=actor.kind,
            target_id=target_id,
            arg_names=",".join(argument_keys(args)),
            refusal_reason=refusal_reason,
            audit_id=str(event_id),
        )
    return event_id
