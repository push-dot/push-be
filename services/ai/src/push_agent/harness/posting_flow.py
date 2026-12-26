"""Posting flow nodes: research, role, draft, reviewers, confirm and save."""

from __future__ import annotations

import json
from typing import Any

from app.clock import utcnow
from app.harness.evidence_loop.budget import budget_for
from app.harness.evidence_loop.final import Final, render
from app.harness.evidence_loop.review import run_reviewers
from app.harness.evidence_loop.stage import Task, run_stage
from app.harness.evidence_loop.subagent import line, mid_model
from app.harness.evidence_loop.verify import unsupported_numbers
from app.harness.status import job_of
from app.harness.tools import emit
from push_agent.harness import nodes
from push_agent.harness.flow_run import FlowRun, _chat
from push_agent.harness.flow_values import (
    _MAX_REWRITES,
    _REVIEWERS,
    RESEARCH_SECONDS,
    RoleOptions,
    _career_line,
    _cut_asks,
    _done,
    _fence_text,
    _notes,
    _research_line,
    _unfinished,
    cancelled,
    flow_of,
    flow_update,
    gate,
)
from push_agent.harness.recruit_prompts import node_prompt
from push_agent.harness.schemas import CompanyProfile, PostingDraft, RoleSpec
from push_agent.harness.tools import postings_off
from push_agent.infrastructure.store_employer import posting_text


async def pf_research(run: FlowRun, state: Any) -> Any:
    company = await run.store.company(state.get("company_id")) if run.store else None
    name = (company or {}).get("name") or "우리 회사"
    cached = (company or {}).get("profile")
    cached = json.loads(cached) if isinstance(cached, str) else cached
    now = utcnow()
    tasks = []
    if not (cached and nodes.profile_is_fresh((company or {}).get("profile_refreshed_at"), now)):
        emit(line("research_company", "run", "회사 정보 찾기", name))

        async def research() -> dict[str, Any]:
            text = await run.research_text(state, name)
            found = await nodes.research_company(run.generate_for(state), name, text)
            return {"profile": found.model_dump(by_alias=True)}

        tasks.append(Task("research", research, seconds=RESEARCH_SECONDS))
    ref_id = flow_of(state).get("reference_posting_id")
    if ref_id and run.store:

        async def read_reference() -> dict[str, Any]:
            return {"text": posting_text(await run.store.posting(ref_id))}

        tasks.append(Task("reference", read_reference))
    staged = await run_stage(tasks)
    out = staged["out"]
    if "profile" in out.get("research", {}):
        profile = CompanyProfile.model_validate(out["research"]["profile"])
        if run.store:
            await run.store.save_profile(
                state.get("company_id"), profile.model_dump(by_alias=True), now
            )
    else:
        # Fresh cache, or research ran late: go on with the stored (even stale) or an empty profile.
        profile = CompanyProfile.model_validate(cached) if cached else CompanyProfile(name=name)
    emit(line("research_company", "ok", "회사 정보 찾기", profile.name or name,
              _research_line(profile)))
    return flow_update(
        state,
        step="role_options",
        profile=profile.model_dump(by_alias=True),
        reference=(out.get("reference") or {}).get("text") or "",
        late=staged["late"],
        failed=staged["failed"],
    )


async def pf_role_options(run: FlowRun, state: Any) -> Any:
    # Model work happens before the gate node: LangGraph replays a node from its start
    # when an interrupt resumes, so the gate node itself must not call the model.
    flow = flow_of(state)
    profile = CompanyProfile.model_validate(flow["profile"])
    reference = flow.get("reference") or "없음"
    # What the employer said when starting this flow comes first in the choices.
    asked = flow.get("asked") or ""
    user = (f"[담당자 요청]\n{asked or '없음'}\n\n"
            f"[회사 프로필]\n{profile.model_dump_json()}\n\n[참고 공고]\n{reference}")
    choices = await run.generate_for(state)(RoleOptions, node_prompt("pf_role"), user)
    options = [
        {"id": o.id or f"r{i}", "label": o.label} for i, o in enumerate(choices.options[:3])
    ]
    return flow_update(state, step="role", role_options=options)


async def pf_role(run: FlowRun, state: Any) -> Any:
    flow = flow_of(state)
    options = flow.get("role_options") or []
    answer = await gate(
        state,
        run.db,
        "pf_role",
        "이번에 가장 필요한 사람은 누구예요?",
        [*options, {"id": "custom", "label": "직접 말하기"}],
    )
    if cancelled(answer):
        return _done(state, "cancelled")
    need = answer.get("text") or next(
        (o["label"] for o in options if o["id"] == answer.get("option_id")), ""
    )
    return flow_update(state, step="role_detail", need=need)


async def pf_role_detail(run: FlowRun, state: Any) -> Any:
    flow = flow_of(state)
    profile = CompanyProfile.model_validate(flow["profile"])
    role = await run.generate_for(state)(
        RoleSpec,
        node_prompt("pf_role_detail"),
        f"[담당자 요청]\n{flow.get('asked') or '없음'}\n\n"
        f"[담당자 답]\n{flow.get('need')}\n\n"
        f"[회사 프로필]\n{profile.model_dump_json()}",
    )
    return flow_update(state, step="draft", role=role.model_dump())


async def pf_draft(run: FlowRun, state: Any) -> Any:
    flow = flow_of(state)
    draft = await nodes.draft_posting(
        run.generate_for(state),
        CompanyProfile.model_validate(flow["profile"]),
        RoleSpec.model_validate(flow["role"]),
        reference=flow.get("reference") or None,
        previous=PostingDraft.model_validate(flow["draft"]) if flow.get("draft") else None,
        request=flow.get("request"),
    )
    return flow_update(state, step="review", draft=draft.model_dump(), request=None)


async def _objections(run: FlowRun, state: dict[str, Any], draft: PostingDraft, flow: dict[str, Any]) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    count = budget_for(f"EMPLOYER:{run.plan_of(state) or ''}").reviewers
    chat = _chat(run, state)
    if not count or chat is None:
        return [], {}
    items = [
        {"id": f"{key}{i}", "section": label, "text": text}
        for key, label, lines in (
            ("req", "필수", draft.requirements),
            ("pref", "우대", draft.preferred),
            ("desc", "하는 일", draft.description),
        )
        for i, text in enumerate(lines)
    ]
    subject = {"items": items, "need": flow.get("need") or "", "role": flow.get("role") or {},
               "requests": flow.get("requests") or []}
    out = await run_reviewers(mid_model(chat), list(_REVIEWERS[:count]), subject, emit)
    text = {item["id"]: item["text"] for item in items}
    dropped = {"late": out.get("late") or [], "failed": out.get("failed") or []}
    found = [{"line": text[o["target"]], "objection": o["objection"]}
             for o in out["objections"]]
    return found, dropped


async def pf_review(run: FlowRun, state: Any) -> Any:
    flow = flow_of(state)
    draft = PostingDraft.model_validate(flow["draft"])
    role = RoleSpec.model_validate(flow["role"])
    objections, dropped = await _objections(run, state, draft, flow)
    sources = (
        json.dumps(flow.get("profile") or {}, ensure_ascii=False),
        role.model_dump_json(),
        flow.get("need") or "",
        *(flow.get("requests") or []),
    )
    review = await nodes.review_posting(
        run.generate_for(state),
        draft,
        reference_text=flow.get("reference") or None,
        objections=objections,
        number_sources=sources,
        requests=flow.get("requests") or [],
    )
    version = int(flow.get("version") or 0) + 1
    # Shown before the confirm gate, so the employer answers it with the draft in view.
    preview = "초안을 만들었어요. 읽어 보고 아래에서 골라 주세요.\n\n"
    preview += _fence_text(review.draft)
    emit({"token": preview})
    notes = _notes(flow)
    asks = _cut_asks(draft, review.draft, role, flow.get("need") or "")
    ask_lines, recut = "", []
    if asks and notes["ask"] is None:  # once per flow
        notes["ask"] = {"gate": f"pf_confirm_{version}", "items": asks}
        ask_lines = "\n".join(f"{i}. {a['what']} — {a['why']}" for i, a in enumerate(asks, 1))
    elif asks:
        # Asked once already: what this review cut again goes in the save reply, not away.
        recut = [f"말씀하신 요건 {a['what']}: {a['why']}" for a in asks]
    return flow_update(
        state,
        step="confirm",
        draft=review.draft.model_dump(),
        version=version,
        ask_salary=review.ask_salary,
        ask_lines=ask_lines,
        recut=recut,
        title_numbers=unsupported_numbers(review.draft.title, *sources),
        notes=notes,
        removed=[*(flow.get("removed") or []), *review.removed],
        late=[*(flow.get("late") or []), *(dropped.get("late") or [])],
        failed=[*(flow.get("failed") or []), *(dropped.get("failed") or [])],
        reviewed=int(flow.get("reviewed") or 0) + len(objections),
        reply=preview,
        reply_job=job_of(state),
    )


async def pf_confirm(run: FlowRun, state: Any) -> Any:
    flow = flow_of(state)
    title = "이 초안으로 진행할까요?"
    if flow.get("ask_salary"):
        title = "이 초안으로 진행할까요? 연봉 범위를 넣으려면 직접 말해 주세요."
    if flow.get("ask_lines"):
        title += "\n\n말씀하신 요건 중 검수에서 바뀐 게 있어요. 다시 넣으려면 직접 말해 주세요.\n"
        title += flow["ask_lines"]
    answer = await gate(
        state,
        run.db,
        f"pf_confirm_{flow.get('version')}",
        title,
        [
            {"id": "save", "label": "이 초안 쓰기"},
            {"id": "rewrite", "label": "다시 쓰기"},
        ],
        recommended="save",
    )
    if cancelled(answer):
        return _done(state, "cancelled")
    if answer.get("option_id") == "save":
        return flow_update(state, step="save")
    rewrites = int(flow.get("rewrites") or 0) + 1
    if rewrites > _MAX_REWRITES:
        return flow_update(state, step="save")
    request = answer.get("text") or "다르게 다시 써 주세요."
    return flow_update(
        state,
        step="draft",
        rewrites=rewrites,
        request=request,
        requests=[*(flow.get("requests") or []), request],
        ask_lines="",
    )


async def pf_save(state: Any) -> dict[str, Any]:
    flow = flow_of(state)
    draft = PostingDraft.model_validate(flow["draft"])
    fence = _fence_text(draft)
    decided = [_career_line(draft)]
    if flow.get("reference"):
        decided.append("참고 공고는 구조만 따르고 문장은 새로 썼어요")
    if flow.get("reviewed"):
        decided.append(f"검토 의견 {flow['reviewed']}개를 보고 요건을 다시 다듬었어요")
    left = ["연봉 범위가 비어 있어요"] if not draft.salary_range else []
    role = RoleSpec.model_validate(flow["role"]) if isinstance(flow.get("role"), dict) else None
    # 0 and None both mean "no bound"; (0, None) is the schema default, not an answer, and a
    # rewrite request after the role answer may change the career on purpose.
    asked = (role.career_min or 0, role.career_max or None) if role is not None else (0, None)
    made = (draft.career_min or 0, draft.career_max or None)
    if asked != (0, None) and not flow.get("requests") and asked != made:
        said = f"{asked[0]}~{asked[1]}년" if asked[1] else f"{asked[0]}년 이상"
        left.append(f"답한 경력({said})과 초안의 경력 조건이 달라요")
    left += flow.get("recut") or []
    if flow.get("title_numbers"):
        left.append(f"제목에 근거 없는 숫자가 남아 있어요: {', '.join(flow['title_numbers'])}")
    left += [f"검수에서 뺀 줄: {item}" for item in flow.get("removed") or []]
    left += _unfinished(flow)
    final = Final(
        made=[f"공고 초안: {draft.title}"],
        decided=decided,
        left=left,
        next=("아직 저장하지 않았어요. 공고 편집에서 열기를 눌러 초안으로 저장해 주세요" if postings_off() else
              "아직 저장하지 않았어요. 공고 편집에서 열기를 눌러 저장하고 게시해 주세요"),
    )
    reply = render(final) + "\n\n" + fence
    emit({"token": reply})
    return _done(state, "done", step="saved", reply=reply)
