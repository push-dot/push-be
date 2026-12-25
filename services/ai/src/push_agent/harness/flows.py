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

from push_agent.domain.employer_baseline import baseline_stats
from push_agent.domain.fair_hiring import banned_in_posting
from app.domain.plan_levers import levers_for
from app.domain.resident_number import mask_resident_numbers
from app.framework.tasks import spawn
from push_agent.harness import nodes
from push_agent.harness.flow_run import FlowRun, _light
from push_agent.harness.flow_values import (
    _POSTING_STEPS,
    _SOURCING_STEPS,
    Matches,
    Shortlist,
    _baseline_line,
    _cut_note,
    _done,
    _grounded,
    _notes,
    _profiles,
    _read_claims,
    _title_key,
    _unfinished,
    cancelled,
    flow_of,
    flow_update,
    gate,
    gate_card_id,
    kit_text,
    plan_allows,
    review_plan,
    sent_offers,
)
from push_agent.harness.nodes import DOC_LIMIT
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
from push_agent.harness.schemas import (
    Flag,
    InterviewKit,
    Match,
    OfferDraft,
)
from app.harness.evidence_loop.final import Final, render
from app.harness.evidence_loop.ledger import add_evidence, ledger_text
from app.harness.evidence_loop.stage import Task, run_stage
from app.harness.evidence_loop.subagent import Corpus, line, squash
from app.harness.evidence_loop.verify import fact_check, unsupported_numbers
from app.harness.status import job_of
from app.harness.tools import emit
from app.infrastructure.files import stored_bytes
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
    async def rv_read(state):
        flow = flow_of(state)
        if flow.get("attachment_id"):
            return await _read_attachment(state, flow)
        app_id = flow.get("application_id")
        row = await store.application(app_id, state.get("company_id")) if store and app_id else None
        if row is None:
            reply = "어떤 지원자의 서류를 볼지 지원자 목록에서 골라 주세요."
            emit({"token": reply})
            return _done(state, "cancelled", reply=reply)
        docs = await store.snapshots(app_id, state.get("company_id"))
        documents = "\n\n".join(f"# {d['title']}\n{d['content']}" for d in docs)
        emit(line("read_documents", "ok", "제출 서류 읽기", f"서류 {len(docs)}개"))
        ctx = await store.applicant_context(row["user_id"])
        category = (ctx or {}).get("job_category") or row["job_category"]
        tenure = (ctx or {}).get("tenure_years")
        return flow_update(
            state,
            step="match",
            documents=documents,
            posting=posting_text(row),
            category=category,
            tenure=tenure,
            baseline=await _baseline(state, category, tenure),
        )

    async def _baseline(state, category, tenure) -> dict:
        # Pure DB and code: loaded while reading, not behind a model call.
        levers = levers_for("EMPLOYER", plan_of(state) or "", None)
        samples = []
        if db is not None and category:
            from app.infrastructure.store_jobs import ReferenceSampleStore

            samples = await ReferenceSampleStore(db).list_for_prompt(category)
        return baseline_stats(samples, category, tenure, None, levers.tenure, levers.score_band)

    async def _read_attachment(state, flow):
        # Ultra only. The PDF stays in this conversation: it is never indexed into RAG or
        # turned into reference samples, and it goes away when the conversation is deleted.
        if not plan_allows(plan_of(state), "ULTRA"):
            reply = "Push 밖에서 받은 서류 검토는 기업 Ultra 요금제에서 쓸 수 있어요."
            emit({"token": reply})
            return _done(state, "cancelled", reply=reply)
        found = await store.attachment(
            flow["attachment_id"], state.get("conversation_id"), state.get("company_id")
        )
        if found is None or found["mime_type"] not in ("application/pdf", "text/plain"):
            reply = "이 대화에 올린 PDF를 찾지 못했어요. 다시 올려 주세요."
            emit({"token": reply})
            return _done(state, "cancelled", reply=reply)
        posting_row = None
        if flow.get("posting_id"):
            posting_row = await store.company_posting(flow["posting_id"], state.get("company_id"))
        if posting_row is None:
            reply = "어떤 공고로 볼지 알려 주세요. 공고 관리에서 골라 주세요."
            emit({"token": reply})
            return _done(state, "cancelled", reply=reply)
        raw = await stored_bytes(found)
        text = (mask_resident_numbers(raw.decode("utf-8", errors="replace"))
                if found["mime_type"] == "text/plain" else await read_pdf(raw))
        emit(line("read_documents", "ok", "첨부 서류 읽기", found["file_name"]))
        return flow_update(
            state,
            step="match",
            documents=text,
            posting=posting_text(posting_row),
            category=posting_row["job_category"],
            tenure=None,
            attachment_name=found["file_name"],
            baseline=await _baseline(state, posting_row["job_category"], None),
        )

    async def rv_match(state):
        """Stage one: the requirement match (main model) and a light claim reader run together."""
        flow = flow_of(state)
        documents = flow["documents"]
        generate = generate_for(state)

        async def match() -> dict:
            found = await generate(
                Matches,
                node_prompt("rv_match"),
                f"[공고]\n{flow['posting']}\n\n[제출 서류]\n{documents[:DOC_LIMIT]}",
            )
            return {"matches": [m.model_dump() for m in found.matches]}

        # The match is what the review is: it runs outside the stage, so its failure stops the turn
        # instead of saving an empty review. Only the optional claim reader may be dropped.
        light = _light(run, state)
        claims = None
        if light is not None:
            claims = spawn(
                run_stage([Task("claims", lambda: _read_claims(light, documents))]),
                name="flows.claims")
        try:
            matched = await match()
        except BaseException:
            if claims is not None:
                claims.cancel()
            raise
        staged = await claims if claims is not None else {"out": {}, "late": [], "failed": []}
        found = [Match.model_validate(m) for m in matched.get("matches") or []]
        matches, lowered = nodes.check_matches(found, documents)
        notes = _notes(flow)
        corpus = Corpus({"documents": documents})
        for claim in (staged["out"].get("claims") or {}).get("claims") or []:
            if corpus.anywhere(claim["quote"]):  # code keeps only quotes really in the documents
                add_evidence(notes, "claim", "제출 서류", claim["quote"], claim["claim"], text=documents)
        return flow_update(
            state,
            step="verify",
            matches=[m.model_dump() for m in matches],
            notes=notes,
            left=[f"근거 문장을 서류에서 찾지 못해 '일부'로 낮춘 요건: {r}" for r in lowered],
            late=staged["late"],
            failed=staged["failed"],
        )

    async def _fact_checked(state, flags: list[Flag], documents: str) -> tuple[list[Flag], list[str]]:
        """SUPPORTED flags say the documents back something up: a light checker compares them with the
        documents, and a mismatched flag is dropped, never rewritten. CHECK flags are questions, not claims."""
        light = _light(run, state)
        supported = {f.title: f"{f.title}: {f.reason}" for f in flags if f.level == "SUPPORTED"}
        reasons = {f.title: squash(f.reason) for f in flags if f.level == "SUPPORTED"}
        if light is None or not supported:
            return flags, []
        try:
            wrong = await fact_check(light, "\n".join(supported.values()), documents[:DOC_LIMIT], emit,
                                     noun="검토 결과")
        except Exception:
            return flags, ["서류 대조를 끝내지 못했어요. '근거 있음' 항목은 직접 확인해 주세요"]
        def covers(title: str, sentence: str) -> bool:
            # A mismatch must cover a flag's whole text or reason: a shared fragment drops none.
            reason = reasons[title]
            return squash(supported[title]) in sentence or bool(reason and reason in sentence)

        sentences = [(item["sentence"], squash(item["sentence"])) for item in wrong]
        bad = [title for title in supported if any(covers(title, s) for _, s in sentences)]
        # A mismatch that drops no flag is still said, never lost.
        loose = [said for said, s in sentences if not any(covers(title, s) for title in supported)]
        return [f for f in flags if f.title not in bad], [
            *(f"서류와 맞지 않아 뺀 항목: {t}" for t in bad),
            *(f"서류와 맞지 않을 수 있는 문장: {said}" for said in loose)]

    async def rv_verify(state):
        flow = flow_of(state)
        stats = flow.get("baseline") or await _baseline(state, flow.get("category"), flow.get("tenure"))
        flags = await nodes.verify_claims(
            generate_for(state),
            flow["documents"],
            flow["posting"],
            json.dumps(flow.get("matches") or [], ensure_ascii=False),
            stats,
            ledger=ledger_text(_notes(flow)),
        )
        flags, dropped = await _fact_checked(state, flags, flow["documents"])
        report = {
            "summary": "서류 전체는 공고와 잘 맞아요. " + nodes.report_summary(flags)
            if any(m.get("status") == "MET" for m in flow.get("matches") or [])
            else nodes.report_summary(flags),
            "matches": flow.get("matches") or [],
            "flags": [f.model_dump() for f in flags],
            "baseline": {"used": stats["used"], "sampleCount": stats["sample_count"]},
        }
        review_id = None
        if store:
            review_id = await store.save_review(
                state.get("company_id"),
                state.get("conversation_id"),
                flow.get("application_id"),
                report,
                attachment_name=flow.get("attachment_name"),
            )
        emit(review_plan(report, flow.get("attachment_name")))
        checks = sum(1 for f in flags if f.level == "CHECK")
        matches = report["matches"]
        final = Final(
            made=[
                *([f"요건 {len(matches)}개를 서류와 맞춰 봤어요"] if matches else []),
                f"면접에서 확인할 곳 {checks}곳을 짚었어요" if checks else "따로 확인할 곳은 찾지 못했어요",
            ],
            decided=[_baseline_line(stats)],
            left=[*(flow.get("left") or []), *dropped, *_cut_note(flow["documents"]),
                  *_unfinished(flow)],
            next="" if flow.get("attachment_name") else "면접 질문 만들기",
        )
        reply = render(final)
        emit({"token": reply})
        # Said before the rv_report gate: stored with this job, so the answer turn does not.
        return flow_update(state, step="next", review_id=review_id, report=report, reply=reply,
                           reply_job=job_of(state))

    async def rv_next(state):
        pro = plan_allows(plan_of(state), "PRO")
        if flow_of(state).get("attachment_name"):
            # Interview kits need a Push application; external PDFs end at the report.
            return _done(state, "done")
        options = [
            {
                "id": "interview",
                "label": "면접 질문 만들기" if pro else "면접 질문 만들기 · Pro부터",
            }
        ]
        answer = await gate(
            state, db, "rv_report", "다음으로 무엇을 할까요?", options, recommended="interview"
        )
        if answer.get("option_id") == "interview":
            return {
                "flow": {
                    "name": "interview",
                    "step": "start",
                    "application_id": flow_of(state).get("application_id"),
                }
            }
        if cancelled(answer):
            return _done(state, "cancelled", reply=None)
        # The report was stored on the turn that opened this gate; leave closes with its own line.
        return _done(state, "done", reply=None)

    def after_review(state) -> str:
        flow = flow_of(state)
        if flow.get("status") in ("done", "cancelled") or flow.get("name") != "review":
            return END
        return {"match": "rv_match", "verify": "rv_verify", "next": "rv_next"}.get(
            flow.get("step"), END
        )

    review = StateGraph(EmployerState)
    for name, fn in (
        ("rv_read", rv_read),
        ("rv_match", rv_match),
        ("rv_verify", rv_verify),
        ("rv_next", rv_next),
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
