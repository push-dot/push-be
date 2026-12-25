"""Employer harness flows (super-recruit) as LangGraph subgraphs.

posting_flow   research ∥ reference → role gate → draft → reviewers → review → confirm gate → save
review_flow    read + baseline → match ∥ claims → verify + fact check → report gate
interview_flow plan check → inherit review → design → kit tied to flags
sourcing_flow  search → shortlist (reasons checked) → pick gate → offers ∥ → send gate

The evidence-loop way: code works first, independent model work runs together under a time limit,
what a model says is checked by code, and each flow ends with the fixed four-part message
(``evidence_loop.final``).

Each flow shares ``EmployerState`` with the parent graph, so interrupts and
checkpoints live on the conversation thread. Gates are ``EMPLOYER_GATE``
approval cards whose answers resume the same thread.
"""

from __future__ import annotations

import json
from functools import partial

from langgraph.graph import END, START, StateGraph

from push_agent.domain.fair_hiring import banned_in_posting
from push_agent.harness import nodes
from push_agent.harness.flow_run import FlowRun
from push_agent.harness.flow_values import (
    _POSTING_STEPS,
    _SOURCING_STEPS,
    Shortlist,
    _done,
    _grounded,
    _profiles,
    _title_key,
    cancelled,
    flow_of,
    flow_update,
    gate,
    gate_card_id,
    kit_text,
    plan_allows,
    sent_offers,
)
from push_agent.harness.recruit_prompts import node_prompt
from push_agent.harness.posting_flow import (
    pf_confirm,
    pf_draft,
    pf_research,
    pf_review,
    pf_role,
    pf_role_detail,
    pf_role_options,
    pf_save,
)
from push_agent.harness.review_flow import rv_match, rv_next, rv_read, rv_verify
from push_agent.harness.schemas import Flag, InterviewKit, OfferDraft
from app.harness.evidence_loop.final import Final, render
from app.harness.evidence_loop.stage import Task, run_stage
from app.harness.evidence_loop.subagent import line
from app.harness.evidence_loop.verify import unsupported_numbers
from app.harness.status import job_of
from app.harness.tools import emit
from push_agent.infrastructure.store_employer import EmployerStore, posting_text

FLOWS = ("posting", "review", "interview", "sourcing")


def build_flows(
    *, db, generate_for, research_text, plan_of, store=None, read_pdf=None, call_tool=None,
    model_for=None, claim_gate=None,
):
    """``call_tool(state, name, args)`` runs an employer tool through core (sourcing flow).
    ``model_for(state)`` returns the turn's chat model for subagents and reviewers, or None.
    ``generate_for(state)`` returns a node ``generate``; ``research_text(state, name)`` runs
        the web search; ``plan_of(state)`` returns the company plan (BASIC/PRO/ULTRA or '')."""
    store = store or (EmployerStore(db) if db is not None else None)
    if read_pdf is None:
        from app.ingest.pdf_text import read_pdf_text as read_pdf
    from app.harness.graph import HarnessState
    from app.harness.state import ThreadMemory

    run = FlowRun(
        db=db, generate_for=generate_for, research_text=research_text, plan_of=plan_of,
        store=store, read_pdf=read_pdf, call_tool=call_tool, model_for=model_for,
        claim_gate=claim_gate)

    class EmployerState(HarnessState, ThreadMemory, total=False):
        flow: dict | None
        start_flow: dict | None

    # ---- posting -----------------------------------------------------------------
    def after_posting(state) -> str:
        flow = flow_of(state)
        if flow.get("status") in ("done", "cancelled"):
            return END
        return _POSTING_STEPS.get(flow.get("step"), END)

    posting = StateGraph(EmployerState)
    for name, fn in (
        ("pf_research", partial(pf_research, run)),
        ("pf_role_options", partial(pf_role_options, run)),
        ("pf_role", partial(pf_role, run)),
        ("pf_role_detail", partial(pf_role_detail, run)),
        ("pf_draft", partial(pf_draft, run)),
        ("pf_review", partial(pf_review, run)),
        ("pf_confirm", partial(pf_confirm, run)),
        ("pf_save", pf_save),
    ):
        posting.add_node(name, fn)
        posting.add_conditional_edges(name, after_posting)
    posting.add_conditional_edges(
        START, lambda s: _POSTING_STEPS.get(flow_of(s).get("step"), "pf_research")
    )

    # ---- review ------------------------------------------------------------------
    def after_review(state) -> str:
        flow = flow_of(state)
        if flow.get("status") in ("done", "cancelled") or flow.get("name") != "review":
            return END
        return {"match": "rv_match", "verify": "rv_verify", "next": "rv_next"}.get(
            flow.get("step"), END
        )

    review = StateGraph(EmployerState)
    for name, fn in (
        ("rv_read", partial(rv_read, run)),
        ("rv_match", partial(rv_match, run)),
        ("rv_verify", partial(rv_verify, run)),
        ("rv_next", partial(rv_next, run)),
    ):
        review.add_node(name, fn)
        review.add_conditional_edges(name, after_review)
    review.add_conditional_edges(
        START,
        lambda s: {"match": "rv_match", "verify": "rv_verify", "next": "rv_next"}.get(
            flow_of(s).get("step"), "rv_read"
        ),
    )

    # ---- interview ---------------------------------------------------------------
    async def iv_start(state):
        flow = flow_of(state)
        if not plan_allows(plan_of(state), "PRO"):
            reply = (
                "면접 질문은 기업 Pro 요금제부터 만들 수 있어요. 요금제는 관리자가 바꿀 수 있어요."
            )
            emit({"token": reply})
            return _done(state, "cancelled", reply=reply)
        app_id = flow.get("application_id")
        found = (
            await store.latest_review(state.get("company_id"), app_id) if store and app_id else None
        )
        if found is None:
            return {"flow": {"name": "review", "step": "read", "application_id": app_id}}
        report = found["report"]
        report = json.loads(report) if isinstance(report, str) else report
        row = await store.application(app_id, state.get("company_id"))
        docs = await store.snapshots(app_id, state.get("company_id"))
        flags = [Flag.model_validate(f) for f in report.get("flags") or []]
        emit(line("carry_review", "ok", "서류 검토 결과 이어받기",
                  f"확인 필요 {sum(1 for f in flags if f.level == 'CHECK')}곳"))
        # Questions are made only for what the review marked CHECK, and each must name one of them.
        checks = {_title_key(f.title): f.title for f in flags if f.level == "CHECK"}
        if not checks:
            reply = render(Final(
                left=["서류 검토에서 확인이 필요한 곳이 없어 질문을 만들지 않았어요"]))
            emit({"token": reply})
            return _done(state, "done", reply=reply)
        kit = await nodes.design_interview(
            generate_for(state),
            flags,
            posting_text(row),
            "\n\n".join(d["content"] for d in docs),
        )
        tied = [q.model_copy(update={"from_flag": checks[_title_key(q.from_flag)]})
                for q in kit.questions if _title_key(q.from_flag) in checks]
        untied = len(kit.questions) - len(tied)
        asked = {q.from_flag for q in tied}
        left = [f"검토 항목에 묶이지 않은 질문 {untied}개는 뺐어요"] if untied else []
        left += [f"질문이 묶이지 않은 확인 항목: {title}"
                 for title in checks.values() if title not in asked]
        if not tied:
            left.insert(0, "질문을 검토 항목에 묶지 못해 만들지 못했어요")
            reply = render(Final(left=left))
            emit({"token": reply})
            return _done(state, "done", reply=reply)
        kit = InterviewKit(questions=tied)
        await store.save_kit(
            state.get("company_id"),
            state.get("conversation_id"),
            app_id,
            found["id"],
            kit.model_dump(),
        )
        final = Final(
            made=[f"면접 질문 {len(tied)}개를 만들었어요"],
            decided=["서류 검토에서 확인이 필요하다고 짚은 곳에 질문을 묶었어요"],
            left=left,
            next="면접에서 질문마다 좋은 신호와 주의 신호를 함께 봐 주세요",
        )
        reply = render(final) + "\n\n" + kit_text(kit)
        emit({"token": reply})
        return _done(state, "done", reply=reply)

    interview = StateGraph(EmployerState)
    interview.add_node("iv_start", iv_start)
    interview.add_edge(START, "iv_start")
    interview.add_edge("iv_start", END)

    # ---- sourcing ----------------------------------------------------------------
    async def sc_search(state):
        flow = flow_of(state)
        posting = ""
        if flow.get("posting_id") and store:
            posting = posting_text(
                await store.company_posting(flow["posting_id"], state.get("company_id"))
            )
        query = flow.get("query") or ""
        found = await call_tool(state, "search_profiles", {"q": query}) if call_tool else {}
        profiles = _profiles(found)[:10]
        if not profiles:
            reply = "조건에 맞는 공개 프로필을 찾지 못했어요. 검색어를 바꿔 볼까요?"
            emit({"token": reply})
            return _done(state, "cancelled", reply=reply)
        shortlist = await generate_for(state)(
            Shortlist,
            node_prompt("sc_shortlist"),
            f"[공고]\n{posting or query}\n\n[공개 프로필]\n"
            + json.dumps(profiles, ensure_ascii=False)[:20000],
        )
        found = {str(p.get("userId") or p.get("id")): p for p in profiles}
        texts = {key: json.dumps(p, ensure_ascii=False) for key, p in found.items()}
        # A reason must come from the profile itself; one that does not is dropped, the person stays.
        picks = [
            p.model_copy(update={"reasons": [r for r in p.reasons if _grounded(r, found[p.profile_id])]})
            for p in shortlist.people
            if p.profile_id in texts
        ][:10]
        return flow_update(
            state,
            step="pick",
            posting=posting,
            people=[p.model_dump() for p in picks],
            profiles={p.profile_id: texts[p.profile_id] for p in picks},
        )

    async def sc_pick(state):
        people = flow_of(state).get("people") or []
        options = [
            {
                "id": p["profile_id"],
                "label": " · ".join([p["name"], *([" / ".join(p["reasons"][:2])] if p["reasons"] else [])]),
            }
            for p in people
        ]
        answer = await gate(state, db, "sc_shortlist", "누구에게 제안을 보낼까요?", options,
                            multiple=True)
        if cancelled(answer):
            return _done(state, "cancelled")
        chosen = answer.get("option_ids") or (
            [answer["option_id"]] if answer.get("option_id") else []
        )
        chosen = [c for c in chosen if any(p["profile_id"] == c for p in people)]
        if not chosen:
            return _done(state, "cancelled")
        return flow_update(state, step="draft_offers", chosen=chosen)

    async def sc_draft_offers(state):
        """Offers are drafted together. Each is checked for banned wording and for numbers found in
        neither the person's profile nor the posting; a failing draft is redone once, then dropped."""
        flow = flow_of(state)
        people = {p["profile_id"]: p for p in flow.get("people") or []}
        profiles = flow.get("profiles") or {}
        posting = flow.get("posting") or ""
        generate = generate_for(state)

        async def offer(profile_id: str) -> dict:
            person = people[profile_id]
            profile = profiles.get(profile_id, "")
            user = f"[공고]\n{posting}\n\n[사람]\n" + json.dumps(person, ensure_ascii=False)
            if profile:
                user += f"\n\n[공개 프로필]\n{profile}"
            for _ in range(2):
                draft = await generate(OfferDraft, node_prompt("sc_offer"), user)
                problems = [*banned_in_posting(draft.message), *unsupported_numbers(
                    draft.message, profile, json.dumps(person, ensure_ascii=False), posting,
                    flow.get("query") or "")]
                if not problems:
                    return {"profile_id": profile_id, "name": person["name"], "message": draft.message}
                user += f"\n\n[다시 쓸 때 뺄 말 · 차별 표현이거나 근거 없는 숫자]\n{problems}"
            return {"profile_id": profile_id, "name": person["name"], "dropped": True}

        # One stage: a failing or late draft is dropped alone, and none outlives the turn.
        chosen = [pid for pid in flow.get("chosen") or [] if pid in people]
        staged = await run_stage([Task(pid, partial(offer, pid)) for pid in chosen], name="offers")
        unmade = set(staged["late"] + staged["failed"])
        results = [staged["out"][pid] for pid in chosen if pid not in unmade]
        drafts = [r for r in results if not r.get("dropped")]
        skipped = [
            *(f"{r['name']}: 제안 문구가 검사를 통과하지 못해 보내지 않았어요"
              for r in results if r.get("dropped")),
            *(f"{people[pid]['name']}: 제안 문구를 만들지 못했어요"
              for pid in chosen if pid in unmade),
        ]
        if not drafts:
            reply = "제안 메시지를 만들지 못했어요. 다시 시도해 주세요."
            emit({"token": reply})
            return _done(state, "cancelled", reply=reply)
        preview = "\n\n".join(f"**{d['name']}**\n{d['message']}" for d in drafts)
        reply = "보낼 제안 메시지예요.\n\n" + preview
        emit({"token": reply})
        # Said before the send gate: stored with this job, so the employer keeps what they approve.
        return flow_update(state, step="send", drafts=drafts, skipped=skipped, reply=reply,
                           reply_job=job_of(state))

    async def sc_send(state):
        flow = flow_of(state)
        drafts = flow.get("drafts") or []
        shown = sent_offers(drafts)
        card = gate_card_id(state, "sc_send")
        answer = await gate(
            state,
            db,
            "sc_send",
            f"이 메시지로 {len(drafts)}명에게 보낼까요?",
            [{"id": "send", "label": "보내기"}],
            shown=shown,
        )
        if answer.get("option_id") != "send":
            return _done(state, "cancelled", reply=None)
        # No claim function means no proof a person answered: send nothing.
        if claim_gate is None or not await claim_gate(state, card, "send", shown):
            reply = "보내기 확인이 이미 쓰였거나 메시지가 바뀌었어요. 다시 확인해 주세요."
            emit({"token": reply})
            return _done(state, "cancelled", reply=reply)
        sent, failed = 0, []
        for draft in drafts:
            result = await call_tool(
                state,
                "send_offer",
                {
                    "profileId": draft["profile_id"],
                    "message": draft["message"],
                    "postingId": flow_of(state).get("posting_id"),
                },
                gate=(card, "send"),
            )
            if isinstance(result, dict) and not result.get("error"):
                sent += 1
            else:
                failed.append(draft["name"])
        final = Final(
            made=[f"{sent}명에게 제안을 보냈어요"] if sent else [],
            left=[
                *(f"{name}: 보내지 못했어요. 이미 보낸 사람일 수 있어요" for name in failed),
                *(flow.get("skipped") or []),
            ],
            next="답을 기다리는 동안 다른 조건으로 인재를 더 찾아볼 수 있어요" if sent else "",
        )
        reply = render(final)
        emit({"token": reply})
        return _done(state, "done", reply=reply)

    def after_sourcing(state) -> str:
        flow = flow_of(state)
        if flow.get("status") in ("done", "cancelled"):
            return END
        return _SOURCING_STEPS.get(flow.get("step"), END)

    sourcing = StateGraph(EmployerState)
    for name, fn in (
        ("sc_search", sc_search),
        ("sc_pick", sc_pick),
        ("sc_draft_offers", sc_draft_offers),
        ("sc_send", sc_send),
    ):
        sourcing.add_node(name, fn)
        sourcing.add_conditional_edges(name, after_sourcing)
    sourcing.add_conditional_edges(
        START, lambda s: _SOURCING_STEPS.get(flow_of(s).get("step"), "sc_search")
    )

    return EmployerState, {
        "posting": posting.compile(),
        "review": review.compile(),
        "interview": interview.compile(),
        "sourcing": sourcing.compile(),
    }
