import json
import os
from dataclasses import replace
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest

from app.harness.core_client import CoreError
from app.harness.personal import (
    code_session,
    google_tools,
    linked_file_tools,
    memory_tools,
    terms,
    tools,
)
from app.harness.personal.tools import enabled_personal_tools
from app.harness.registry import REGISTRY
from app.harness.runtime import HarnessRuntime
from tests.harness_fakes import CONV, USER, Rows, ScriptedLC, run, service
from tests.test_harness_runtime import _payload

# services/core-api/test/terms-1-4.test.ts reads the same file.
CASES = json.loads((Path(__file__).parents[3] / "db/tests/terms-1-4-cases.json").read_text())


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_rule(case):
    env = {key: value for key, value in
           (("APP_ENV", case["appEnv"]), ("TERMS_1_4_PUBLISHED_ON", case["publishedOn"])) if value is not None}
    assert terms.apply(case["termsVersion"], env, datetime.fromisoformat(case["now"])) is case["expected"]


# Three accounts: what they agreed to, the publish day (2099: not in effect yet) and whether the terms apply.
ACCOUNTS = [
    pytest.param("1.3", "2099-01-01", False, id="old account before the effective day"),
    pytest.param("1.3", "2026-01-01", True, id="old account after the effective day"),
    pytest.param("1.4", "2099-01-01", True, id="new account during the notice"),
]
GOOGLE = {"search_calendar_events", "find_free_slots", "create_google_event", "watch_calendar",
          "drive_list_files", "drive_import_file"}
GATED = GOOGLE | {"notion_list_pages", "notion_import_page", "github_list_files", "github_read_file",
         "open_code_session", "list_tasks", "upsert_task", "suggest", "offer_check"}
NOTE = "이 사용자에게는 아직 열리지 않은 기능: "


class Agreed(Rows):
    def __init__(self, version):
        super().__init__()
        self.version = version

    async def fetchval(self, sql, *args):
        if "SELECT terms_version FROM user_consents" in sql:
            if isinstance(self.version, Exception):
                raise self.version
            return self.version
        return await super().fetchval(sql, *args)


async def _turn(monkeypatch, version):
    offered, seen = [], []

    class Capture(ScriptedLC):
        def bind_tools(self, tools, **kwargs):
            offered.append({tool.name if hasattr(tool, "name") else tool["function"]["name"] for tool in tools})
            return super().bind_tools(tools, **kwargs)

        async def ainvoke(self, messages, **kwargs):
            seen.append([str(message.content) for message in messages])
            return await super().ainvoke(messages, **kwargs)

    for flag in ("GOOGLE_CALENDAR_ENABLED", "GOOGLE_CALENDAR_WATCH_ENABLED",
                 "GOOGLE_DRIVE_ENABLED", "NOTION_ENABLED", "GITHUB_READ_ENABLED",
                 "BOT_TASKS_ENABLED"):
        monkeypatch.setenv(flag, "true")
    monkeypatch.setitem(REGISTRY, "personal", replace(REGISTRY["personal"], tools=enabled_personal_tools()))
    ScriptedLC.replies = [{"content": "네"}]
    await run(HarnessRuntime(service(Agreed(version)), model_cls=Capture), _payload())
    return offered[-1], seen[-1]


async def test_tools_note_and_fixed_prompt_of_the_three_accounts(monkeypatch):
    fixed = set()
    for account in ACCOUNTS:
        version, published, on = account.values
        monkeypatch.setenv("TERMS_1_4_PUBLISHED_ON", published)
        offered, seen = await _turn(monkeypatch, version)
        assert (offered >= GATED) is on, account.id
        assert bool(GATED & offered) is on, account.id
        notes = [content for content in seen if content.startswith(NOTE)]
        assert bool(notes) is not on, account.id
        if not on:
            assert notes[0].startswith(NOTE + "Google 캘린더, Google Drive, Notion, GitHub 저장소 읽기, Code, 할 일 목록과 정해진 시간에 확인하기.")
        fixed.add(seen[0])
    assert len(fixed) == 1


@pytest.mark.parametrize(("version", "published", "on"), ACCOUNTS)
async def test_the_code_session_and_the_tools_refuse(monkeypatch, version, published, on):
    monkeypatch.setenv("TERMS_1_4_PUBLISHED_ON", published)
    for flag in ("GOOGLE_CALENDAR_ENABLED", "GITHUB_READ_ENABLED", "CODE_ENABLED"):
        monkeypatch.setenv(flag, "true")
    db = SimpleNamespace(q=lambda: Agreed(version))
    ctx = SimpleNamespace(db=db, user_id=str(USER))

    async def emitted(*_args):
        return True

    # Past the terms check the next refusal is enough: this turn already opened a session.
    monkeypatch.setattr(code_session, "_already_emitted", emitted)

    refused = await code_session.code_refusal(db, str(USER), str(CONV), str(uuid4()))
    assert ((refused or {}).get("error") == "CODE_UNAVAILABLE") is not on
    if not on:
        # No card is stored or shown, and no tool reaches the database or core.
        await code_session.ask_open_code(db, {"user_id": str(USER)}, "# 계획")
        for call in (
            memory_tools._list_tasks,
            memory_tools._upsert_task,
            memory_tools._suggest,
            memory_tools._offer_check,
            linked_file_tools._github_list_files,
            google_tools._search_calendar_events,
            google_tools._find_free_slots,
        ):
            assert await call(ctx, None) == {"error": "FEATURE_DISABLED"}


async def test_a_failed_read_counts_as_not_applying(monkeypatch):
    monkeypatch.setenv("TERMS_1_4_PUBLISHED_ON", "2099-01-01")
    db = SimpleNamespace(q=lambda: Agreed(RuntimeError("down")))
    assert await terms.terms_apply(db, USER) is False


def test_a_checkpoint_without_the_key_has_not_been_asked(monkeypatch):
    monkeypatch.setenv("TERMS_1_4_PUBLISHED_ON", "2099-01-01")
    assert terms.withheld_tools({}) == GATED
    monkeypatch.setenv("TERMS_1_4_PUBLISHED_ON", "2026-01-01")
    assert terms.withheld_tools({}) == set()


@pytest.mark.parametrize("name", ["notion_list_pages", "notion_import_page", "github_read_file",
                                  "watch_calendar", "drive_import_file"])
async def test_the_tools_pass_on_cores_refusal(monkeypatch, name):
    for flag in ("GOOGLE_CALENDAR_ENABLED", "GOOGLE_DRIVE_ENABLED", "NOTION_ENABLED", "GITHUB_READ_ENABLED"):
        monkeypatch.setenv(flag, "true")

    class Refusing:
        async def call(self, *args, **kwargs):
            raise CoreError(403, "FEATURE_DISABLED", "off")

    ctx = SimpleNamespace(core=Refusing(), user_id=USER, company_id=None, job_id="job", tool_call_id="call")
    args = SimpleNamespace(page_id="p", repo="acme/repo", path="a.md", file_id="f")
    assert await getattr(tools, f"_{name}")(ctx, args) == {"error": "FEATURE_DISABLED"}


async def test_drive_and_google_calendar_answer_cores_refusal(monkeypatch):
    for flag in ("GOOGLE_CALENDAR_ENABLED", "GOOGLE_DRIVE_ENABLED"):
        monkeypatch.setenv(flag, "true")

    class Off:
        async def call(self, method, *args, **kwargs):
            if method == "GET":
                return {"enabled": False, "connected": False, "files": []}
            raise CoreError(403, "FEATURE_DISABLED", "off")

    ctx = SimpleNamespace(core=Off(), user_id=str(USER), company_id=None, job_id="job", tool_call_id="call")
    assert await linked_file_tools._drive_list_files(ctx, None) == {"error": "FEATURE_DISABLED"}
    create = next(tool for tool in tools.PERSONAL_TOOLS if tool.name == "create_google_event")
    args = SimpleNamespace(model_dump=lambda **_: {})
    assert await create.run(ctx, args) == {"error": "FEATURE_DISABLED"}


async def test_the_agreement_is_read_from_a_migrated_database(monkeypatch):
    url = os.environ.get("BILLING_PG_URL")
    if not url:
        pytest.skip("BILLING_PG_URL not set")
    asyncpg = pytest.importorskip("asyncpg")
    monkeypatch.setenv("TERMS_1_4_PUBLISHED_ON", "2099-01-01")
    conn = await asyncpg.connect(url)
    db, uid = SimpleNamespace(q=lambda: conn), uuid4()
    try:
        await conn.execute(
            "INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1, 'email', $2, 'a')",
            uid, str(uid))
        assert await terms.terms_apply(db, uid) is False
        await conn.execute(
            "INSERT INTO user_consents (user_id, reference_data, terms_version, age14_at, service_terms_at, privacy_at) "
            "VALUES ($1, false, '1.3', now(), now(), now())",
            uid)
        assert await terms.terms_apply(db, uid) is False
        await conn.execute("UPDATE user_consents SET terms_version = '1.4' WHERE user_id = $1", uid)
        assert await terms.terms_apply(db, uid) is True
    finally:
        await conn.execute("DELETE FROM users WHERE id = $1", uid)
        await conn.close()
