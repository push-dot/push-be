"""What the person is told at the end."""
from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from app.harness.evidence_loop.final import (
    Final,
    late_lines,
    render,
)
from app.harness.personal.prompt import (
    apply_on_web_only,
)
from app.harness.personal.resume.drafts import (
    draft_text,
)
from app.harness.personal.resume.file_names import (
    _target_company,
    _target_posting,
)
from app.harness.personal.resume.gates import (
    _targets,
)
from app.harness.personal.resume.phase_model import (
    _looks_json,
)
from app.harness.personal.resume.progress_closing import (
    done_summary,
    evidence_kinds,
    plain_ids,
    verify_items,
    without_ids,
)

_SAVED_LINE = "내 서류에 저장했어요"
_FILE_TASK = "이력서 수정 · 올린 파일 · 경력"
_PROFILE_TASK = "프로필 수정 · Push 프로필 · 경력"
_PROFILE_SUB = "Push 프로필 · 방금 수정"
_FILE_STEPS = (
    "이력서 읽기",
    "공고 요건 정리",
    "적합도 계산",
    "경력 섹션 고치기",
    "PDF로 만들기",
)
_FILE_STEPS_OPEN = (
    "이력서 읽기",
    "고칠 점 찾기",
    "경력 섹션 고치기",
    "PDF로 만들기",
)
_PROFILE_STEPS = (
    "프로필 읽기",
    "공고 요건 정리",
    "적합도 계산",
    "경력 섹션 고치기",
    "프로필에 저장",
)


def _apply_fields(state: dict[str, Any], follow: dict[str, Any] | None) -> dict[str, Any]:
    actions = []
    company = _target_company(state)
    fields: dict[str, Any] = {}
    if company:
        fields["company"] = company
        label = (f"{company} 공고에서 지원하기" if apply_on_web_only()
                 else f"{company}에 바로 지원하기")
        actions.append({"id": "apply", "label": label})
    if follow:
        actions.append(follow)
    fields["actions"] = actions
    return fields


def _file_steps(state: dict[str, Any]) -> tuple[str, ...]:
    return _FILE_STEPS if _target_posting(state) else _FILE_STEPS_OPEN


def _file_result(saved: dict[str, Any], state: dict[str, Any]) -> dict[str, Any]:
    page = saved["pageLine"]
    document_id = saved.get("documentId") or ""
    event = {
        "type": "result",
        "source": "external",
        "taskLine": _FILE_TASK,
        "checklist": list(_file_steps(state)),
        "fileName": saved["fileName"],
        "pageLine": page,
        "cardMeta": page,
        "documentId": document_id,
    }
    follow = None
    if saved.get("stored"):
        event["savedLine"] = _SAVED_LINE
    if saved.get("stored") and document_id:
        follow = {
            "id": "convert",
            "label": "프로필로 전환",
            "method": "POST",
            "path": f"/api/v1/documents/{document_id}/profile",
        }
    return {**event, **_apply_fields(state, follow)}


def _profile_title(name: str, headline: str) -> str:
    parts = [part for part in (name, headline) if part]
    return " · ".join(parts) if parts else "Push 프로필"


def _profile_result(document_id: str, name: str, headline: str, state: dict[str, Any]) -> dict[str, Any]:
    follow = {"id": "view", "label": "프로필 보기"} if document_id else None
    return {
        "type": "result",
        "source": "profile",
        "taskLine": _PROFILE_TASK,
        "checklist": list(_PROFILE_STEPS),
        "name": name,
        "headline": headline,
        "title": _profile_title(name, headline),
        "subtitle": _PROFILE_SUB,
        "documentId": document_id,
        **_apply_fields(state, follow),
    }


def _done(
    state: dict[str, Any], source: str, kinds: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    drafts: Any = state.get("drafts") if isinstance(state.get("drafts"), dict) else {}
    analysis: Any = state.get("analysis") if isinstance(state.get("analysis"), dict) else {}
    changes = drafts.get("changes")
    bullets: Any = changes if isinstance(changes, list) and changes else analysis.get("improvements")
    if not isinstance(bullets, list):
        bullets = []
    return done_summary(source, state.get("fit_from"), state.get("fit_to"), bullets, kinds)


def _reply(
    phase: str, output: dict[str, Any], kinds: Mapping[str, str] | None = None,
) -> str:
    for key in ("message", "summary", "text"):
        value = output.get(key)
        if not isinstance(value, str):
            continue
        text = value.strip()
        if text and text != phase and not _looks_json(text):
            return plain_ids(text, kinds)
    return without_ids(_PHASE_DONE[phase])


_TARGET_LABELS = {"resume": "이력서", "portfolio": "포트폴리오", "cover_letter": "자기소개서"}
_LATE_LABELS = {"posting": "공고 읽기", "resume": "서류 읽기", "company": "회사 조사"}


def _stage_label(name: str) -> str:
    kind, _, what = name.partition(":")
    if kind == "github" and what:
        return f"GitHub 읽기 ({what})"
    if kind == "attachment":
        return "첨부 파일 읽기"
    return _LATE_LABELS.get(name, name)


def _left_out_lines(view: dict[str, object]) -> list[str]:
    """What the résumé was written without, and what helps."""
    lines = []
    if view.get("attachment_left_out"):
        lines.append("첨부 파일을 읽지 못해 빼고 썼는데, 다시 첨부하면 넣을 수 있어요.")
    if view.get("evidence_left_out"):
        lines.append("근거 자료를 불러오지 못해 빼고 썼는데, 자료를 다시 첨부하면 넣을 수 있어요.")
    return lines


def present_message(view: dict[str, Any], notes: Mapping[str, Any], *, extras: bool, saved: str = "") -> str:
    """The fixed closing message: made, decided for the user, left to check, one next step.
    `saved` says where the document was saved (a file name, the Push profile); "" when it failed."""
    made: list[str] = []
    drafted = bool(draft_text(view.get("drafts")))
    if drafted:
        labels = [_TARGET_LABELS[target] for target in _targets(view)]
        made = [f"{labels[0]} · {saved}" if saved else labels[0], *labels[1:]]
    drafts: Any = view.get("drafts") if isinstance(view.get("drafts"), dict) else {}
    analysis: Any = view.get("analysis") if isinstance(view.get("analysis"), dict) else {}
    left = verify_items([item for item in drafts.get("verify_left") or [] if isinstance(item, dict)])
    if drafted and not saved:
        left.append("저장하지 못했어요. 다시 시도해 주세요.")
    left += _left_out_lines(view)
    left += late_lines([_stage_label(str(item)) for item in analysis.get("stage_late") or []], {})
    failed = dict.fromkeys(_stage_label(str(item)) for item in analysis.get("stage_failed") or [])
    left += [f"{label}: 끝내지 못해 빼고 진행했어요" for label in failed]
    nxt = ""
    if extras:
        missing = [label for target, label in _TARGET_LABELS.items() if target not in _targets(view)]
        if made and missing:
            nxt = f"같은 근거로 {', '.join(missing)}도 만들 수 있어요. 원하면 말해 주세요."
    decided = [plain_ids(str(item), evidence_kinds(notes)) for item in (notes.get("assumptions") or [])]
    return render(Final(made=made, decided=decided, left=left, next=nxt))


_PHASE_DONE = {
    "mode_select": "어떻게 서류를 만들지 골라 주세요.",
    "intake": "자료를 받았어요. 이대로 분석할지 골라 주세요.",
    "analyze": "자료 분석을 마쳤어요.",
    "strategy": "작성 전략을 세웠어요.",
    "craft": "초안을 썼어요.",
    "review": "품질 검토를 마쳤어요. 디자인을 골라 주세요.",
    "publish": "최종 서류를 만들었어요.",
    "present": "결과를 정리했어요.",
    "blueprints": "프로젝트 기획서를 만들었어요.",
}
