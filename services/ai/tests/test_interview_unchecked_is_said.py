"""Interview answers the fact check could not compare are not handed to the chat as if checked."""
from types import SimpleNamespace

from app.harness import binding
from app.harness.personal import career_tools, tools
from app.harness.reply_lang import turn_lang
from tests.evidence_loop_fakes import RoleModel
from tests.test_cov_svc_interview import A
from tests.test_interview_prep_evidence_loop import _script, _setup

_KO = "답변을 서류·근거와 대조하지 못했어요. 사용자에게 대조하지 않은 답변이라고 알려 주세요."
_EN = "The answers were not compared with the sources. Tell the user they are unchecked."


def _broken(_messages):
    raise RuntimeError("provider down")


async def _ask(lang: str, check) -> dict:
    s, iv, eid = _setup()
    draft = {"questions": [], "starAnswers": [{
        "evidenceId": eid, "action": {"text": "Go로 서비스를 다시 만들었다.", "evidence": ["E1"]}}]}
    script = _script(eid, [draft, draft])
    if check is not None:
        script["면접 답변을 검사"] = check
    services = binding.bound_services.set(SimpleNamespace(interviews=s))
    model = tools.turn_model.set(RoleModel(script))
    language = turn_lang.set(lang)
    try:
        return await career_tools._prepare_interview(
            SimpleNamespace(user_id=str(A)),
            SimpleNamespace(interview_id=iv.id, expected_revision=2))
    finally:
        turn_lang.reset(language)
        tools.turn_model.reset(model)
        binding.bound_services.reset(services)


async def test_the_model_is_told_that_the_answers_were_not_compared():
    assert (await _ask("ko", _broken))["note"] == _KO
    assert (await _ask("en", _broken))["note"] == _EN


async def test_answers_that_were_compared_carry_no_note():
    assert "note" not in await _ask("ko", None)
