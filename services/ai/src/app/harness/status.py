"""What a running job is doing, said with `status`, and the steps that failed, said with `notice`.

The runtime binds one `Run` per job. Every site that starts a phase calls a function here, so no
other code builds a status payload. Core writes the `queued` status at enqueue; the phases below are
the AI service's.
"""

from __future__ import annotations

import contextvars
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Literal

from app.harness.tools import emit

CardFor = Literal["answer", "confirm"]

THINKING = "생각 중"
WORKING = "작업 중"
BUSY = "이용이 많아 잠시 기다리는 중"
WAITING: dict[CardFor, str] = {
    "answer": "답을 기다리고 있어요",
    "confirm": "확인을 기다리고 있어요",
}

# The status line of a document flow, word for word and in the order of board ChatBotStatusSteps
# (design version 480). The coordinator's ruling of 2026-11-13: the server says exactly these.
STEPS = (
    "서류를 읽는 중",
    "공고 요건을 읽는 중",
    "필수·우대 스택을 뽑는 중",
    "기술 스택을 비교하는 중",
    "경력 수준을 비교하는 중",
    "적합도를 계산하는 중",
    "고칠 곳을 고르는 중",
    "경력 섹션을 쓰는 중",
    "자기소개서를 쓰는 중",
    "서류 양식을 고르는 중",
    "PDF로 만드는 중",
    "결과를 검토하는 중",
    "내 서류에 저장하는 중",
)
(
    READ_DOCUMENT,
    READ_POSTING,
    PICK_STACKS,
    COMPARE_STACKS,
    COMPARE_LEVEL,
    SCORE_FIT,
    PICK_FIXES,
    WRITE_CAREER,
    WRITE_COVER_LETTER,
    PICK_TEMPLATE,
    MAKE_PDF,
    REVIEW_RESULT,
    SAVE_DOCUMENT,
) = STEPS


# The status line of a tool while it runs, keyed by tool name. A short noun and "는 중", no period.
TOOL_STATUS = {
    "propose_followup": "후속 연락을 잡는 중",
    "request_secure_input": "보안 입력을 준비하는 중",
    "request_secret_use": "비밀 사용을 확인하는 중",
    "site_open": "사이트를 여는 중",
    "site_click": "사이트에서 누르는 중",
    "site_type": "사이트에 입력하는 중",
    "site_select": "사이트에서 고르는 중",
    "site_upload": "파일을 올리는 중",
    "site_submit": "사이트에서 제출하는 중",
    "site_fill_secret": "저장한 정보를 넣는 중",
    "site_close": "사이트를 닫는 중",
    "fill_form": "양식을 채우는 중",
    "submit_form": "사이트에서 제출하는 중",
    "view_page": "본문을 읽는 중",
    "request_live_view": "화면을 준비하는 중",
    "search_postings": "공고를 찾는 중",
    "find_matching_postings": "맞는 공고를 찾는 중",
    "get_posting": "공고 요건을 읽는 중",
    "list_bookmarks": "저장한 공고를 보는 중",
    "list_applications": "지원 현황을 보는 중",
    "list_documents": "서류 목록을 보는 중",
    "get_document": "서류를 읽는 중",
    "list_offers": "받은 제안을 보는 중",
    "get_offer": "제안 내용을 읽는 중",
    "list_calendar_events": "일정을 보는 중",
    "get_my_profile": "프로필을 보는 중",
    "search_profiles": "허브 프로필을 찾는 중",
    "list_posts": "글을 보는 중",
    "get_fit_score": "적합도를 계산하는 중",
    "search_career_context": "경력 자료를 찾는 중",
    "read_page": "페이지를 읽는 중",
    "read_sources": "자료를 함께 읽는 중",
    "read_guide": "안내서를 읽는 중",
    "drive_list_files": "Drive 파일을 보는 중",
    "notion_list_pages": "Notion 페이지를 보는 중",
    "recall_result": "도구 결과를 다시 읽는 중",
    "open_code_session": "코드 세션을 여는 중",
    "bookmark_posting": "공고를 저장하는 중",
    "unbookmark_posting": "저장한 공고에서 빼는 중",
    "create_calendar_event": "일정을 추가하는 중",
    "create_google_event": "Google 캘린더에 일정을 추가하는 중",
    "drive_import_file": "Drive 파일을 읽는 중",
    "notion_import_page": "Notion 페이지를 읽는 중",
    "update_calendar_event": "일정을 고치는 중",
    "edit_document": "서류를 고치는 중",
    "start_document": "서류 작성을 준비하는 중",
    "prepare_interview": "면접 준비를 시작하는 중",
    "remember": "기억해 두는 중",
    "recall_memories": "기억을 찾는 중",
    "forget_memory": "기억을 지우는 중",
    "read_memory_topic": "주제 메모를 읽는 중",
    "write_memory_topic": "주제 메모를 저장하는 중",
    "list_recent_outcomes": "최근 지원 결과를 보는 중",
    "list_tasks": "할 일을 보는 중",
    "get_agenda": "오늘 할 일을 보는 중",
    "upsert_task": "할 일을 저장하는 중",
    "suggest": "챙겨볼 제안을 남기는 중",
    "offer_check": "확인 카드를 준비하는 중",
    "apply_to_posting": "공고에 지원하는 중",
    "apply_link": "공고 링크를 찾는 중",
    "update_application_stage": "지원 단계를 바꾸는 중",
    "accept_offer": "제안을 수락하는 중",
    "decline_offer": "제안을 거절하는 중",
    "send_offer_message": "제안에 답장을 보내는 중",
    "create_post": "글을 올리는 중",
    "create_comment": "댓글을 남기는 중",
    "follow_user": "팔로우하는 중",
    "update_my_profile": "프로필을 고치는 중",
    "delete_calendar_event": "일정을 지우는 중",
    "send_offer": "제안을 보내는 중",
    "list_company_postings": "우리 공고를 보는 중",
    "list_applicants": "지원자를 보는 중",
    "get_applicant": "지원자 서류를 읽는 중",
    "get_applicant_counts": "지원자 수를 세는 중",
    "get_profile": "인재 프로필을 읽는 중",
    "get_company": "회사 정보를 보는 중",
    "draft_posting": "공고 초안을 쓰는 중",
    "update_posting_draft": "공고 초안을 고치는 중",
    "publish_posting": "공고를 게시하는 중",
    "update_published_posting": "게시한 공고를 고치는 중",
    "close_posting": "공고를 마감하는 중",
    "change_applicant_stage": "지원자 단계를 바꾸는 중",
    "create_company_post": "회사 글을 올리는 중",
    "start_posting": "공고 작성을 준비하는 중",
    "review_applicant": "지원자 서류를 검토하는 중",
    "review_attachment": "첨부 서류를 검토하는 중",
    "list_attachments": "올린 PDF를 찾는 중",
    "find_talent": "맞는 인재를 찾는 중",
}


def tool_status(name: str) -> str:
    """Never a raw tool name: a tool with no line says WORKING."""
    return TOOL_STATUS.get(name, WORKING)


def _writing(state: dict[str, Any]) -> str:
    return (
        WRITE_COVER_LETTER
        if set(state.get("output_targets") or ()) == {"cover_letter"}
        else WRITE_CAREER
    )


# The line each node of the document flow starts, keyed by its name in the graph. None marks a gate
# or a router: it asks with its own `waiting` status. Two lines start inside a node, where its slow
# part begins: SCORE_FIT before the fit judge of classify_scenario, SAVE_DOCUMENT before p6_present
# saves.
NODE_STATUS: dict[str, str | Callable[[dict[str, Any]], str] | None] = {
    "p0_mode": READ_DOCUMENT,
    "p0i_intake": READ_DOCUMENT,
    "p1_analyze": READ_POSTING,
    "parse_resume": PICK_STACKS,
    "explore_github": PICK_STACKS,
    "analyze_job": PICK_STACKS,
    "classify_scenario": COMPARE_STACKS,
    "p2b_feedback": PICK_FIXES,
    "p2_strategy": PICK_FIXES,
    "p3_craft": _writing,
    "p3c_boost": WRITE_CAREER,
    "p4a_review": PICK_FIXES,
    "p4b_design": PICK_TEMPLATE,
    "p5_publish": MAKE_PDF,
    "p6_present": REVIEW_RESULT,
    "p2x_approach": PICK_FIXES,
    "p2x_validate": COMPARE_LEVEL,
    "p2x_blueprints": WRITE_CAREER,
    "p2x_validate_bp": REVIEW_RESULT,
    "g0": None,
    "g_output_targets": None,
    "g_tone": None,
    "g_intake": None,
    "g1": None,
    "g_feedback": None,
    "g2": None,
    "g3": None,
    "p3c_cycle": None,
    "g_quality": None,
    "g4a": None,
    "g_read_failed_notice": None,
    "g_read_failed": None,
    "g_ask": None,
    "g6": None,
    "g_approach": None,
    "g_level": None,
    "g_prevention": None,
    "g_validate_cap": None,
    "g2x": None,
    "g_path": None,
}


def wire_time(at: datetime) -> str:
    """The instant as core writes `since` (ai-jobs.ts QUEUED_STATUS), so a run has one string."""
    return at.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


@dataclass
class Run:
    """One job of a turn: its id, its start, and the last status it sent.
    Only a bot thread announces: the web's lists and streams read status rows as before."""

    job_id: str
    since: str
    announce: bool
    last: tuple[str, str] | None = None
    # Who this job runs for. In a company conversation a teammate's answer resumes another
    # member's turn, and the writes it unblocks go out in the answerer's name.
    user_id: str = ""
    # The offer_check card this job made: its waiting status is said again when the turn ends.
    offer: str = ""
    # The memory switch as this job read it, so the search for past talk does not read it again.
    memory_on: bool | None = None

    def status(self, phase: str, text: str) -> dict[str, str] | None:
        """The phase's event, or None when it repeats the last one: a tool loop thinks once."""
        if not self.announce or (phase, text) == self.last:
            return None
        self.last = (phase, text)
        return {"type": "status", "text": text, "phase": phase, "since": self.since}


current_run: contextvars.ContextVar[Run | None] = contextvars.ContextVar(
    "harness_run", default=None
)


def running_job() -> str:
    """The job running now. A resumed flow's state keeps the job that started it, for card ids."""
    run = current_run.get()
    return run.job_id if run is not None else ""


def acting_user(state: Mapping[str, Any]) -> str:
    """The user a tool call acts as: the running job's, else the state's."""
    run = current_run.get()
    return (run.user_id if run is not None else "") or str(state.get("user_id") or "")


def job_of(state: Mapping[str, Any]) -> str:
    """The job to bill: the running one, since a gate answer resumes a state that keeps the job that opened the gate."""
    return running_job() or str(state.get("job_id") or "")


def _send(phase: str, text: str) -> None:
    run = current_run.get()
    event = run.status(phase, text) if run is not None else None
    if event is not None:
        emit(event)


def thinking() -> None:
    _send("thinking", THINKING)


def working(text: str) -> None:
    _send("working", text)


def waiting_text(card_for: CardFor, label: str | None = None) -> str:
    return f"{label} · 확인을 기다리는 중" if label else WAITING[card_for]


def waiting(card_id: object, card_for: CardFor, label: str | None = None) -> None:
    """Sent once per card, just before its `approval` or `choice`. `since` is its asking time.
    A write's card says what it waits on by its label (personal/tools.py CARD_LABEL)."""
    event = waiting_event(card_id, card_for, label)
    if event is not None:
        emit(event)


def waiting_event(card_id: object, card_for: CardFor, label: str | None = None) -> dict[str, str] | None:
    """waiting()'s status, for a caller outside a graph node."""
    run = current_run.get()
    if run is None or not run.announce:
        return None
    text = waiting_text(card_for, label)
    run.last = ("waiting", text)
    return {
        "type": "status",
        "text": text,
        "phase": "waiting",
        "since": wire_time(datetime.now(UTC)),
        "for": card_for,
        "cardId": str(card_id),
    }


def notice(text: str) -> None:
    """A step failed and the run goes on. A rejected card is not a notice."""
    run = current_run.get()
    if run is None or run.announce:
        emit({"type": "notice", "text": text})


def with_status(name: str, node: Callable[[Any], Awaitable[Any]]) -> Any:
    """The node, sending its NODE_STATUS line when it starts. A node without a key fails here."""
    line = NODE_STATUS[name]
    if line is None:
        return node

    async def started(state: Any) -> Any:
        working(line(state) if callable(line) else line)
        return await node(state)

    return started
