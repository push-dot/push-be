"""Questions to the person and their answers."""
from __future__ import annotations

from collections.abc import Mapping
from typing import Any
from uuid import (
    NAMESPACE_URL,
    UUID,
    uuid5,
)

from app.domain.a2ui import (
    auto_pick_line,
)
from app.harness.approvals import (
    insert_chat_approval,
)
from app.harness.evidence_loop.ask import (
    ask_options,
    ask_title,
    needs_ask,
)
from app.harness.evidence_loop.ledger import squash
from app.harness.personal.resume.file_names import (
    resume_source,
)
from app.harness.personal.resume.progress_resume import intake_panel
from app.harness.status import (
    waiting,
)
from app.harness.tools import (
    emit,
)

_TARGET_IDS = ("resume", "portfolio", "cover_letter")
_APPROACH_IDS = ("bottleneck", "prevention")
_LEVEL_IDS = ("L1", "L2", "L3")
_PREVENTION_IDS = (
    "performance",
    "security",
    "scalability",
    "reliability",
    "maintainability",
    "data_integrity",
)
_GATES: dict[str, dict[str, Any]] = {
    "mode_select": {
        "title": "어떻게 진행할까요?",
        "recommended": "resume_based",
        "options": [
            {"id": "resume_based", "label": "이력서부터 쓰기"},
            {"id": "experience_blueprint", "label": "경험부터 정리하기"},
        ],
    },
    "output_targets": {
        "title": "무엇을 만들까요?",
        "recommended": "resume",
        "multiple": True,
        "options": [
            {"id": "resume", "label": "이력서"},
            {"id": "portfolio", "label": "포트폴리오"},
            {"id": "cover_letter", "label": "자기소개서"},
        ],
    },
    "tone": {
        "title": "어떤 말투로 쓸까요?",
        "recommended": "preserve",
        "options": [
            {"id": "preserve", "label": "원래 말투로"},
            {"id": "professional", "label": "전문적으로"},
            {"id": "confident", "label": "자신 있게"},
            {"id": "concise", "label": "짧게"},
            {"id": "technical", "label": "기술 중심으로"},
            {"id": "collaborative", "label": "협업 중심으로"},
        ],
    },
    "intake": {
        "title": "이대로 분석을 시작할까요?",
        "recommended": "ready",
        "options": [
            {"id": "ready", "label": "시작하기"},
            {"id": "change", "label": "자료 바꾸기"},
        ],
    },
    "analyze": {
        "title": "이 공고에 맞춰 이력서를 고칠까요?",
        "recommended": "continue",
        "options": [
            {"id": "continue", "label": "고치기"},
            {"id": "feedback", "label": "피드백만 받기"},
            {"id": "score", "label": "점수만 보기"},
        ],
    },
    "feedback": {
        "title": "피드백대로 고칠까요?",
        "recommended": "continue",
        "options": [
            {"id": "continue", "label": "수정하기"},
            {"id": "keep", "label": "그대로 둘게요"},
        ],
    },
    "strategy": {
        "title": "이 전략대로 초안을 쓸까요?",
        "recommended": "continue",
        "options": [
            {"id": "continue", "label": "초안 쓰기"},
            {"id": "2-B", "label": "피드백만 보기"},
        ],
    },
    "craft": {
        "title": "첫 번째 초안(v1)이에요. 이대로 검토할까요?",
        "recommended": "continue",
        "options": [{"id": "continue", "label": "검토할게요"}],
    },
    "review": {
        "title": "어떤 디자인으로 만들까요?",
        "detail": "템플릿을 골라 주세요. 처음이라면 클래식을 추천해요.",
        "recommended": "CLASSIC",
        "options": [
            {"id": "CLASSIC", "label": "클래식", "badge": "추천"},
            {"id": "MODERN", "label": "모던"},
            {"id": "COMPACT", "label": "컴팩트"},
            {"id": "ATS", "label": "ATS"},
        ],
    },
    "present": {
        "title": "결과를 확인할까요?",
        "recommended": "done",
        "options": [{"id": "done", "label": "확인했어요"}],
    },
    "approach": {
        "title": "경험을 어떻게 채울까요?",
        "recommended": "prevention",
        "options": [
            {"id": "bottleneck", "label": "병목 만들기"},
            {"id": "prevention", "label": "문제 예방하기"},
        ],
    },
    "level": {
        "title": "병목 강도를 어느 정도로 할까요?",
        "recommended": "L2",
        "options": [
            {"id": "L1", "label": "가벼운 제약"},
            {"id": "L2", "label": "중간 제약"},
            {"id": "L3", "label": "강한 제약"},
        ],
    },
    "prevention": {
        "title": "어떤 문제를 예방할까요?",
        "recommended": "performance",
        "multiple": True,
        "options": [
            {"id": "performance", "label": "성능"},
            {"id": "security", "label": "보안"},
            {"id": "scalability", "label": "확장성"},
            {"id": "reliability", "label": "안정성"},
            {"id": "maintainability", "label": "유지보수"},
            {"id": "data_integrity", "label": "데이터 무결성"},
        ],
    },
    "projects": {
        "title": "어떤 프로젝트를 만들까요?",
        "recommended": "",
        "options": [],
    },
    "path": {
        "title": "부족한 경험, 프로젝트로 채워 볼까요?",
        "recommended": "credit",
        "options": [
            {
                "id": "credit",
                "label": "Push 크레딧으로 시작하기",
                "desc": "기획부터 개발까지 Push가 맡아요 · 크레딧을 써요",
            },
            {
                "id": "byok",
                "label": "내 API 키로 시작하기",
                "desc": "Anthropic·OpenAI 키를 연결해요 · 키는 이 기기에 저장돼요",
            },
        ],
    },
    "ask": {
        "title": "하나만 확인할게요",
        "recommended": "",
        "options": [],
    },
    "validate_cap": {
        "title": "어떻게 할까요?",
        "recommended": "retry",
        "options": [
            {"id": "retry", "label": "다시 시도"},
            {"id": "change", "label": "방향 바꾸기"},
        ],
    },
    "boost": {
        "title": "점수를 한 번 더 올릴까요?",
        "recommended": "continue",
        "options": [
            {"id": "continue", "label": "한 번 더 올리기"},
            {"id": "stop", "label": "여기서 멈추기"},
        ],
    },
}


def _ask_of(state: Mapping[str, Any]) -> dict[str, Any]:
    analysis: Any = state.get("analysis") if isinstance(state.get("analysis"), dict) else {}
    ask = analysis.get("ask")
    return ask if isinstance(ask, dict) else {}


def _gate_options(state: Mapping[str, Any], phase: str) -> list[dict[str, Any]]:
    if phase == "ask":
        options = [str(item).strip() for item in _ask_of(state).get("options") or [] if str(item).strip()]
        return [{"id": f"o{index}", "label": label} for index, label in enumerate(options[:3], 1)]
    if phase == "strategy" and _strategy_ask(state):
        keep, restore = ask_options()
        return [{"id": "continue", "label": keep["label"]}, {"id": "restore", "label": restore["label"]},
                *[option for option in _GATES[phase]["options"] if option["id"] != "continue"]]
    if phase != "projects":
        return list(_GATES[phase]["options"])
    projects = (state.get("blueprints") or {}).get("projects")
    items = projects if isinstance(projects, list) else []
    return [
        {
            "id": str(item.get("id") or index) if isinstance(item, dict) else str(index),
            "label": str((item.get("title") or item.get("name") or "") if isinstance(item, dict) else "")
            or f"프로젝트 {index}",
        }
        for index, item in enumerate(items, 1)
    ]


_FILE_GATE = "결과를 확인할까요?"
_TEMPLATE_MAKE = {
    "CLASSIC": "클래식으로 만들기",
    "MODERN": "모던으로 만들기",
    "COMPACT": "컴팩트로 만들기",
    "ATS": "ATS로 만들기",
}


def _choice_id(state: Mapping[str, Any], phase: str, *, cycle: int | None = None) -> str:
    seed = f"push:resume-gate:{state.get('conversation_id')}:{state.get('job_id')}:{phase}"
    epoch = int(state.get("gate_epoch") or 0)
    if epoch:
        seed = f"{seed}:e{epoch}"
    if cycle is not None:
        seed = f"{seed}:{cycle}"
    return str(uuid5(NAMESPACE_URL, seed))


def _review_sections() -> list[dict[str, Any]]:
    return [
        {
            "id": "template",
            "kind": "thumbnails",
            "options": [
                {"id": "CLASSIC", "label": "클래식", "badge": "추천"},
                {"id": "MODERN", "label": "모던"},
                {"id": "COMPACT", "label": "컴팩트"},
                {"id": "ATS", "label": "ATS"},
            ],
            "selected": ["CLASSIC"],
        },
    ]


def _answered_ask(current: dict[str, Any], answer: dict[str, Any]) -> dict[str, Any]:
    """The answer goes back to the explore loop as steering, and analyze runs again from its notes."""
    labels = {item["id"]: item["label"] for item in _gate_options(current, "ask")}
    picked = labels.get(str(answer.get("option_id") or "")) or str(answer.get("text") or "").strip()
    inputs = dict(current.get("inputs") or {})
    if picked:
        question = str(_ask_of(current).get("question") or "")
        inputs["steer"] = [*(inputs.get("steer") or []), f"{question} → {picked}" if question else picked]
    analysis = dict(current.get("analysis") or {})
    analysis.pop("ask", None)
    return {"inputs": inputs, "analysis": analysis, "status": "active", "phase": "analyze", "goto": "end"}


def _choice(
    state: Mapping[str, Any],
    phase: str,
    *,
    auto: bool,
    cycle: int | None = None,
    detail: str | None = None,
) -> dict[str, Any]:
    gate = _GATES[phase]
    options = _gate_options(state, phase)
    if phase != "analyze":
        options.append(
            {
                "id": "cancel",
                "label": "나중에 할게요" if phase == "path" else "닫기",
            }
        )
    event = {
        "type": "choice",
        "id": _choice_id(state, phase, cycle=cycle),
        "kind": "RESUME_GATE",
        "title": gate["title"],
        "gate": phase,
        "recommended": gate["recommended"] or (options[0]["id"] if options else ""),
        "options": options,
    }
    if phase == "ask":
        event["title"] = str(_ask_of(state).get("question") or gate["title"])
    if phase == "strategy" and _strategy_ask(state):
        detail = detail or ask_title(_strategy_ask(state))
    if phase == "output_targets":
        # One question per card: tone is the next card (g_tone), materials keep their default.
        if state.get("output_targets"):
            event["selected"] = _targets(state)
            event["recommended"] = event["selected"][0]
        event["multiple"] = True
        event["submit"] = {"label": "다음"}
    elif phase == "projects":
        event["submit"] = {"label": "만들기"}
    elif phase == "review":
        event["sections"] = _review_sections()
        event["submit"] = {"label": "만들기", "optionLabels": dict(_TEMPLATE_MAKE)}
    if phase == "present" and resume_source(state) == "external":
        event["title"] = _FILE_GATE
        if state.get("profile_document_id"):
            event["documentId"] = state["profile_document_id"]
    elif phase == "present":
        if not auto:
            event["note"] = "PDF는 Push 프로필에서 내보낼 수 있어요."
        if state.get("profile_document_id"):
            event["documentId"] = state["profile_document_id"]
    detail = detail or gate.get("detail")
    if detail:
        event["detail"] = detail
    if gate.get("multiple"):
        event["multiple"] = True
    if phase == "path" and state.get("blueprint_id"):
        event["blueprintId"] = str(state["blueprint_id"])
    if auto:
        event["auto"] = True
        event["recommended"] = _AUTO_PICK.get(phase, event["recommended"])
    return event


def _emit_auto(event: dict[str, Any]) -> None:
    """A gate the server answered itself draws no surface: the Bot says what it picked instead."""
    emit(event)
    line = auto_pick_line(event)
    if line:
        emit({"token": f"\n\n{line}\n\n"})


async def _ask(db: Any, state: Mapping[str, Any], event: dict[str, Any]) -> None:
    if await _save_choice(db, state, event):
        waiting(event["id"], "answer")
        emit(event)


async def _save_choice(db: Any, state: Mapping[str, Any], event: dict[str, Any]) -> bool:
    if db is None:
        return True
    approval_id = UUID(str(event["id"]))
    row = await db.q().fetchrow("SELECT id FROM approvals WHERE id = $1", approval_id)
    if row is not None:
        return False
    await insert_chat_approval(db, state.get("user_id"), state.get("conversation_id"), event, None)
    return True


def _targets(state: Mapping[str, Any]) -> list[str]:
    picked = [str(item) for item in (state.get("output_targets") or []) if str(item) in _TARGET_IDS]
    return picked or ["resume"]


_ASK_VERDICT = {"remove": "cut", "condense": "lighten"}


def _strategy_items(output: dict[str, Any]) -> list[dict[str, Any]]:
    """Strategy sections with ids, so a reviewer's objection points at one."""
    sections = output.get("sections") if isinstance(output, dict) else None
    return [{"id": f"s{index}", **item} for index, item in enumerate(sections or [], 1) if isinstance(item, dict)]


def strategy_asks(output: dict[str, Any], said: list[str]) -> list[Any]:
    """Sections the plan removes or condenses that the user named in their own words: the only ask."""
    heard = [squash(text).casefold() for text in said]
    items = []
    for item in _strategy_items(output):
        label = squash(str(item.get("section") or "")).casefold()
        verdict = _ASK_VERDICT.get(str(item.get("action") or "").strip().lower())
        if verdict and label and any(label in text for text in heard):
            items.append({"source": "user", "verdict": verdict, "what": str(item["section"]).strip(),
                          "why": str(item.get("reason") or "").strip()})
    return needs_ask(items)


def _strategy_ask(state: Mapping[str, Any]) -> list[Any]:
    strategy: Any = state.get("strategy") if isinstance(state.get("strategy"), dict) else {}
    items = strategy.get("ask_items")
    return [item for item in items if isinstance(item, dict)] if isinstance(items, list) else []


# A server-answered gate that differs from the recommended pick: a feedback-only request is never
# turned into a rewrite the user did not ask for.
_AUTO_PICK = {"feedback": "keep"}


def _auto_answer(gate_id: str, state: dict[str, Any] | None = None) -> dict[str, Any]:
    state = state or {}
    if gate_id in _AUTO_PICK:
        return {"option_id": _AUTO_PICK[gate_id]}
    if gate_id == "output_targets":
        ids = ["submit"]
        for section in intake_panel(state.get("inputs") or {}, state.get("analysis")):
            if section.get("kind") == "rows":
                continue
            said = state.get("output_targets") if section.get("id") == "targets" else None
            ids.extend(said or section.get("selected") or [])
        return {"option_id": "submit", "option_ids": ids}
    if gate_id == "review":
        return {"option_id": "submit", "option_ids": ["submit", "CLASSIC"]}
    recommended = _GATES[gate_id]["recommended"] or (_gate_options(state, gate_id) or [{"id": ""}])[0]["id"]
    if _GATES[gate_id].get("multiple"):
        return {"option_id": recommended, "option_ids": [recommended]}
    return {"option_id": recommended}
