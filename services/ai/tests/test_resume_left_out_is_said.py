"""A résumé written without the attached file or without the evidence says so."""
from types import SimpleNamespace

import pytest

from app.domain.ui_text import english_text
from app.harness.personal.resume import closing, graph, phase_model
from tests.test_harness_resume import (
    _Approvals,
    _base,
    _config,
    _drive,
    _graph,
    _PhaseModel,
)

pytestmark = pytest.mark.usefixtures("flat_fit")

_FILE = "첨부 파일을 읽지 못해 빼고 썼는데, 다시 첨부하면 넣을 수 있어요."
_EVIDENCE = "근거 자료를 불러오지 못해 빼고 썼는데, 자료를 다시 첨부하면 넣을 수 있어요."


async def _fail(*_args, **_kwargs):
    raise PermissionError("secret words")


async def test_the_closing_message_names_an_attached_file_that_was_left_out(monkeypatch):
    monkeypatch.setattr(phase_model, "read_source_text", _fail)
    craft = {"markdown": "# 김서준\n- 결제 API", "changes": ["x"]}
    state = _base(phase="analyze", user_id="00000000-0000-4000-8000-000000000001")
    state["inputs"] = {**(state.get("inputs") or {}), "attachments": [{"kind": "file", "id": "f"}]}
    seen = await _drive(
        _graph(_Approvals(), model=_PhaseModel({"analyze": {"scenario": "D"}, "craft": craft})),
        _config(), state)
    tokens = [e["token"] for events, _snap in seen for e in events if "token" in e]
    assert any(_FILE in t for t in tokens)
    assert not any(_EVIDENCE in t for t in tokens)


async def test_evidence_that_could_not_be_loaded_is_named(monkeypatch):
    async def nothing(*_args):
        return ""

    async def no_profile(*_args):
        return "", ""

    monkeypatch.setattr(phase_model, "load_document_markdown", nothing)
    monkeypatch.setattr(phase_model, "load_profile_resume", no_profile)
    monkeypatch.setattr(phase_model, "_fit_document", _fail)
    state = {"inputs": {}}
    await phase_model.resume_source_for(None, state, ctx=SimpleNamespace())
    assert _EVIDENCE in closing.present_message(state, {}, extras=False)


def test_both_lines_have_english():
    assert english_text(_FILE) == (
        "I couldn't read the attached file and wrote without it; attach it again to include it.")
    assert english_text(_EVIDENCE) == (
        "I couldn't load your evidence and wrote without it; "
        "attach the material again to include it.")
