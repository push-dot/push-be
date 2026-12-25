"""A profile version that was not saved is not told as saved, and the log hears of it."""
from types import SimpleNamespace

import pytest

from tests.test_harness_resume import (
    _Approvals,
    _base,
    _config,
    _drive,
    _graph,
    _PhaseModel,
)

pytestmark = pytest.mark.usefixtures("flat_fit")


class _Unsaved:
    async def get(self, user_id, id_):
        raise LookupError

    async def create(self, user_id, application_id, title, *rest):
        return SimpleNamespace(id="00000000-0000-4000-8000-00000000d0c1", revision=1, title=title)

    async def create_version(self, *args):
        raise RuntimeError("secret words")


async def test_a_version_that_was_not_saved_is_not_told_as_saved(caplog):
    from app.harness.personal.tools import bound_services

    craft = {"markdown": "# 김서준\n- 결제 API", "changes": ["x"]}
    outputs = {"analyze": {"scenario": "D"}, "craft": craft}
    token = bound_services.set(SimpleNamespace(document_svc=_Unsaved(), db=None))
    try:
        state = _base(phase="analyze", user_id="00000000-0000-4000-8000-000000000001")
        seen = await _drive(_graph(_Approvals(), model=_PhaseModel(outputs)), _config(), state)
    finally:
        bound_services.reset(token)

    tokens = [e["token"] for events, _snap in seen for e in events if "token" in e]
    assert any("초안(v1)을 만들었어요" in t for t in tokens)
    assert not any("/docs/push/" in t for t in tokens)
    cards = [e for events, _snap in seen for e in events if e.get("documentId")]
    assert cards == []
    assert not any("· Push 프로필에 저장" in t for t in tokens)
    assert "profile document not saved: RuntimeError" in caplog.text
    assert "secret words" not in caplog.text
