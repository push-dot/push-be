"""What the employer flows share: constants, reply schemas, state helpers, the gate card and texts."""

from __future__ import annotations

import json
import os
import re
from typing import TYPE_CHECKING, Any, cast
from uuid import NAMESPACE_URL, UUID, uuid5

from langgraph.types import interrupt
from pydantic import BaseModel

from app.harness.approvals import insert_chat_approval
from app.harness.evidence_loop.ask import needs_ask
from app.harness.evidence_loop.final import late_lines
from app.harness.evidence_loop.ledger import Notes, empty_notes, squash
from app.harness.evidence_loop.review import Reviewer
from app.harness.evidence_loop.subagent import line, single_call
from app.harness.tools import emit
from push_agent.domain.fair_hiring import DECISION_DISCLAIMER
from push_agent.harness.nodes import DOC_LIMIT
from push_agent.harness.recruit_prompts import CLAIM_READER, POSTING_REVIEWERS
from push_agent.harness.schemas import (
    CompanyProfile,
    InterviewKit,
    Match,
    PostingDraft,
    RoleSpec,
)

if TYPE_CHECKING:
    from app.db import DB

_PLAN_RANK = {"": 0, "BASIC": 1, "PRO": 2, "ULTRA": 3}
_MAX_REWRITES = 3
RESEARCH_SECONDS = 90  # web research is not waited past this; the flow goes on with what it has
_REVIEWERS = tuple(Reviewer(*row) for row in POSTING_REVIEWERS)
_LABELS = {
    "research": "회사 조사",
    "reference": "참고 공고 읽기",
    "match": "요건 매칭",
    "claims": "서류 주장 읽기",
    **{reviewer.name: "초안 검토" for reviewer in _REVIEWERS},
}
_SOURCING_STEPS = {"pick": "sc_pick", "draft_offers": "sc_draft_offers", "send": "sc_send"}
_POSTING_STEPS = {
    "role_options": "pf_role_options",
    "role": "pf_role",
    "role_detail": "pf_role_detail",
    "draft": "pf_draft",
    "review": "pf_review",
    "confirm": "pf_confirm",
    "save": "pf_save",
}


class RoleOption(BaseModel):
    id: str
    label: str
    detail: str = ""


class RoleOptions(BaseModel):
    options: list[RoleOption]


class Matches(BaseModel):
    matches: list[Match]


class Person(BaseModel):
    profile_id: str
    name: str
    reasons: list[str] = []


class Shortlist(BaseModel):
    people: list[Person]


def _profiles(found: Any) -> list[dict[str, Any]]:
    data = found.get("data") if isinstance(found, dict) else found
    items = data.get("items") if isinstance(data, dict) else data
    return [p for p in items or [] if isinstance(p, dict)]


def _notes(flow: dict[str, Any]) -> Any:
    notes = empty_notes()
    notes.update(cast("Notes", {k: v for k, v in (flow.get("notes") or {}).items() if k in notes}))
    return notes


def _values(value: object) -> list[str]:
    if isinstance(value, dict):
        return [text for item in value.values() for text in _values(item)]
    if isinstance(value, list):
        return [text for item in value for text in _values(item)]
    return [] if value is None else [squash(str(value))]


def _grounded(reason: str, profile: dict[str, Any], size: int = 4) -> bool:
    """The reason comes from the profile's values (never its keys): it is in them whole, or
    each of its numbers is and so is one run of ``size`` letters. A shorter reason must be a
    whole value."""
    reason, values = squash(reason), _values(profile)
    if len(reason) < size:
        return bool(reason) and reason in values
    text = " ".join(values)
    if reason in text:
        return True
    if not set(re.findall(r"\d+", reason)) <= set(re.findall(r"\d+", text)):
        return False
    flat, plain = reason.replace(" ", ""), text.replace(" ", "")
    return any(flat[i : i + size] in plain for i in range(len(flat) - size + 1))


def _cut_asks(before: PostingDraft, after: PostingDraft, role: RoleSpec, need: str) -> list[Any]:
    """Skills the 담당자 named in the role answer that review took out of the requirements."""
    was = " ".join(before.requirements).lower()
    kept = " ".join(after.requirements).lower()
    preferred = " ".join(after.preferred).lower()
    items = []
    for skill in role.must_skills:
        key = skill.strip().lower()
        if not key or key not in need.lower() or key not in was or key in kept:
            continue
        moved = key in preferred
        items.append({"source": "user", "verdict": "lighten" if moved else "cut", "what": skill.strip(),
                      "why": "우대 사항으로 내렸어요" if moved else "검수에서 뺐어요"})
    return needs_ask(items)


def _unfinished(flow: dict[str, Any]) -> list[str]:
    """Stages dropped from the flow: a late one ran out of time, a failed one raised."""
    return [*late_lines(flow.get("late") or [], _LABELS),
            *(f"{_LABELS.get(name, name)}: 끝내지 못해 빼고 진행했어요"
              for name in flow.get("failed") or [])]


def _title_key(title: str | None) -> str:
    return squash(title or "").strip("'\"「」 ")


def agent_light_model() -> str:
    """The light model that reads applicant documents (claims, fact checks). Empty: LIGHT_MODEL."""
    return os.environ.get("AGENT_LIGHT_MODEL", "").strip()


def _cut_note(documents: str) -> list[str]:
    if len(documents) <= DOC_LIMIT:
        return []
    return [f"서류가 길어서 앞 {DOC_LIMIT:,}자까지만 읽었어요. 뒷부분은 직접 확인해 주세요"]


def _career_line(draft: PostingDraft) -> str:
    if draft.career_max:
        return f"경력은 {draft.career_min}~{draft.career_max}년으로 잡았어요"
    if draft.career_min:
        return f"경력은 {draft.career_min}년 이상으로 잡았어요"
    return "경력 조건은 두지 않았어요"


def _baseline_line(stats: dict[str, Any]) -> str:
    if stats.get("used"):
        return f"같은 직군·연차 참고 서류 {stats.get('sample_count')}건의 통계와 비교했어요"
    return "비교할 참고 서류가 모자라 다른 서류와 비교하지 않았어요"


async def _read_claims(model: Any, documents: str) -> dict[str, Any]:
    summary = "서류에서 확인할 주장을 골라요"
    emit(line("claim_reader", "run", summary, ""))
    out = await single_call(model, CLAIM_READER, {"documents": documents[:DOC_LIMIT]})
    claims = [{"quote": str(c.get("quote") or ""), "claim": str(c.get("claim") or "")}
              for c in out.get("claims") or [] if isinstance(c, dict)]
    emit(line("claim_reader", "ok", summary, "", f"주장 {len(claims)}개"))
    return {"claims": claims}


def flow_of(state: dict[str, Any]) -> dict[str, Any]:
    raw = state.get("flow") or {}
    return raw if isinstance(raw, dict) else {}


def flow_update(state: dict[str, Any], **changes: Any) -> dict[str, Any]:
    return {"flow": {**flow_of(state), **changes}}


def plan_allows(plan: str | None, need: str) -> bool:
    return _PLAN_RANK.get((plan or "").upper(), 0) >= _PLAN_RANK[need]


def sent_offers(drafts: list[dict[str, Any]]) -> dict[str, Any]:
    """What the send gate shows: each person and the exact message they will get."""
    return {"offers": [{"profile_id": str(d["profile_id"]), "message": d["message"]}
                       for d in drafts]}


def gate_card_id(state: dict[str, Any], gate_id: str) -> str:
    seed = f"push:employer-gate:{state.get('conversation_id')}:{state.get('job_id')}:{gate_id}"
    return str(uuid5(NAMESPACE_URL, seed))


async def gate(
    state: dict[str, Any],
    db: DB,
    gate_id: str,
    title: str,
    options: list[dict[str, Any]],
    *,
    recommended: str | None = None,
    multiple: bool = False,
    shown: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Ask one EMPLOYER_GATE question and wait. Returns {"option_id"} or {"text"}.
    shown: the exact writes this card asks about, stored with it so a write can be checked
    against what the employer saw."""
    event: dict[str, Any] = {
        "type": "choice",
        "id": gate_card_id(state, gate_id),
        "kind": "EMPLOYER_GATE",
        "gate": gate_id,
        "title": title,
        "options": [*options, {"id": "cancel", "label": "그만하기"}],
    }
    if recommended:
        event["recommended"] = recommended
    if multiple:
        event["multiple"] = True
    # A resumed gate node replays from its top: the card goes out only when its row is new.
    new = db is None or await db.q().fetchrow(
        "SELECT id FROM approvals WHERE id = $1", UUID(event["id"])) is None
    if new:
        if db is not None:
            # One statement: the card never exists without what it showed.
            await insert_chat_approval(
                db, state.get("user_id"), state.get("conversation_id"), event, None,
                tool_args=shown,
            )
        emit(event)
    answer = (
        interrupt(
            {
                "approval_id": event["id"],
                "awaiting": "choice",
                "kind": "EMPLOYER_GATE",
                "gate": gate_id,
            }
        )
        or {}
    )
    return answer if isinstance(answer, dict) else {"text": str(answer)}


def cancelled(answer: dict[str, Any]) -> bool:
    text = str(answer.get("text") or "")
    return answer.get("option_id") == "cancel" or text.startswith(("그만", "취소", "중단"))


def _done(state: dict[str, Any], status: str, **data: Any) -> dict[str, Any]:
    return flow_update(state, status=status, **data)


_MATCH_TAGS = {"MET": "통과", "PARTIAL": "조건부", "MISSING": "보완"}
_FLAG_TAGS = {"CHECK": "확인", "SUPPORTED": "근거 있음", "UNKNOWN": "판단 못 해요"}


def review_plan(report: dict[str, Any], attachment_name: str | None) -> dict[str, Any]:
    """The review as a plan card: what to check in the interview first, then each requirement."""
    rows = []
    for flag in report.get("flags") or []:
        quote = flag.get("quote")
        note = flag.get("reason") or ""
        rows.append({
            "tag": _FLAG_TAGS.get(flag.get("level"), "확인"),
            "label": flag.get("title") or "",
            "note": f"{note}\n“{quote}”" if quote else note,
        })
    for match in report.get("matches") or []:
        rows.append({
            "tag": _MATCH_TAGS.get(match.get("status"), "보완"),
            "label": match.get("requirement") or "",
            "note": match.get("evidence") or "",
        })
    if not rows:
        # The card carries the decision disclaimer, so it goes out even with nothing to list.
        rows.append({"tag": "확인", "label": "서류에서 따로 확인할 곳을 찾지 못했어요", "note": ""})
    title = f"서류 검토 · {attachment_name}" if attachment_name else "서류 검토"
    return {"type": "plan", "id": "review", "title": title,
            "meta": DECISION_DISCLAIMER, "rows": rows}


def kit_text(kit: InterviewKit) -> str:
    """Numbered questions in the shape fo-web answer-text.ts reads (copy and PDF buttons)."""
    blocks = []
    for n, q in enumerate(kit.questions, 1):
        lines = [f"{n}. {q.text}", f"확인할 점 · {q.verify}"]
        if q.good_signals:
            lines.append("좋은 신호 · " + ", ".join(q.good_signals))
        if q.caution_signals:
            lines.append("주의 신호 · " + ", ".join(q.caution_signals))
        blocks.append("\n".join(lines))
    return "\n\n".join(blocks)


def _research_line(profile: CompanyProfile) -> str:
    sources = profile.homepage_count + profile.news_count + profile.posting_count
    if not profile.facts:
        return "확인된 사실을 찾지 못했어요"
    return f"출처 {sources}곳 · 사실 {len(profile.facts)}개"


def _fence_text(draft: PostingDraft) -> str:
    return "```posting-draft\n" + json.dumps(_fence(draft), ensure_ascii=False, indent=2) + "\n```"


def _fence(draft: PostingDraft) -> dict[str, Any]:
    return {
        "title": draft.title,
        "description": "\n".join(draft.description),
        "requirements": draft.requirements,
        "preferred": draft.preferred,
        "workConditions": {
            "location": draft.location,
            "employmentType": draft.employment_type,
            "workMode": draft.work_style,
            "salaryRange": draft.salary_range,
        },
    }


def flow_summary(flow: dict[str, Any]) -> str:
    status = flow.get("status")
    name = flow.get("name")
    if status == "cancelled":
        return "기업 흐름을 그만뒀어요."
    return {
        "posting": "공고 초안을 만들었어요.",
        "review": "서류 검토를 마쳤어요.",
        "interview": "면접 질문을 만들었어요.",
        "sourcing": "인재 찾기를 마쳤어요.",
    }.get(cast("str", name), "기업 흐름을 마쳤어요.")
