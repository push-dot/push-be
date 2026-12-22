from __future__ import annotations

import json
import os
from functools import partial
from pathlib import Path
from typing import Any

from langchain_core.messages import SystemMessage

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
SITE_ACTIONS_OFF_NOTE = (
    "다른 채용 사이트에 로그인하거나 지원서를 대신 내는 일은 지금 하지 않아요. "
    "공개된 공고 읽기만 도와요."
)
_SITE_ACTIONS_PREFIX = "사이트 일은 site_open으로"


def _site_actions_on() -> bool:
    return os.environ.get("BOT_SITE_ACTIONS_ENABLED") == "true"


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
        lines.append("- Google 캘린더는 읽고 빈 시간을 찾고 일정을 추가할 수 있어요. 사용자가 Google 캘린더에 넣어 달라고 하면 create_google_event를 써요. 추가하기 전에 승인 카드가 떠요. 이미 있는 Google 일정을 고치거나 지울 수는 없어요.")  # noqa: E501
    if os.environ.get("GOOGLE_DRIVE_ENABLED") == "true":
        lines.append(
            "- Google Drive는 사용자가 연결 화면에서 고른 파일만 읽어요. "
            "고른 파일은 drive_list_files로 확인해요. "
            f"목록에 없는 파일을 물으면 {SCREENS['connections'].ko}에서 그 파일을 골라 달라고 해요. "
            "Drive를 검색하거나 파일을 고치거나 지울 수는 없어요."
        )
    if os.environ.get("NOTION_ENABLED") == "true":
        lines.append("- Notion은 사용자가 고른 페이지만 읽어요.")
    if os.environ.get("GITHUB_READ_ENABLED") == "true":
        lines.append("- GitHub 저장소는 읽기만 돼요.")
    return "\n".join(lines)


def _rules() -> str:
    rules = Path(__file__).with_name("prompt.md").read_text(encoding="utf-8").strip()
    # Identity and plan wording are variable: web says 에이전트/요금제, the app says Bot/플랜.
    # They travel in a separate system message so messages[0] stays byte-identical.
    drop = {WEB_IDENTITY, PLAN_WEB, BILLING_WEB}
    site_actions = _site_actions_on()
    lines = []
    for line in rules.splitlines():
        if line in drop:
            continue
        if not site_actions and line.startswith(_SITE_ACTIONS_PREFIX):
            lines.append(SITE_ACTIONS_OFF_NOTE)
            continue
        lines.append(line)
    return "\n".join(lines)


def personal_prompt() -> str:
    rules = _rules()
    core = (_REFERENCES / "core.md").read_text(encoding="utf-8").strip()
    voice = (_REFERENCES / "writing-voice.md").read_text(encoding="utf-8").strip()
    return f"{rules}\n\n{core}\n\n{voice}\n"


def fixed_prompt() -> str:
    """The one fixed system prompt every user shares, with the fixed tail blocks."""
    from app.framework.untrusted import DATA_RULE

    guide_note = GUIDE_NOTE if _site_actions_on() else GUIDE_NOTE_NO_SITE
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
    """Reply language: the user's own message first, then the request/user locale
    (Korean default)."""
    fallback = "English" if lang == "en" else "Korean"
    return (
        "Reply language: write every reply, card title and choice label in the language "
        "of the user's latest message. If that message has no clear language (only a link, "
        f"a name, numbers or emoji), use {fallback}. "
        "The Korean writing rules apply only when you reply in Korean."
    )
