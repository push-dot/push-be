"""What the files of personal tools share."""
from __future__ import annotations

import logging
import os
from datetime import UTC, datetime
from typing import Any

from app.harness.binding import bound_services
from app.harness.card_rows import due_text
from app.harness.tools import ToolContext


def _flag_on(name: str) -> bool:
    return os.environ.get(name) == "true"


async def _audit_read(ctx: ToolContext, event_code: str, step: str, target_id: str | None,
                     args: dict[str, Any]) -> None:
    """Read tools leave an audit row when the run has a database; values never leave args."""
    if ctx.db is None:
        return
    from app.audit import AuditActor, record_audit_event

    try:
        await record_audit_event(
            ctx.db,
            event_code=event_code,
            trigger="bot_turn",
            step=step,
            actor=AuditActor("bot_turn", user_id=ctx.user_id),
            target_id=target_id,
            args=args,
        )
    except Exception as exc:
        logging.getLogger(__name__).warning("read audit not written: %s", type(exc).__name__)
        return


def _svc() -> Any:
    return bound_services.get()


def _cell(row: Any, key: str) -> Any:
    try:
        return row[key]
    except (KeyError, IndexError, TypeError):
        return None


def _with_due_text(task: Any) -> Any:
    """For the model only: tasks.py's own result also goes to the app."""
    if not isinstance(task, dict) or not task.get("due_at"):
        return task
    said = due_text(task["due_at"], datetime.now(UTC))
    return task if said is None else {**task, "due_text": said}


# What a write's card is called on the status line while it waits, "{label} · 확인을 기다리는 중".
# 지원하기 and 이력서 수정 are drawn on boards ChatPh6Apply and ChatApprove.
CARD_LABEL = {
    "open_code_session": "Code에 보내기",
    "site_open": "사이트 열기",
    "site_click": "사이트에서 누르기",
    "site_type": "사이트에 입력",
    "site_select": "사이트에서 선택",
    "site_upload": "사이트에 파일 올리기",
    "site_submit": "사이트에서 제출",
    "site_fill_secret": "저장한 정보 넣기",
    "site_close": "사이트 닫기",
    "fill_form": "사이트 양식 채우기",
    "submit_form": "사이트에서 제출",
    "bookmark_posting": "공고 저장",
    "unbookmark_posting": "공고 저장 취소",
    "create_calendar_event": "일정 추가",
    "create_google_event": "Google 캘린더에 일정 추가",
    "update_calendar_event": "일정 수정",
    "edit_document": "이력서 수정",
    "start_document": "서류 작성",
    "prepare_interview": "면접 준비",
    "remember": "기억하기",
    "forget_memory": "기억 지우기",
    "write_memory_topic": "주제 메모 저장",
    "upsert_task": "할 일 저장",
    "apply_to_posting": "지원하기",
    "update_application_stage": "지원 단계 변경",
    "accept_offer": "제안 수락",
    "decline_offer": "제안 거절",
    "send_offer_message": "제안 답장",
    "send_offer": "커피챗 제안",
    "create_post": "글 올리기",
    "create_comment": "댓글 남기기",
    "follow_user": "팔로우하기",
    "update_my_profile": "프로필 수정",
    "delete_calendar_event": "일정 삭제",
    "watch_calendar": "캘린더 변경 알림",
    "propose_followup": "확인 예약",
}
