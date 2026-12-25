"""Every app screen the backend names comes from app_screens.SCREENS (push-bot's own menu names)."""
# ruff: noqa: RUF001 - menu paths as the app writes them
from __future__ import annotations

import re
from pathlib import Path

from app.domain.app_screens import SCREENS
from app.domain.ui_text import english_text
from app.harness.personal.prompt import BILLING_WEB, fixed_prompt, identity_prompt

SRC = Path(__file__).resolve().parents[1] / "src" / "app"
_PATH = re.compile(r"(?:마이|보관함|My|Library) › [^\n\"'.,()]+")


def test_the_bot_gets_every_screen_in_both_languages():
    note = identity_prompt({"kind": "push"})
    for screen in SCREENS.values():
        assert f"{screen.ko} (영어: {screen.en})" in note
    assert "마이 › 구독관리" in note and "My › Notifications" in note


def test_a_bot_run_names_no_screen_outside_the_list():
    known = {name for screen in SCREENS.values() for name in (screen.ko, screen.en)}
    text = identity_prompt({"kind": "push"}) + fixed_prompt()
    for found in _PATH.findall(text):
        assert any(found.startswith(name) for name in known), found
    assert "제안함" not in text


def test_no_other_file_spells_a_screen_path():
    allowed = {"app_screens.py", "ui_text_en.json"}
    for path in [*SRC.rglob("*.py"), *SRC.rglob("*.md"), *SRC.rglob("*.json")]:
        if path.name not in allowed:
            text = path.read_text(encoding="utf-8").replace(BILLING_WEB, "")  # dropped for a bot
            assert not _PATH.findall(text), path


def test_a_card_that_names_a_screen_has_its_english_name():
    assert english_text(SCREENS["documents"].ko) == SCREENS["documents"].en


def test_the_web_wording_stays():
    assert "설정에서 할 수 있어요" in BILLING_WEB
