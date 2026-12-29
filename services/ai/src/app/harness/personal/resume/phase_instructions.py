"""What the model is told for a phase."""
from __future__ import annotations

from typing import Any

from app.harness.evidence_loop.review import (
    Reviewer,
)
from app.harness.personal.resume.file_names import (
    resume_source,
)
from app.harness.personal.resume.gates import (
    _targets,
)
from app.harness.personal.resume.posting_input import (
    _readable_posting_page,
)
from app.harness.personal.resume.progress import (
    analyze_steps,
)
from app.harness.personal.resume.prompts import (
    phase_prompt_for_harness,
)

_EXTERNAL_NOTE = (
    "올린 파일을 고친 결과다. PDF를 만들어 내 서류에 저장한다. PDF로 만들지 묻지 않는다."
)
_IMPROVEMENTS_NOTE = (
    "공고 분석은 jobs 객체 하나에 {company, title, required: [필수 요건], preferred: [우대 사항], "
    "keywords: [핵심어]}로 넣는다. 공고가 없으면 jobs는 빈 객체로 두고, 이력서 내용으로 채우지 않는다. "
    "GitHub 분석은 github 객체에 넣는다. "
    "inputs.pages에 공고 본문이 있으면 그 본문으로 jobs를 채우고 read_error를 넣지 않는다. "
    "inputs.pages는 공고 요건일 뿐 이력서·경력 근거가 아니다. 이력서 근거는 resume_text에서만 가져온다. "
    "공고에만 있는 숫자·성과를 이력서에 쓰지 않는다. "
    "공고에 맞추려면 고칠 점을 짧은 문장 3개로 improvements 배열에 넣는다. "
    "같은 내용을 feedback 배열({tag: 키워드|도메인|성과|기술|경력, problem, fix})로도 넣는다. "
    "페이지를 읽지 못하면 jobs.read_error에 이유를 '로그인이 필요한 영역'처럼 짧은 명사구로 넣는다. "
    "회사 정보는 company 객체 {name, services, stack, news, culture, sources: [출처 URL]}에 넣는다. "
    "출처 없는 회사 정보는 넣지 않는다. "
    "회사 사이트나 기술 블로그 주소가 공고 본문, inputs.links, 회사 조사 결과에 있으면 "
    "open_page로 한두 개 열어 확인한다. "
    "GitHub은 explore_github로 공고와 맞는 저장소만 예산 안에서 고른 뒤, 저장소마다 read_github를 path 없이 "
    "불러 파일 목록을 보고 package.json 같은 설정 파일과 핵심 소스 파일 2~3개를 읽는다. "
    "읽은 파일에서 확인한 기술과 구현만 github.evidence 배열({repo, path, finding})에 넣고 근거로 쓴다. "
    "E1 같은 근거 id는 정해진 id 칸에만 넣고, 사람이 읽는 문장에는 근거 id도 jobs, company, ledger 같은 내부 이름도 쓰지 않고, 사용자를 'the user'나 '사용자'라고 부르지 않는다. "
)
_STRATEGY_NOTE = (
    "섹션별 전략을 sections 배열에 넣는다. 각 항목은 "
    "{section, action(keep|modify|expand|add|condense|remove), reason, suggested_keywords}다. "
    "E1 같은 근거 id는 정해진 id 칸에만 넣고, 사람이 읽는 문장에는 근거 id도 jobs, company, ledger 같은 내부 이름도 쓰지 않고, 사용자를 'the user'나 '사용자'라고 부르지 않는다. "
    "section에는 사람이 읽는 이름을 답하는 언어로 쓴다. 한국어 답이면 요약, 경력, 기술처럼, 영어 답이면 Summary, Experience, Skills처럼 쓰고 summary나 experience_acme 같은 칸 이름은 쓰지 않는다. "
)
# Three generic stances; a plan runs the first `budget.reviewers` of them. They object, the main model decides.
_REVIEWERS = (
    Reviewer(
        "review_reader", "서류를 거르는 사람 눈으로 봐요",
        "너는 이 공고로 지원 서류를 거르는 사람이다. 시간이 없어 서류 하나를 몇 초만 본다.\n"
        "이 전략대로 쓴 서류에서 읽기를 멈추게 만들 항목을 찾는다: 공고와 이어지지 않는 강조, "
        "앞에 와야 할 내용이 뒤에 묻힌 배치, 흐릿한 표현.\n"
        "brief.subject.steer는 사용자가 직접 한 말이다. 사용자가 강조해 달라고 한 것에는 반대하지 않는다.",
    ),
    Reviewer(
        "review_interviewer", "면접관 눈으로 봐요",
        "너는 서류의 주장을 하나하나 파고들 면접관이다.\n"
        "이 전략이 강조하려는 내용 가운데 brief.subject.ledger의 확인된 근거(E1 같은 id)가 받쳐 주지 않는 "
        "항목을 찾는다.\n"
        "brief.subject.steer는 사용자가 직접 한 말이다. 사용자가 강조해 달라고 한 것에는 반대하지 않는다.",
    ),
    Reviewer(
        "review_editor", "편집자 눈으로 봐요",
        "너는 이 서류를 3분의 1 줄여야 하는 편집자다.\n"
        "자리 값을 가장 못 하는 섹션과 다른 섹션과 겹치는 내용을 찾는다.\n"
        "brief.subject.steer는 사용자가 직접 한 말이다. 사용자가 강조해 달라고 한 것에는 반대하지 않는다.",
    ),
)
_FIT_NOTE = (
    "적합도 점수는 fit_from 값을 소수 첫째 자리까지 그대로 쓰고 새로 추정하지 않는다. "
    "fit_from이 없으면 점수를 말하지 않는다."
)
_BODY_NOTE = (
    "evidence_ledger의 근거를 쓴 문장은 그 id(E3 같은)를 used_evidence 배열에 모두 넣는다. "
    "근거 없는 수치는 쓰지 않는다. "
    "verify_feedback이 있으면 그 문제를 모두 고친다. "
    "서류 본문 전체를 마크다운으로 markdown 키에 넣는다. message에는 본문을 넣지 않고 한두 문장만 쓴다. "
    "바꾼 점은 changes 배열에 짧은 문장으로 넣는다. "
    "E1 같은 근거 id는 정해진 id 칸에만 넣고, 사람이 읽는 문장에는 근거 id도 jobs, company, ledger 같은 내부 이름도 쓰지 않고, 사용자를 'the user'나 '사용자'라고 부르지 않는다. "
    "기술 섹션에는 확인된 기술 이름만 쉼표로 적고 안내 문장을 넣지 않는다. "
    "사용자가 채울 자리는 [Project name]처럼 짧은 대괄호로 쓰고 그 안에 쉼표와 줄표를 넣지 않는다. "
)
_REVIEW_NOTE = (
    "바로 고친 것을 auto_fixes 배열({line, before, after})에, 추천 수정을 "
    "recommendations 배열({label, desc, priority: P1|P2}, 최대 6개)에 넣는다. "
    "추천 수정은 묻지 않고 모두 반영한다. "
    "디자인을 추천할 때는 화면에 있는 클래식, 모던, 컴팩트, ATS 중에서만 고른다."
)
_BLUEPRINTS_NOTE = (
    "기획서 요약을 projects 배열에 넣는다. 각 항목은 {id, title, category, stack}이다. "
    "id는 p1, p2처럼 짧게, category는 안정성처럼 한 단어, stack은 기술 이름 배열이다. "
    "기획서 본문은 message에 쓰지 않는다."
)
_VALIDATE_BP_NOTE = (
    "projects 배열에 기획서마다 {id, verdict}를 넣는다. verdict는 pass, conditional, fail 중 하나다. "
    "다른 기준은 통과하지만 한 가지가 약하면 conditional로 둔다."
)
_BOTTLENECK_STEPS = (
    "이번에는 content-strategy Step 1–3만 수행한다"
    "(기술 스택 매칭, 적합도 산정, 프로젝트 경험 재평가). "
    "Step 4 이후 섹션 수정 전략과 자기소개서 전략은 쓰지 않는다."
)
_POSTING_PROVIDED_NOTE = "공고는 이미 제공됐다. 공고 자료나 공고 URL을 다시 묻지 않는다."


def phase_instructions(phase: str, state: dict[str, Any]) -> str:
    text = phase_prompt_for_harness(phase)
    inputs: Any = state.get("inputs") if isinstance(state.get("inputs"), dict) else {}
    steps, _added = analyze_steps(inputs)
    if any(key == "posting" for key, _label in steps) and _readable_posting_page(inputs):
        text = f"{text}\n{_POSTING_PROVIDED_NOTE}"
    if phase == "strategy":
        if (state.get("strategy") or {}).get("focus") == "bottleneck":
            text = f"{text}\n{_BOTTLENECK_STEPS}"
        text = f"{text}\n{_STRATEGY_NOTE}"
    if phase in {"publish", "present"} and resume_source(state) == "external":
        text = f"{text}\n{_EXTERNAL_NOTE}"
    if phase == "publish":
        review: Any = state.get("review") if isinstance(state.get("review"), dict) else {}
        apply = review.get("apply")
        if isinstance(apply, list) and apply:
            names = ", ".join(str(item) for item in apply if str(item).strip())
            extra = "review.apply의 수정만 반영한다."
            if names:
                extra = f"{extra} {names}"
            text = f"{text}\n{extra}"
    if phase == "analyze":
        text = f"{text}\n{_IMPROVEMENTS_NOTE}"
    if phase == "blueprints":
        text = f"{text}\n{_BLUEPRINTS_NOTE}"
    if phase == "review":
        text = f"{text}\n{_REVIEW_NOTE}"
    if phase in {"strategy", "craft", "review", "publish", "present"}:
        text = f"{text}\n{_FIT_NOTE}"
    if phase in {"craft", "publish"}:
        text = f"{text}\n{_BODY_NOTE}"
        targets = _targets(state)
        if targets != ["resume"]:
            text = f"{text}\n{_targets_note(targets)}"
    if phase in {"mode_select", "intake"}:
        text = f"{text}\n{_ONE_QUESTION_NOTE}"
    return text


_TARGET_FORMS = {
    "resume": "이력서",
    "portfolio": "포트폴리오. 프로젝트마다 문제, 접근, 결과, 기술 선택 이유를 풀어 쓴다",
    "cover_letter": "자기소개서. 지원 동기와 경험을 문단 글로 쓰고 이력서 항목을 나열하지 않는다",
}
_ONE_QUESTION_NOTE = (
    "선택지는 카드가 보여 준다. 말풍선에는 지금 카드의 질문으로 이어지는 짧은 문장 하나만 쓴다. "
    "산출물, 말투, 자료 같은 다른 질문이나 선택지를 말풍선에 늘어놓지 않는다. "
    "빠진 자료가 있으면 카드에 답한 뒤 따로 묻는다. "
    "카드가 말풍선의 위인지 아래인지 말하지 않는다. "
    "작업 방식, 모드, 단계, 수집 같은 내부 말과 아직 못 한다는 말을 쓰지 않는다. "
)


def _targets_note(targets: list[str]) -> str:
    rest = targets[1:]
    note = f"markdown에는 {_TARGET_FORMS[targets[0]]} 본문만 넣는다."
    if rest:
        forms = ", ".join(f"{target}: {_TARGET_FORMS[target]}" for target in rest)
        note += (
            f" 나머지 산출물은 documents 객체에 키마다 마크다운 본문 전체를 따로 넣는다({forms})."
            " 산출물마다 형식과 문장이 달라야 하고, 같은 본문을 복사하지 않는다."
            " drafts.documents가 있으면 그것을 고친다."
        )
    return note
