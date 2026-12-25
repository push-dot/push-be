from __future__ import annotations

import json
import os
from functools import partial
from pathlib import Path
from typing import Any
from uuid import UUID

from langchain_core.messages import SystemMessage

from app.config import site_writes_off
from app.domain.app_screens import SCREENS, screens_note

_REFERENCES = Path(__file__).resolve().parents[2] / "resources" / "super-resume" / "references"

WEB_IDENTITY = "당신은 Push에서 구직자의 커리어를 돕는 에이전트예요."
PLAN_WEB = "요금제에 따라 참고하는 연차 범위와 점수대가 달라요. 모델 이름은 말하지 않아요."
PLAN_APP = "플랜에 따라 참고하는 연차 범위와 점수대가 달라요. 모델 이름은 말하지 않아요."
_ARROW = chr(0x203A)
BILLING_WEB = (
    "결제, 요금제 변경, 동의 변경, 계정 삭제, 회사 인증은 하지 않아요. "
    f"마이 {_ARROW} 설정에서 할 수 있어요."
)
BILLING_APP = (
    "결제, 플랜 변경, 동의 변경, 회원 탈퇴, 회사 인증은 대신 하지 않아요. "
    f"결제와 플랜은 {SCREENS['plan'].ko}, 동의는 {SCREENS['account'].ko}, "
    f"회원 탈퇴는 {SCREENS['delete_account'].ko}에서 사용자가 해요."
)
GUIDE_NOTE = (
    "긴 절차가 필요하면 read_guide(name)로 안내서를 읽어요. "
    "site_apply, documents, job_search가 있어요."
)
GUIDE_NOTE_NO_SITE = (
    "긴 절차가 필요하면 read_guide(name)로 안내서를 읽어요. "
    "documents, job_search가 있어요."
)

# What the lines about logins say while site_writes_off(): first words of the line, then the line instead ("" drops it).
_NO_LOGINS = {
    "비밀번호, 인증 코드, 아이디": (
        "비밀번호, 인증 코드, 아이디, 주민등록번호, 카드 번호 같은 민감한 값을 채팅으로 물어보지 않아요. "
        "사용자가 로그인 정보를 저장하거나 대신 로그인해 달라고 하면 아직 할 수 없는 기능이라고 말해요. "
        "채용 사이트는 로그인 없이 읽고, 로그인해야 볼 수 있으면 그렇다고 말해요. "
        "사용자가 이런 값을 채팅에 보내려 하면 말려요."),
    "로그인 중에 사이트가": "",
    "사이트 일은 site_open": "",
    "보안 입력 카드가 열리지": "",
    "사용자의 마지막 메시지에 secret_in_chat": (
        "사용자의 마지막 메시지에 secret_in_chat 이벤트가 있었거나 값이 '••••'로 가려져 있으면 앱이 값을 "
        "지웠다고 이미 알렸어요. 그 말을 되풀이하지 않고 메시지의 나머지 요청만 이어서 해요. "
        "채팅에 남은 값은 다시 말하거나 쓰지 않아요."),
}


def _without_logins(line: str) -> str | None:
    """The line as production reads it, or None where it is dropped."""
    for start, instead in _NO_LOGINS.items():
        if line.startswith(start):
            return instead or None
    return line


# Lines that name applying, in web-only form: first words of the line, then (part, instead).
_WEB_APPLY = {
    "바꾸기 전에 읽기 도구로": (
        ("지원, 제안 수락과 거절", "제안 수락과 거절"),),
    "바꾸는 일은 글로 먼저": (
        ("지원하기와 제안 수락은", "제안 수락은"),
        ("지원하기, 제안 수락, 제안 거절은", "제안 수락, 제안 거절은")),
    "새 이력서, 포트폴리오": (
        (" 그 공고에 지원할 때는 공고용 사본을 document_ids로 넣어요.", ""),),
    "- 버튼은": (('"지원하기"', '"저장하기"'),),
    "사이트 일은 site_open": (
        ("지원서나 이력서 칸은", "이력서 칸은"),
        ("지원, 제출, 삭제, 저장처럼", "제출, 삭제, 저장처럼")),
}


def _without_applying(line: str) -> str:
    for start, changes in _WEB_APPLY.items():
        if line.startswith(start):
            for part, instead in changes:
                line = line.replace(part, instead)
    return line


def made_for_note(resume: dict[str, Any]) -> str | None:
    """For the model only: the posting the conversation's document was made for, so it can answer
    a request to apply with that posting's link."""
    from app.framework.untrusted import as_data

    if not apply_on_web_only():
        return None
    inputs = resume.get("inputs") or {}
    analysis = resume.get("analysis") or {}
    posting = inputs.get("posting") or analysis.get("jobs") or {}
    if isinstance(posting, list):
        posting = posting[0] if posting else {}
    try:
        posting_id = str(UUID(str(inputs["postingId"])))
    except (KeyError, ValueError):
        posting_id = ""
    if not (posting_id or posting):
        return None
    company = str(posting.get("company") or "").strip()
    lines = ["[시스템] 이 대화에서 서류를 맞춘 공고예요. 사용자가 다른 공고를 말하지 "
             "않고 지원하겠다고 하거나 공고 링크를 달라고 하면 이 공고를 말하는 거예요."]
    if company:
        lines.append(as_data(company, "posting_company", None))
    if posting_id:
        lines.append(f"apply_link를 posting_id {posting_id}로 불러요. "
                     "posting_id는 사용자에게 말하지 않아요.")
        return "\n".join(lines)
    pages = inputs.get("pages") or {}
    address = str(posting.get("url") or next(
        (url for url in pages
         if str(url).startswith(("http://", "https://")) and "github.com" not in str(url).lower()),
        ""))
    lines.append("Push에 있는 공고가 아니라서 apply_link로 줄 링크가 없어요.")
    if address:
        lines.append("사용자에게 아래 원문 주소를 알려 줘요.\n"
                     + as_data(address, "posting_address", None))
    else:
        lines.append("원문 주소도 없어요. 공고를 본 곳에서 직접 지원하면 된다고 말해요.")
    return "\n".join(lines)


def tasks_off() -> bool:
    """Tasks and suggestions are off on production until BOT_TASKS_ENABLED=true."""
    return (os.environ.get("APP_ENV", "production") != "development"
            and os.environ.get("BOT_TASKS_ENABLED") != "true")


def apply_on_web_only() -> bool:
    return os.environ.get("APPLY_ON_WEB_ONLY") == "true"


def capability_block() -> str:
    """A-03: what this run cannot do, fixed by feature flags instead of a tool list."""
    lines = [
        "지금 이 대화에서 할 수 없는 일이에요.",
        "- 결제, 이용 등급 변경, 동의 변경, 계정 삭제, 회사 인증은 할 수 없어요. "
        "사용자가 앱 화면에서 해요.",
        "- 메일 보내기와 외부 사이트의 되돌릴 수 없는 실행은 사용자 승인 없이는 할 수 없어요.",
        "- 비밀번호, 인증 코드, 주민등록번호, 카드 번호는 채팅으로 받지 않아요.",
    ]
    if site_writes_off():
        lines.append(
            "- 외부 사이트에 로그인하거나 입력하거나 제출할 수 없어요. site_open과 view_page로 읽기만 해요. "
            "지원과 제출은 사용자가 사이트에서 직접 해요.")
        lines.append(
            "- 로그인 정보를 저장하는 기능은 아직 없어요. 저장해 달라고 하면 그렇게 말하고, "
            "아이디나 비밀번호를 채팅으로 묻지 않아요.")
    if apply_on_web_only():
        lines.append(
            "- 공고에 대신 지원할 수 없어요. 지원해 달라고 하면 apply_link로 공고 링크를 받아 "
            "사용자가 웹에서 직접 지원하게 안내해요.")
    if tasks_off():
        lines.append(
            "- 할 일 목록을 저장하거나, 정해진 시간에 먼저 확인하고 알려 줄 수 없어요. "
            "날짜가 있는 일은 캘린더 일정으로 추가할 수 있어요. 추가하기 전에 승인 카드가 떠요.")
    if os.environ.get("GOOGLE_GMAIL_BETA_ENABLED") == "true":
        lines.append("- Gmail은 읽기만 돼요. 메일 보내기, 삭제, 라벨 바꾸기는 할 수 없어요.")
    else:
        lines.append("- Gmail과 외부 메일은 읽을 수 없어요.")
    if os.environ.get("GOOGLE_CALENDAR_ENABLED") == "true":
        lines.append(
            "- Google 캘린더는 읽고 빈 시간을 찾고 일정을 추가할 수 있어요. "
            "사용자가 Google 캘린더에 넣어 달라고 하면 create_google_event를 써요. "
            "추가하기 전에 승인 카드가 떠요. 이미 있는 Google 일정을 고치거나 지울 수는 없어요.")
        if os.environ.get("GOOGLE_CALENDAR_WATCH_ENABLED") != "true":
            lines.append("- Google 캘린더가 바뀌면 알려 주는 것은 아직 할 수 없어요.")
    if os.environ.get("GOOGLE_DRIVE_ENABLED") == "true":
        lines.append(
            "- Google Drive는 사용자가 연결 화면에서 고른 파일만 읽어요. "
            "고른 파일은 drive_list_files로 확인하고 내용은 drive_import_file로 읽어요. "
            f"목록에 없는 파일을 물으면 {SCREENS['connections'].ko}에서 그 파일을 골라 달라고 해요. "
            "Drive를 검색하거나 파일을 고치거나 지울 수는 없어요."
        )
    if os.environ.get("NOTION_ENABLED") == "true":
        lines.append("- Notion은 사용자가 고른 페이지만 읽어요. 고른 페이지는 notion_list_pages로 확인하고 내용은 notion_import_page로 읽어요.")
    if os.environ.get("GITHUB_READ_ENABLED") == "true":
        lines.append("- GitHub 저장소는 읽기만 돼요.")
    return "\n".join(lines)


def _rules() -> str:
    rules = Path(__file__).with_name("prompt.md").read_text(encoding="utf-8").strip()
    # Identity and plan wording are variable: web says 에이전트/요금제, the app says Bot/플랜.
    # They travel in a separate system message so messages[0] stays byte-identical.
    drop = {WEB_IDENTITY, PLAN_WEB, BILLING_WEB}
    lines = [line for line in rules.splitlines() if line not in drop]
    if site_writes_off():
        lines = [kept for line in lines if (kept := _without_logins(line)) is not None]
    if apply_on_web_only():
        lines = [_without_applying(line) for line in lines]
    return "\n".join(lines)


def personal_prompt() -> str:
    rules = _rules()
    core = (_REFERENCES / "core.md").read_text(encoding="utf-8").strip()
    voice = (_REFERENCES / "writing-voice.md").read_text(encoding="utf-8").strip()
    return f"{rules}\n\n{core}\n\n{voice}\n"


def fixed_prompt() -> str:
    """The one fixed system prompt every user shares, with the fixed tail blocks."""
    from app.framework.untrusted import DATA_RULE

    guide_note = GUIDE_NOTE_NO_SITE if site_writes_off() else GUIDE_NOTE
    return f"{personal_prompt()}\n{DATA_RULE}\n{guide_note}\n{capability_block()}\n"


def identity_prompt(bot: dict[str, Any] | None) -> str:
    """The variable identity and plan wording, kept out of messages[0]."""
    if not bot:
        return f"{WEB_IDENTITY}\n{PLAN_WEB}\n{BILLING_WEB}"
    quote = partial(json.dumps, ensure_ascii=False)
    if bot.get("kind") == "push":
        name, helps = "Push Bot", "구직자의 커리어를"
    else:
        name = f"{bot.get('name') or bot.get('company')} Bot"
        helps = f"{quote(bot.get('company') or '')} 회사에 지원하는 구직자를"
    line = f"당신은 Push에서 {helps} 돕는 {quote(name)}이에요."
    if bot.get("postingId"):
        title = quote(bot.get("postingTitle") or "제목 없음")
        line += f" 기준 공고: {title} (posting_id {bot['postingId']})."
    line += f" 자신을 말할 때는 {quote(name)}이나 Bot이라고 하고, 에이전트라고 하지 않아요."
    return f"{line}\n{PLAN_APP}\n{BILLING_APP}\n{screens_note()}"


def fixed_system_message(prompt: str, *, cache: bool = False) -> SystemMessage:
    """messages[0]. Anthropic reads cache_control on the text block; other providers get a plain
    string so their request schema stays untouched."""
    if cache:
        return SystemMessage(
            content=[{"type": "text", "text": prompt, "cache_control": {"type": "ephemeral"}}]
        )
    return SystemMessage(content=prompt)


def reply_language_note(lang: str | None) -> str:
    """Reply language: the one the user asks for, then the message's own, then the request/user
    locale (Korean default)."""
    fallback = "English" if lang == "en" else "Korean"
    return (
        "Reply language: write every reply, card title and choice label in the language "
        "the user asks for in their latest message. If they ask for none, use the language "
        "of that message. If it has no clear language (only a link, "
        f"a name, numbers or emoji), use {fallback}. "
        "The Korean writing rules apply only when you reply in Korean."
    )
