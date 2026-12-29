"""O-144/F-09: structured suggestions and write-less check offers from a routine."""

from __future__ import annotations

import re
import unicodedata
from datetime import datetime, timedelta
from typing import Any
from uuid import uuid4

from app.harness.approvals import insert_chat_approval
from app.harness.reply_lang import turn_lang
from app.harness.status import current_run
from app.harness.tools import emit
from app.harness.turn_zone import turn_zone

_MAX_KEY = 200
# Words true on one day only. Not the day of a date ("12월 24일 후속"), not "오늘의집",
# "내일배움카드" or "내일채움공제" (names), and not inside another word ("국내일자리", "안내일").
_RELATIVE_DAY = re.compile(
    r"(?<![가-힣])(?:오늘(?!의\w)|내일(?!배움|채움)|모레)|글피|하루\s*남"
    r"|(?<![\d월])(?<!월 )\d+\s*일\s*(?:남|뒤|후)"
    r"|(?<![a-z0-9])(?:d-\d+|today|tomorrow|tonight|in \d+ days?|\d+ days? (?:left|from now)"
    r"|a day from now)(?![a-z0-9])",
    re.IGNORECASE,
)


def normalize_suggestion_key(raw: str) -> str:
    """One key for the same suggestion, and the same key check_feedback hides."""
    text = unicodedata.normalize("NFKC", raw or "").strip().casefold()
    text = re.sub(r"\s+", "-", text)
    text = re.sub(r"[^\w:.-]+", "", text)
    if not text.startswith("suggestion:"):
        text = "suggestion:" + text
    return text[:_MAX_KEY]


async def create_suggestion(
    ctx: Any,
    *,
    item_key: str,
    title: str,
    body: str = "",
    source_kind: str | None = None,
    source_id: str | None = None,
) -> dict[str, Any]:
    key = normalize_suggestion_key(item_key)
    if ctx.db is None:
        return {"error": "UNAVAILABLE"}
    if not title.strip():
        return {"error": "TITLE_REQUIRED", "note": "[시스템] 제안 제목이 필요해요. 제목을 넣어 다시 불러요."}
    if _RELATIVE_DAY.search(title) or _RELATIVE_DAY.search(body):
        today = datetime.now(turn_zone.get())
        tomorrow = today + timedelta(days=1)
        english = turn_lang.get() == "en"
        today_name = f"{today:%B} {today.day}" if english else f"{today.month}월 {today.day}일"
        tomorrow_name = f"{tomorrow:%B} {tomorrow.day}" if english else f"{tomorrow.month}월 {tomorrow.day}일"
        return {
            "error": "RELATIVE_DAY",
            "note": "[시스템] 제안은 며칠 동안 목록에 남아요. "
            f"오늘은 {today_name}, "
            f"내일은 {tomorrow_name}이에요. "
            "날짜로 바꿔서 다시 불러요.",
        }
    hidden = await ctx.db.q().fetchrow(
        "SELECT 1 FROM check_feedback WHERE user_id = $1 AND item_key = $2 "
        "AND expires_at > now() LIMIT 1",
        ctx.user_id,
        key,
    )
    if hidden:
        return {"status": "suppressed", "itemKey": key}
    suggestion_id = uuid4()
    inserted = await ctx.db.q().fetchrow(
        "INSERT INTO bot_suggestions (id, user_id, bot_id, item_key, title, body, "
        "source_kind, source_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) "
        "ON CONFLICT (user_id, item_key) DO UPDATE SET title = EXCLUDED.title, "
        "body = EXCLUDED.body, source_kind = EXCLUDED.source_kind, "
        "source_id = EXCLUDED.source_id, status = 'active', updated_at = now() "
        "WHERE bot_suggestions.status = 'dismissed' RETURNING id",
        suggestion_id,
        ctx.user_id,
        ctx.bot_id,
        key,
        title.strip()[:300],
        body.strip()[:2000],
        source_kind,
        source_id,
    )
    if inserted is None:
        return {"status": "duplicate", "itemKey": key}
    stored_id = str(inserted["id"])
    card = {
        "type": "result",
        "source": "suggestion",
        "heading": "챙겨볼 게 있어요",
        "title": title.strip()[:300],
        "summary": body.strip()[:2000],
        "sid": str(uuid4()),
        "suggestionId": stored_id,
        "itemKey": key,
        "actions": [
            {
                "id": "dismiss",
                "label": "관심 없어요",
                "method": "POST",
                "path": f"/api/v1/me/suggestions/{stored_id}/dismiss",
            }
        ],
    }
    if source_kind and source_id:
        card["sources"] = [{"kind": source_kind, "id": source_id}]
    emit(card)
    return {"status": "suggested", "itemKey": key, "suggestionId": stored_id}


async def offer_check(ctx: Any, *, title: str, question: str = "") -> dict[str, Any]:
    """A choice card that records an answer and changes no user data."""
    card_id = str(uuid4())
    event = {
        "type": "choice",
        "id": card_id,
        "kind": "CHECK_OFFER",
        "gate": "offer_check",
        "title": title.strip()[:200],
        "question": question.strip()[:300] or "확인해 볼까요?",
        "options": [
            {"id": "yes", "label": "네, 확인해 주세요"},
            {"id": "later", "label": "나중에요"},
        ],
    }
    await insert_chat_approval(
        ctx.db,
        ctx.user_id,
        ctx.conversation_id,
        event,
        None,
        tool_args={"gate": "offer_check", "title": event["title"], "question": event["question"]},
    )
    emit(event)
    run = current_run.get()
    if run is not None:
        run.offer = card_id
    return {"offered": True, "id": card_id}
