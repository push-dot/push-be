"""Deterministic Korean UX-writing checks for the fixed strings users see.

The rules come from the Toss writing and humanize-korean skills. This is not a model eval:
it catches the mechanical tells (관공서체, 번역투, 채우기 말, 이중 피동, 이모지·명사형 종결) and the
card/plan shape rules. Samples live in tests/fixtures/korean_style_samples.json.
"""

from __future__ import annotations

import ast
import io
import json
import re
import tokenize
from pathlib import Path

import pytest

from app import korean_style
from app.domain import a2ui
from app.graphs.resume_prompt import phase_prompt_for_harness
from app.harness import approval, status
from app.harness import graph as chat_graph
from app.harness.evidence_loop import ask as evidence_ask
from app.harness.evidence_loop import final as evidence_final
from app.harness.personal import code_session, interview_prep
from app.harness.personal import tools as personal_tools
from app.harness.personal.resume import graph as resume_graph
from app.harness.personal.resume import posting_input, progress
from app.harness.personal.resume import tools as resume_tools
from app.harness.tools import _description
from app.korean_style import REPLY_STYLE, chat_issues, paragraph_issues, plan_issues
from push_agent.harness import flows as employer_flows
from push_agent.harness import nodes as employer_nodes
from push_agent.harness import tools as employer_tools

REPO = Path(__file__).resolve().parents[3]
FIXTURES = Path(__file__).parent / "fixtures"

FORMAL = re.compile(
    r"할 수 있습니다|하도록 하겠습니다|하시기 바랍니다|해 주시기 바랍니다|하겠습니다|하십시오|"
    r"습니다|습니까|읍니다|입니다|것이 좋습니다|하였으며|하였습니다"
)
TRANSLATIONESE = re.compile(
    r"에 대해|에대해|에 있어(?!요)|를 통해|을 통해|를 통한|을 통한|에 의해|되어지|되어졌|"
    r"와 관련하여|과 관련하여"
)
FILLER = re.compile(r"다양한|효과적|중요한|그리고 또한")
EMOJI = re.compile(r"[\U0001F300-\U0001FAFF☀-➿⬀-⯿️]")
NOUN_END = re.compile(r"(?:됨|함|임)$")
REGEXY = re.compile(r"[|\\]|\(\?|\[|\^|\$|\.\*")
MAX_UI_SENTENCE = 80
MAX_BUTTON_LABEL = 16
MAX_CARD_TITLE = 24


def _sentences(text: str):
    for line in text.splitlines():
        line = line.strip().strip("-•· ")
        if not line:
            continue
        for part in re.split(r"(?<=[.!?])\s+", line):
            if part:
                yield part


def violations(text: str, *, length: bool = True) -> list[str]:
    """The mechanical AI tells and Toss violations one string can show."""
    if not re.search(r"[가-힣]", text):
        return []
    found = []
    for label, pattern in (("관공서체", FORMAL), ("번역투", TRANSLATIONESE), ("채우기 말", FILLER)):
        match = pattern.search(text)
        if match:
            found.append(f"{label}: {match.group()}")
    if len(EMOJI.findall(text)) > 1:
        found.append("이모지 과다")
    stripped = text.strip()
    if len(stripped) > 5 and NOUN_END.search(stripped):
        found.append("명사형 종결")
    if length:
        for sentence in _sentences(text):
            if len(sentence) > MAX_UI_SENTENCE:
                found.append(f"긴 문장({len(sentence)}자)")
                break
    return found


def _walk(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for key, item in value.items():
            yield from _walk(key)
            yield from _walk(item)
    elif isinstance(value, (list, tuple, set, frozenset)):
        for item in value:
            yield from _walk(item)


def _add(bag: dict[str, str], name: str, value) -> None:
    for index, text in enumerate(_walk(value)):
        if re.search(r"[가-힣]", text):
            bag[f"{name}[{index}]"] = text


def fixed_strings() -> dict[str, str]:
    """Every fixed Korean string the app can show, keyed by where it came from."""
    bag: dict[str, str] = {}
    _add(
        bag,
        "status",
        [status.THINKING, status.WORKING, status.WAITING, status.STEPS, status.TOOL_STATUS],
    )
    _add(bag, "approval", [approval.DEFAULT_CARD, approval.CARDS, approval._ASKS])
    _add(
        bag,
        "code_session",
        [
            code_session.OPEN_CODE_TITLE,
            code_session.OPEN_CODE_OPTIONS,
            code_session._TAP_FAILED,
        ],
    )
    _add(
        bag,
        "a2ui",
        [
            a2ui.CHOICE_QUESTION,
            a2ui.MULTI_PICK_SUBMIT,
            a2ui.UNDO_LABEL,
            a2ui.APPLY_LABEL,
            a2ui.SAVE_FAIL_TEXT,
            a2ui.SAVE_RETRY,
            a2ui._FIT_PARTS,
            a2ui._TAG_TONES,
            a2ui._CLOSERS,
        ],
    )
    _add(bag, "personal_tools", [personal_tools.CARD_LABEL, personal_tools._PROFILE_FIELDS])
    _add(
        bag,
        "resume_progress",
        [
            progress._RESUME,
            progress._GITHUB,
            progress._COMPANY,
            progress._POSTING,
            progress._FIT,
            progress._FIT_TARGET,
            progress._TONE_OPTIONS,
            progress._ACTION_TAG,
            progress._PAPER_KIND,
            progress._BOOST_CHANGED,
        ],
    )
    _add(
        bag,
        "resume_graph",
        [
            resume_graph._GATES,
            resume_graph._PHASE_DONE,
            resume_graph._TEMPLATE_MAKE,
            resume_graph._READ_FAILED_ASK,
            posting_input._PASTED_POSTING,
            resume_graph._SAVED_LINE,
            resume_graph._FILE_GATE,
            resume_graph._FILE_TASK,
            resume_graph._PROFILE_TASK,
            resume_graph._PROFILE_SUB,
            resume_graph._TARGET_LABELS,
            resume_graph._LATE_LABELS,
            resume_graph._feedback_text({}),
        ],
    )
    _add(bag, "chat_graph", [chat_graph._CAP_NOTE, chat_graph._FLOW_DONE])
    _add(
        bag,
        "evidence_loop",
        [
            evidence_ask._HEAD,
            evidence_ask.ask_options(),
            evidence_final._MADE,
            evidence_final._DECIDED,
            evidence_final._LEFT,
            evidence_final._NEXT,
        ],
    )
    _add(bag, "employer", [employer_flows._LABELS])
    for spec in [
        *personal_tools.PERSONAL_TOOLS,
        *resume_tools.RESUME_TOOLS,
        *employer_tools.EMPLOYER_TOOLS,
    ]:
        summary = _description(spec)
        if re.search(r"[가-힣]", summary):
            bag[f"tool.{spec.name}"] = summary
    for phase in resume_graph._PHASE_DONE:
        bag[f"reply.{phase}"] = resume_graph._reply(phase, {})
    state = {"conversation_id": "c", "job_id": "j", "inputs": {}, "analysis": {}}
    for phase in resume_graph._GATES:
        try:
            _add(bag, f"choice.{phase}", resume_graph._choice(state, phase, auto=False))
        except Exception:
            continue
    bag["code_session.tap_summary"] = code_session.tap_summary(
        "포트폴리오",
        "# 포트폴리오\n## 기술 스택\n- Next.js\n## 확인이 필요한 점\n- 공개할 프로젝트",
    )
    for score in (8.4, 6.9, 4.0):
        bag[f"fit_band.{score}"] = progress.fit_band(score)
    bag["fit_summary"] = progress.fit_summary(
        {"techStack": 8, "experienceLink": 7, "careerLevel": 8, "keyword": 4, "domain": 5}
    )
    bag["done_summary.fit"] = progress.done_summary("external", 6.9, 8.1, ["Kafka"])["summary"]
    bag["done_summary.resume"] = progress.done_summary("external", None, None, [])["summary"]
    bag["done_summary.profile"] = progress.done_summary("profile", None, None, [])["summary"]
    bag["quality_text"] = progress.quality_text(["오타"])
    bag["craft_text.first"] = progress.craft_text(1, ["Kafka"])
    bag["craft_text.next"] = progress.craft_text(2, ["Kafka"], "d1")
    bag["verify_text"] = progress.verify_text([{"rule": "unsupported_number", "detail": "40%"}])
    bag["boost_line"] = progress.boost_line(
        1, 6.9, 7.5, {"keyword": 5}, {"keyword": 7}, added=["정산 배치"]
    )["resultLine"]
    bag["strategy_line"] = progress.strategy_line({"rows": [{}], "keywords": ["Kafka"]})[
        "resultLine"
    ]
    bag["quality_line.both"] = progress.quality_line([{}], [{}])["resultLine"]
    bag["quality_line.empty"] = progress.quality_line([], [])["resultLine"]
    bag["feedback_line"] = progress.feedback_line(3)["resultLine"]
    bag["read_failed_text"] = progress.read_failed_text("로그인이 필요한 영역")
    bag["company_line.empty"] = progress.company_line([])["resultLine"]
    bag["company_line.found"] = progress.company_line(["https://example.com"])["resultLine"]
    bag["resume_line"] = progress.resume_line(
        {"fileName": "이력서.pdf"}, {"experience": [1], "projects": [1, 2], "links": [1]}
    )["resultLine"]
    bag["github_line"] = progress.github_line(
        {"github": {"repos_scanned": 12, "repos_matched": 3}}
    )["resultLine"]
    bag["posting_line"] = progress.posting_line(
        {"jobs": {"company": "모아페이", "title": "백엔드", "required": [1, 2], "preferred": [1]}}
    )["resultLine"]
    _add(
        bag,
        "feedback_plan",
        progress.feedback_plan(
            {"feedback": [{"problem": "키워드가 없어요", "fix": "넣어요", "tag": "키워드"}]}
        ),
    )
    _add(
        bag,
        "strategy_plan",
        progress.strategy_plan(
            {"sections": [{"section": "경력", "action": "expand", "reason": "성과"}]}
        ),
    )
    _add(
        bag,
        "blueprints_plan",
        progress.blueprints_plan(
            [{"id": "p1", "title": "결제", "category": "안정성", "stack": ["Kafka"]}],
            {"projects": [{"id": "p1", "verdict": "pass"}]},
        ),
    )
    _add(bag, "intake_panel", progress.intake_panel({"fileName": "이력서.pdf"}))
    _add(
        bag,
        "document_event",
        personal_tools._document_event("j", "c", "d", [{"sign": "+", "text": "a"}]),
    )
    bag["interview_question"] = interview_prep._question("SQL")
    bag["resume_workflow.error"] = "이력서나 근거를 먼저 등록해 주세요."
    bag["posting_match.empty"] = "조건에 맞는 공고가 없어요."
    bag["employer.report.empty"] = employer_nodes.report_summary([])
    return bag


def _source_strings():
    """Short Korean literals outside resources, skipping docstrings and regexes."""
    roots = [REPO / "services/ai/src/app", REPO / "services/ai/src/push_agent"]
    for root in roots:
        for path in root.rglob("*.py"):
            if "resources" in path.parts or path.name == "korean_style.py":
                continue
            text = path.read_text()
            try:
                tree = ast.parse(text)
            except SyntaxError:
                continue
            docstrings = set()
            for node in ast.walk(tree):
                if isinstance(
                    node, (ast.Module, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)
                ):
                    doc = ast.get_docstring(node, clean=False)
                    if doc:
                        docstrings.add(doc)
            for token in tokenize.generate_tokens(io.StringIO(text).readline):
                if token.type != tokenize.STRING:
                    continue
                try:
                    value = ast.literal_eval(token.string)
                except (SyntaxError, ValueError):
                    continue
                if not isinstance(value, str) or value in docstrings:
                    continue
                if "\n" in value or not re.search(r"[가-힣]", value):
                    continue
                if value == "입니다" or REGEXY.search(value):
                    continue
                yield path, token.start[0], value


def test_fixed_strings_follow_the_korean_style():
    bad = {name: violations(text) for name, text in fixed_strings().items()}
    bad = {name: found for name, found in bad.items() if found}
    assert not bad, "\n".join(f"{name}: {found}" for name, found in bad.items())


def test_no_source_string_has_an_ai_tell():
    bad = []
    for path, line, text in _source_strings():
        found = violations(text, length=False)
        if found:
            bad.append(f"{path.relative_to(REPO)}:{line}: {text[:60]} -> {found}")
    assert not bad, "\n".join(bad)


def test_code_api_strings_have_no_ai_tell():
    bad = []
    for path in (REPO / "services/code-api/src").rglob("*.ts"):
        for line_no, line in enumerate(path.read_text().splitlines(), 1):
            if re.search(r"[가-힣]", line) and violations(line, length=False):
                bad.append(f"{path.name}:{line_no}: {line.strip()}")
    assert not bad, "\n".join(bad)


def test_prompt_sections_carry_the_style_rules():
    personal = (REPO / "services/ai/src/app/harness/personal/prompt.md").read_text()
    employer = (REPO / "services/ai/src/push_agent/harness/prompt.md").read_text()
    for prompt in (personal, employer):
        assert "~할 수 있습니다" in prompt
        assert "~에 대해" in prompt
        assert "다양한" in prompt
        assert "버튼" in prompt
        assert "~죠" in prompt
        assert "~네요" in prompt
        assert "명사형" in prompt
        assert "습니다/합니다" in prompt
        assert "이력서·자기소개서 본문" in prompt
    assert "사용자에게 보이는 한국어는 해요체로 짧게" in phase_prompt_for_harness("craft")
    assert "습니다/합니다" in phase_prompt_for_harness("craft")
    assert "한 줄에 하나만" in code_session.PLAN_NOTE
    assert "명사형 조각" in code_session.PLAN_NOTE
    assert "한 섹션 4개" in code_session.PLAN_NOTE
    assert "전체 15개" in code_session.PLAN_NOTE
    assert "60자" in code_session.PLAN_NOTE


def test_button_labels_are_short_actions():
    labels = []
    for gate in resume_graph._GATES.values():
        labels.extend(option["label"] for option in gate.get("options", []))
    for card in [approval.DEFAULT_CARD, *approval.CARDS.values()]:
        labels.extend(option["label"] for option in card.options)
    labels.extend(option["label"] for option in code_session.OPEN_CODE_OPTIONS)
    labels.extend(option["label"] for option in evidence_ask.ask_options())
    labels.extend(
        [a2ui.MULTI_PICK_SUBMIT, a2ui.UNDO_LABEL, a2ui.APPLY_LABEL, a2ui.SAVE_RETRY["label"]]
    )
    too_long = [label for label in labels if len(label) > MAX_BUTTON_LABEL]
    assert not too_long, too_long
    assert all(not label.endswith(".") for label in labels)


def test_card_titles_are_questions_or_short_phrases():
    titles = [gate["title"] for gate in resume_graph._GATES.values()]
    titles += [title for title, _summary in approval._ASKS.values()]
    titles += [code_session.OPEN_CODE_TITLE, resume_graph._FILE_GATE]
    bad = [title for title in titles if not title.endswith("?") and len(title) > MAX_CARD_TITLE]
    assert not bad, bad
    assert all(not title.endswith(".") for title in titles)


def test_plan_template_has_five_flat_sections():
    assert code_session.PLAN_NOTE.count("## ") == 5
    assert "###" not in code_session.PLAN_NOTE
    sample = next(item for item in _samples() if item["id"] == "plan_card")["after"]
    assert not plan_issues(sample)


def test_plan_bullets_are_noun_fragments_within_the_caps():
    sample = next(item for item in _samples() if item["id"] == "plan_staging")
    before = plan_issues(sample["before"])
    assert "문장형 불릿" in before
    assert any("긴 불릿" in issue for issue in before)
    assert any("섹션 불릿 4개 초과" in issue for issue in before)
    assert any("전체 불릿 15개 초과" in issue for issue in before)
    assert not plan_issues(sample["after"])


@pytest.mark.parametrize("word", ["필요", "중요", "개요", "수요", "가요", "바다"])
def test_plan_nouns_ending_in_yo_are_not_sentences(word):
    assert not plan_issues(f"- {word}")


def test_plan_bullets_with_필요_endings_pass():
    text = "## 확인이 필요한 점\n- 노출 범위 결정 필요\n- 실제 주소 교체 필요"
    assert not plan_issues(text)


@pytest.mark.parametrize(
    "ending",
    [
        "예요",
        "이에요",
        "어요",
        "아요",
        "해요",
        "필요해요",
        "돼요",
        "네요",
        "죠",
        "까요",
        "습니다",
        "ㅂ니다",
        "합니다",
        "입니다",
        "됩니다",
        "습니까",
        "합니까",
        "하십시오",
    ],
)
def test_plan_sentence_endings_are_still_flagged(ending):
    assert "문장형 불릿" in plan_issues(f"- 확인 {ending}")


def test_staging_live_plan_fixture_passes():
    sample = next(item for item in _samples() if item["id"] == "plan_staging_live")
    assert not plan_issues(sample["after"])


def test_plan_bullet_caps_allow_the_boundary():
    four = "\n".join("- 첫 화면: 실험" for _ in range(4))
    assert not plan_issues("## 페이지 구성\n" + four)
    assert [
        issue
        for issue in plan_issues("## 페이지 구성\n" + four + "\n- 프로젝트: 결제")
        if "섹션 불릿" in issue
    ]

    fifteen = "\n\n".join(
        f"## 섹션 {number}\n" + "\n".join("- 첫 화면: 실험" for _ in range(count))
        for number, count in enumerate((4, 4, 4, 3), 1)
    )
    assert not [issue for issue in plan_issues(fifteen) if "전체 불릿" in issue]
    sixteen = "\n\n".join(
        f"## 섹션 {number}\n" + "\n".join("- 첫 화면: 실험" for _ in range(4))
        for number in range(1, 5)
    )
    assert [issue for issue in plan_issues(sixteen) if "전체 불릿" in issue]

    assert not [issue for issue in plan_issues("- " + "가" * 60) if "긴 불릿" in issue]
    assert [issue for issue in plan_issues("- " + "가" * 61) if "긴 불릿" in issue]


def test_chat_ending_variety_flags_only_repeated_haeyo():
    sample = next(item for item in _samples() if item["id"] == "chat_ending")
    assert chat_issues(sample["before"])
    assert not chat_issues(sample["after"])
    assert chat_issues("공고 요건을 정리했어요. 경력도 정리했어요. 다음도 정리했어요.")
    assert chat_issues(
        "공고 요건을 정리했어요. 경력도 정리했어요. 이력서도 봤어요. 다음: 포트폴리오"
    )
    mixed = "공고 요건을 정리했어요. 경력은 React죠. 결제 경험은 없네요. 다음: 포트폴리오"
    assert not chat_issues(mixed)


def test_chat_ending_repetition_compares_full_endings_in_a_row():
    assert chat_issues("정리했어요. 확인했어요. 보냈어요.")
    assert chat_issues("정리해요. 확인해요. 마무리해요.")
    assert not chat_issues("정리해요. 확인했어요. 보냈어요.")
    assert not chat_issues("정리했어요. 확인했어요. 경력은 React죠.")
    assert not chat_issues("정리했어요. 확인했어요.")


def test_staging_live_reply_has_no_repeated_full_endings():
    reply = (FIXTURES / "staging_chat_reply.txt").read_text()
    assert not chat_issues(reply)


def test_chat_formal_endings_are_flagged_in_haeyo_replies():
    assert chat_issues("일정 확인도 못 했습니다.")
    assert chat_issues("확인했습니다. 보내드립니다.")
    assert chat_issues("파일을 수정했습니다.", surface="code")
    assert not chat_issues("일정 확인도 못 했어요.")
    assert not chat_issues("확인했어요. 보내드려요.")


def test_formal_ending_rule_matches_sentence_final_only():
    assert not chat_issues("상대가 습니다만이라는 말을 했어요.")
    assert not chat_issues("상대가 '습니다'라는 말을 했어요.")


def test_formal_endings_in_quotes_and_code_blocks_are_not_flagged():
    assert not chat_issues('상대가 "일정 확인도 못 했습니다"라고 했어요.')
    assert not chat_issues("상대가 '일정 확인도 못 했습니다'라고 했어요.")
    assert not chat_issues("```\n일정 확인도 못 했습니다\n```")
    assert not chat_issues("> 일정 확인도 못 했습니다")


def test_formal_endings_in_corner_bracket_quotes_are_not_flagged():
    assert not chat_issues("『일정 확인도 못 했습니다』")


def test_paragraph_issues_allows_two_sentences_per_paragraph_and_lists():
    text = (
        "초안을 고쳤어요. 경력 순서를 바꿨죠.\n\n"
        "- 첫 줄: 결제 퍼널\n- 둘째 줄: 정산 배치\n\n"
        "이대로 저장할까요?"
    )
    assert paragraph_issues(text) == []


def test_paragraph_issues_flags_a_paragraph_over_two_sentences():
    issues = paragraph_issues(
        "초안을 고쳤어요. 경력 순서를 바꿨죠. 말투도 다듬었어요. 이대로 저장할까요?"
    )
    assert len(issues) == 1
    assert "4문장" in issues[0]


def test_reply_style_has_the_paragraph_rule():
    assert "빈 줄을 하나 둬요" in REPLY_STYLE


def test_bot_prompt_has_the_paragraph_rule():
    prompt = (Path(korean_style.__file__).parent / "harness" / "personal" / "prompt.md").read_text()
    assert "빈 줄을 하나 둬요" in prompt


def test_questions_are_plain_text_in_reply_style_and_bot_prompt():
    prompt = (Path(korean_style.__file__).parent / "harness" / "personal" / "prompt.md").read_text()
    assert "굵은 글씨(**)는 쓰지 않아요" in REPLY_STYLE
    assert "굵은 글씨(**)는 쓰지 않아요" in prompt


def test_resume_and_cover_letter_bodies_keep_formal_endings():
    body = "주문 API를 만들어 결제 실패율을 낮췄습니다. 팀과 함께 문제를 해결했습니다."
    assert chat_issues(body)
    assert not chat_issues(body, surface="document")
    assert not chat_issues(body, surface="resume")
    assert not chat_issues(body, surface="cover_letter")
    assert not chat_issues(body, surface="cover-letter")


def _samples() -> list[dict]:
    return json.loads((FIXTURES / "korean_style_samples.json").read_text())


def _sample_issues(sample: dict, side: str) -> list[str]:
    found = violations(sample[side])
    if sample["id"].startswith("plan"):
        found += plan_issues(sample[side])
    if sample["id"].startswith("chat"):
        found += chat_issues(sample[side])
    return found


@pytest.mark.parametrize("sample", _samples(), ids=lambda item: item["id"])
def test_before_samples_show_the_tells_and_after_samples_do_not(sample):
    assert _sample_issues(sample, "before"), sample["id"]
    assert not _sample_issues(sample, "after"), (sample["id"], _sample_issues(sample, "after"))
