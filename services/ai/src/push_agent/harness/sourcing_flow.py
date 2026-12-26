"""Sourcing flow nodes: search and shortlist, pick gate, offers and the send gate."""

from __future__ import annotations

import json
from functools import partial
from typing import Any

from app.harness.evidence_loop.final import Final, render
from app.harness.evidence_loop.stage import Task, run_stage
from app.harness.evidence_loop.verify import unsupported_numbers
from app.harness.status import job_of
from app.harness.tools import emit
from push_agent.domain.fair_hiring import banned_in_posting
from push_agent.harness.flow_run import FlowRun
from push_agent.harness.flow_values import (
    Shortlist,
    _done,
    _grounded,
    _profiles,
    cancelled,
    flow_of,
    flow_update,
    gate,
    gate_card_id,
    sent_offers,
)
from push_agent.harness.recruit_prompts import node_prompt
from push_agent.harness.schemas import OfferDraft
from push_agent.infrastructure.store_employer import posting_text


async def sc_search(run: FlowRun, state: Any) -> Any:
    flow = flow_of(state)
    posting = ""
    if flow.get("posting_id") and run.store:
        posting = posting_text(
            await run.store.company_posting(flow["posting_id"], state.get("company_id"))
        )
    query = flow.get("query") or ""
    found = await run.call_tool(state, "search_profiles", {"q": query}) if run.call_tool else {}
    profiles = _profiles(found)[:10]
    if not profiles:
        reply = "조건에 맞는 공개 프로필을 찾지 못했어요. 검색어를 바꿔 볼까요?"
        emit({"token": reply})
        return _done(state, "cancelled", reply=reply)
    shortlist = await run.generate_for(state)(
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


async def sc_pick(run: FlowRun, state: Any) -> Any:
    people = flow_of(state).get("people") or []
    options = [
        {
            "id": p["profile_id"],
            "label": " · ".join([p["name"], *([" / ".join(p["reasons"][:2])] if p["reasons"] else [])]),
        }
        for p in people
    ]
    answer = await gate(state, run.db, "sc_shortlist", "누구에게 제안을 보낼까요?", options,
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


async def sc_draft_offers(run: FlowRun, state: Any) -> Any:
    """Offers are drafted together. Each is checked for banned wording and for numbers found in
    neither the person's profile nor the posting; a failing draft is redone once, then dropped."""
    flow = flow_of(state)
    people = {p["profile_id"]: p for p in flow.get("people") or []}
    profiles = flow.get("profiles") or {}
    posting = flow.get("posting") or ""
    generate = run.generate_for(state)

    async def offer(profile_id: str) -> dict[str, Any]:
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


async def sc_send(run: FlowRun, state: Any) -> Any:
    call_tool = run.call_tool
    flow = flow_of(state)
    drafts = flow.get("drafts") or []
    shown = sent_offers(drafts)
    card = gate_card_id(state, "sc_send")
    answer = await gate(
        state,
        run.db,
        "sc_send",
        f"이 메시지로 {len(drafts)}명에게 보낼까요?",
        [{"id": "send", "label": "보내기"}],
        shown=shown,
    )
    if answer.get("option_id") != "send":
        return _done(state, "cancelled", reply=None)
    # No claim function means no proof a person answered: send nothing.
    if run.claim_gate is None or not await run.claim_gate(state, card, "send", shown):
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
