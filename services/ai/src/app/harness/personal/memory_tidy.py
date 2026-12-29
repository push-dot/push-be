from __future__ import annotations

import re
from collections.abc import Awaitable, Callable
from datetime import datetime
from typing import TYPE_CHECKING, Any
from uuid import UUID, uuid4

from app.clock import utcnow
from app.domain.ui_text import in_lang, lang_of_user
from app.framework.provider_failure import RATE_LIMIT, UPSTREAM, category_of
from app.harness.personal.memories import LIMITS, TEXT_MAX, _uid
from app.harness.personal.memory_consent import switch_on

if TYPE_CHECKING:
    from app.db import DB

MAX_FAILURES = 3
MAX_OPERATIONS = 50
_SLUG = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")

TIDY_SYSTEM = """너는 사용자의 장기 기억을 정리하는 야간 작업이다.
대화 원문은 주어지지 않는다. user_memories와 user_memory_events만 보고
merge, archive, move_topic 연산만 제안한다.
규칙:
- pinned=true 또는 kind=rule인 기억은 절대 대상으로 삼지 않는다.
- 삭제하지 않는다. archive는 보관일 뿐이다.
- 추측으로 새 사실을 만들지 않는다. 같은 뜻의 기억만 합친다.
- JSON 하나로만 답한다: {"operations": [...]}
  - {"op":"merge","ids":[uuid,uuid,...],"text":"합친 문장"}
  - {"op":"archive","ids":[uuid,...]}
  - {"op":"move_topic","ids":[uuid,...],
     "topic":{"slug":"영문-슬러그","title":"제목","body":"본문"}}
"""


class TidyError(Exception):
    pass


class TidyOutputError(TidyError):
    """The model's output was not a valid operation list."""


class TidyConflict(TidyError):
    """A memory changed while tidy was thinking: apply nothing."""


class TidyRejected(TidyError):
    """The operation tried to touch a pinned/rule memory."""


def _iso(value: object) -> str:
    return value.isoformat() if isinstance(value, datetime) else str(value)


async def tidy_brief(db: DB, user_id: object, *, memory_limit: int = 200, event_limit: int = 100) -> dict[str, Any]:
    """Only user_memories and user_memory_events. Never conversation text (O-45)."""
    uid = _uid(user_id)
    if db is None or uid is None:
        return {"memories": [], "events": []}
    rows = await db.q().fetch(
        "SELECT id, text, kind, pinned, bot_id, updated_at FROM user_memories "
        "WHERE user_id = $1 AND archived_at IS NULL "
        "ORDER BY updated_at DESC, id LIMIT $2",
        uid,
        memory_limit,
    )
    events = await db.q().fetch(
        "SELECT memory_id, kind, text, created_at FROM user_memory_events "
        "WHERE user_id = $1 ORDER BY id DESC LIMIT $2",
        uid,
        event_limit,
    )
    return {
        "memories": [
            {
                "id": str(row["id"]),
                "text": str(row["text"]),
                "kind": str(row["kind"]),
                "pinned": bool(row["pinned"]),
                "bot_id": None if row["bot_id"] is None else str(row["bot_id"]),
                "updated_at": _iso(row["updated_at"]),
            }
            for row in rows or []
        ],
        "events": [
            {
                "memory_id": str(row["memory_id"]),
                "kind": str(row["kind"]),
                "text": str(row["text"]),
                "created_at": _iso(row["created_at"]),
            }
            for row in events or []
        ],
    }


def parse_operations(raw: object, memories: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Validate the model's proposal against the brief. Any doubt rejects the whole batch."""
    operations = raw.get("operations") if isinstance(raw, dict) else raw
    if not isinstance(operations, list) or len(operations) > MAX_OPERATIONS:
        raise TidyOutputError("operations must be a list")
    by_id = {str(m["id"]): m for m in memories}
    normalized: list[dict[str, Any]] = []
    for item in operations:
        if not isinstance(item, dict):
            raise TidyOutputError("operation must be an object")
        op = item.get("op")
        if op not in {"merge", "archive", "move_topic"}:
            raise TidyOutputError("unknown operation")
        raw_ids = item.get("ids")
        if not isinstance(raw_ids, list) or not raw_ids:
            raise TidyOutputError("ids required")
        ids: list[str] = []
        for raw_id in raw_ids:
            uid = _uid(raw_id)
            if uid is None or str(uid) not in by_id:
                raise TidyOutputError("unknown memory id")
            ids.append(str(uid))
        targets = [by_id[memory_id] for memory_id in ids]
        if any(t["pinned"] or t["kind"] == "rule" for t in targets):
            raise TidyRejected("pinned/rule memory")
        if op == "merge":
            text = " ".join(str(item.get("text") or "").split())
            if len(ids) < 2 or not text or len(text) > 1000:
                raise TidyOutputError("merge needs two ids and text")
            if any(m["text"] == text and m["id"] not in ids for m in memories):
                raise TidyOutputError("merge text already exists")
            kind = item.get("kind") if item.get("kind") in {"fact", "preference", "rule"} else None
            pinned = item.get("pinned") if isinstance(item.get("pinned"), bool) else None
            if kind == "rule" or pinned:
                raise TidyRejected("cannot make a rule/pinned memory")
            normalized.append(
                {"op": op, "ids": ids, "text": text[:TEXT_MAX], "kind": kind, "pinned": pinned}
            )
        elif op == "archive":
            normalized.append({"op": op, "ids": ids})
        else:
            topic: Any = item.get("topic") if isinstance(item.get("topic"), dict) else item
            slug = str(topic.get("slug") or "")
            title = str(topic.get("title") or "")
            body = str(topic.get("body") or "")
            if (
                not _SLUG.fullmatch(slug)
                or not (1 <= len(title) <= 120)
                or not (1 <= len(body) <= 20000)
            ):
                raise TidyOutputError("invalid topic")
            if len({t["bot_id"] for t in targets}) != 1:
                raise TidyOutputError("topic memories must share one Bot scope")
            normalized.append(
                {
                    "op": op,
                    "ids": ids,
                    "slug": slug,
                    "title": title,
                    "body": body,
                    "bot_id": targets[0]["bot_id"],
                }
            )
    return normalized


async def _archive_one(q: Any, user_id: UUID | str | None, memory_id: UUID | str | None, text: str) -> None:
    await q.execute(
        "UPDATE user_memories SET archived_at = now(), updated_at = now() "
        "WHERE id = $1 AND user_id = $2",
        memory_id,
        user_id,
    )
    await q.execute(
        "INSERT INTO user_memory_events (user_id, memory_id, kind, text) "
        "VALUES ($1, $2, 'archived', $3)",
        user_id,
        memory_id,
        text,
    )


async def apply_operations(db: DB, user_id: object, operations: list[dict[str, Any]], *, expected: dict[str, str]) -> int:
    """Lock every target, abort on any concurrent change, then apply all operations (O-48)."""
    uid = _uid(user_id)
    if uid is None:
        return 0
    target_ids = [memory_id for op in operations for memory_id in op["ids"]]
    if not target_ids:
        return 0

    async def work() -> int:
        q = db.q()
        rows = await q.fetch(
            "SELECT id, text, kind, pinned, bot_id, updated_at FROM user_memories "
            "WHERE user_id = $1 AND id = ANY($2::uuid[]) FOR UPDATE",
            uid,
            [_uid(memory_id) for memory_id in target_ids],
        )
        by_id = {str(row["id"]): row for row in rows or []}
        if len(by_id) != len(set(target_ids)):
            raise TidyConflict("memory missing")
        for memory_id, row in by_id.items():
            if expected.get(memory_id) != _iso(row["updated_at"]):
                raise TidyConflict("updated_at changed")
            if row["pinned"] or str(row["kind"]) == "rule":
                raise TidyRejected("pinned/rule memory")
        skipped = 0
        for op in operations:
            if op["op"] == "merge":
                target = _uid(op["ids"][0])
                await q.execute(
                    "UPDATE user_memories SET text = $3, kind = COALESCE($4, kind), "
                    "pinned = COALESCE($5, pinned), updated_at = now() "
                    "WHERE id = $1 AND user_id = $2",
                    target,
                    uid,
                    op["text"],
                    op.get("kind"),
                    op.get("pinned"),
                )
                await q.execute(
                    "INSERT INTO user_memory_events (user_id, memory_id, kind, text) "
                    "VALUES ($1, $2, 'updated', $3)",
                    uid,
                    target,
                    op["text"],
                )
                for other in op["ids"][1:]:
                    await _archive_one(q, uid, _uid(other), str(by_id[other]["text"]))
            elif op["op"] == "archive":
                for memory_id in op["ids"]:
                    await _archive_one(q, uid, _uid(memory_id), str(by_id[memory_id]["text"]))
            else:
                written = await q.fetchrow(
                    "INSERT INTO user_memory_topics (id, user_id, bot_id, slug, title, body) "
                    "VALUES ($1, $2, $3, $4, $5, $6) "
                    "ON CONFLICT (user_id, COALESCE(bot_id, "
                    "'00000000-0000-0000-0000-000000000000'::uuid), slug) "
                    "DO UPDATE SET title = EXCLUDED.title, "
                    "body = user_memory_topics.body || E'\\n' || EXCLUDED.body, "
                    "updated_at = now() "
                    # A topic with no room stays as it is, and so do the memories meant for it.
                    "WHERE char_length(user_memory_topics.body) + 1 + char_length(EXCLUDED.body) <= $7 "
                    "RETURNING id",
                    uuid4(),
                    uid,
                    _uid(op.get("bot_id")),
                    op["slug"],
                    op["title"],
                    op["body"],
                    LIMITS["topic_body"],
                )
                if written is None:
                    skipped += 1
                    continue
                for memory_id in op["ids"]:
                    await _archive_one(q, uid, _uid(memory_id), str(by_id[memory_id]["text"]))
        return len(operations) - skipped

    return await db.do(work)


async def _mark_success(db: DB, user_id: UUID | str | None, now: datetime) -> None:
    await db.q().execute(
        "INSERT INTO memory_tidy_state (user_id, last_run_at, failure_count, updated_at) "
        "VALUES ($1, $2, 0, $2) "
        "ON CONFLICT (user_id) DO UPDATE SET last_run_at = EXCLUDED.last_run_at, "
        "failure_count = 0, last_error = NULL, updated_at = EXCLUDED.updated_at",
        user_id,
        now,
    )


async def _record_failure(db: DB, user_id: UUID | str | None, now: datetime, reason: str) -> dict[str, Any]:
    row = await db.q().fetchrow(
        "INSERT INTO memory_tidy_state "
        "(user_id, last_run_at, failure_count, last_error, updated_at) "
        "VALUES ($1, $2, 1, $3, $2) "
        "ON CONFLICT (user_id) DO UPDATE SET last_run_at = EXCLUDED.last_run_at, "
        "failure_count = memory_tidy_state.failure_count + 1, "
        "last_error = EXCLUDED.last_error, updated_at = EXCLUDED.updated_at "
        "RETURNING failure_count",
        user_id,
        now,
        reason[:200],
    )
    failures = int(row["failure_count"])
    if failures < MAX_FAILURES:
        return {"status": "failed", "failures": failures}
    await db.q().execute(
        "UPDATE memory_tidy_state SET disabled_at = $2, updated_at = $2 "
        "WHERE user_id = $1 AND disabled_at IS NULL",
        user_id,
        now,
    )
    lang = await lang_of_user(db.q(), user_id)
    await db.q().execute(
        "INSERT INTO notifications (id, user_id, type, title, body, target, created_at, source) "
        "VALUES ($1, $2, 'NOTICE', $3, $4, '{}'::jsonb, $5, 'push')",
        uuid4(),
        user_id,
        in_lang("기억 자동 정리를 멈췄어요", lang),
        in_lang("정리 결과를 세 번 연속 읽지 못했어요. 기억은 그대로 두고 자동 정리만 껐어요.", lang),
        now,
    )
    return {"status": "disabled", "failures": failures}


async def run_for_user(db: DB, user_id: object, *, propose: Callable[[dict[str, Any]], Awaitable[Any]], now: datetime | None = None) -> dict[str, Any]:
    uid = _uid(user_id)
    if db is None or uid is None:
        return {"status": "skipped"}
    now = now or utcnow()
    state = await db.q().fetchrow(
        "SELECT disabled_at FROM memory_tidy_state WHERE user_id = $1", uid
    )
    if state is not None and state["disabled_at"] is not None:
        return {"status": "disabled"}
    brief = await tidy_brief(db, uid)
    if not brief["memories"]:
        await _mark_success(db, uid, now)
        return {"status": "empty"}
    try:
        raw = await propose(brief)
        operations = parse_operations(raw, brief["memories"])
    except TidyRejected as err:
        return await _record_failure(db, uid, now, str(err))
    except TidyOutputError as err:
        return await _record_failure(db, uid, now, str(err))
    except Exception as err:
        # Provider 5xx/429 is not the model producing bad output: do not count it (O-50).
        if category_of(err) in {UPSTREAM, RATE_LIMIT}:
            return {"status": "retry_provider"}
        raise
    expected = {m["id"]: m["updated_at"] for m in brief["memories"]}
    try:
        applied = await apply_operations(db, uid, operations, expected=expected)
    except TidyConflict:
        return {"status": "conflict", "applied": 0}
    except TidyRejected as err:
        return await _record_failure(db, uid, now, str(err))
    await _mark_success(db, uid, now)
    return {"status": "ok", "applied": applied}


async def run_due(db: DB, *, propose_factory: Callable[[Any], Callable[[dict[str, Any]], Awaitable[Any]]], now: datetime | None = None, limit: int = 20) -> dict[str, Any]:
    """One nightly pass for users whose last run is over 20 hours old. Skips a user who switched memory off, took
    back the AI transfer agreement or asked to leave."""
    now = now or utcnow()
    rows = await db.q().fetch(
        "SELECT u.id FROM users u "
        "WHERE u.deletion_requested_at IS NULL "
        "AND EXISTS (SELECT 1 FROM user_consents c WHERE c.user_id = u.id AND c.ai_transfer_at IS NOT NULL "
        f"AND {switch_on().replace('$1', 'u.id')}) "
        "AND EXISTS (SELECT 1 FROM user_memories m "
        "              WHERE m.user_id = u.id AND m.archived_at IS NULL) "
        "AND NOT EXISTS (SELECT 1 FROM memory_tidy_state s WHERE s.user_id = u.id "
        "                AND (s.disabled_at IS NOT NULL "
        "                     OR s.last_run_at > $1::timestamptz - interval '20 hours')) "
        "ORDER BY u.id LIMIT $2",
        now,
        max(1, min(int(limit), 100)),
    )
    counts: dict[str, int] = {}
    for row in rows or []:
        propose = propose_factory(row["id"])
        result = await run_for_user(db, row["id"], propose=propose, now=now)
        status = str(result.get("status") or "unknown")
        counts[status] = counts.get(status, 0) + 1
    return {"users": len(rows or []), "results": counts}


def managed_propose_factory(gate: Any) -> Callable[[Any], Callable[[dict[str, Any]], Awaitable[dict[str, Any]]]] | None:
    """Build a per-user light-model proposer, or None when no managed model is configured."""
    from app.domain import entities as ent
    from app.domain.managed_ai import with_managed_default
    from app.harness.evidence_loop.subagent import light_model, single_call
    from app.harness.model import GateModel

    raw = with_managed_default(None)
    if gate is None or raw is None:
        return None

    def factory(user_id: object) -> Callable[[dict[str, Any]], Awaitable[dict[str, Any]]]:
        model = GateModel(gate, str(user_id), ent.AiOptions(**raw), None, {})
        light = light_model(model) or model

        async def propose(brief: dict[str, Any]) -> dict[str, Any]:
            return await single_call(light, TIDY_SYSTEM, brief)

        return propose

    return factory
