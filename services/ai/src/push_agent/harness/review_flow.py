"""Review flow nodes: read and baseline, match and claims, verify, report gate."""

from __future__ import annotations

import json
from typing import Any

from app.domain.plan_levers import levers_for
from app.domain.sensitive_numbers import mask_sensitive_numbers
from app.framework.tasks import spawn
from app.harness.evidence_loop.final import Final, render
from app.harness.evidence_loop.ledger import add_evidence, ledger_text, squash
from app.harness.evidence_loop.stage import Task, run_stage
from app.harness.evidence_loop.subagent import Corpus, line
from app.harness.evidence_loop.verify import fact_check
from app.harness.status import job_of
from app.harness.tools import emit
from app.infrastructure.files import stored_bytes
from push_agent.domain.employer_baseline import baseline_stats
from push_agent.harness import nodes
from push_agent.harness.flow_run import FlowRun, _light
from push_agent.harness.flow_values import (
    Matches,
    _baseline_line,
    _cut_note,
    _done,
    _notes,
    _read_claims,
    _unfinished,
    cancelled,
    flow_of,
    flow_update,
    gate,
    plan_allows,
    review_plan,
)
from push_agent.harness.nodes import DOC_LIMIT
from push_agent.harness.recruit_prompts import node_prompt
from push_agent.harness.schemas import Flag, Match
from push_agent.infrastructure.store_employer import posting_text


async def rv_read(run: FlowRun, state: Any) -> dict[str, Any]:
    flow = flow_of(state)
    if flow.get("attachment_id"):
        return await _read_attachment(run, state, flow)
    app_id = flow.get("application_id")
    row = await run.store.application(app_id, state.get("company_id")) if run.store and app_id else None
    if row is None:
        reply = "어떤 지원자의 서류를 볼지 지원자 목록에서 골라 주세요."
        emit({"token": reply})
        return _done(state, "cancelled", reply=reply)
    docs = await run.store.snapshots(app_id, state.get("company_id"))
    documents = "\n\n".join(f"# {d['title']}\n{d['content']}" for d in docs)
    emit(line("read_documents", "ok", "제출 서류 읽기", f"서류 {len(docs)}개"))
    ctx = await run.store.applicant_context(row["user_id"])
    category = (ctx or {}).get("job_category") or row["job_category"]
    tenure = (ctx or {}).get("tenure_years")
    return flow_update(
        state,
        step="match",
        documents=documents,
        posting=posting_text(row),
        category=category,
        tenure=tenure,
        baseline=await _baseline(run, state, category, tenure),
    )


async def _baseline(run: FlowRun, state: dict[str, Any], category: str | None, tenure: Any) -> dict[str, Any]:
    # Pure DB and code: loaded while reading, not behind a model call.
    levers = levers_for("EMPLOYER", run.plan_of(state) or "", None)
    samples = []
    if run.db is not None and category:
        from app.infrastructure.store_jobs import ReferenceSampleStore

        samples = await ReferenceSampleStore(run.db).list_for_prompt(category)
    return baseline_stats(samples, category, tenure, None, levers.tenure, levers.score_band)


async def _read_attachment(run: FlowRun, state: dict[str, Any], flow: dict[str, Any]) -> dict[str, Any]:
    # Ultra only. The PDF stays in this conversation: it is never indexed into RAG or
    # turned into reference samples, and it goes away when the conversation is deleted.
    if not plan_allows(run.plan_of(state), "ULTRA"):
        reply = "Push 밖에서 받은 서류 검토는 기업 Ultra 요금제에서 쓸 수 있어요."
        emit({"token": reply})
        return _done(state, "cancelled", reply=reply)
    found = await run.store.attachment(
        flow["attachment_id"], state.get("conversation_id"), state.get("company_id")
    )
    if found is None or found["mime_type"] not in ("application/pdf", "text/plain"):
        reply = "이 대화에 올린 PDF를 찾지 못했어요. 다시 올려 주세요."
        emit({"token": reply})
        return _done(state, "cancelled", reply=reply)
    posting_row = None
    if flow.get("posting_id"):
        posting_row = await run.store.company_posting(flow["posting_id"], state.get("company_id"))
    if posting_row is None:
        reply = "어떤 공고로 볼지 알려 주세요. 공고 관리에서 골라 주세요."
        emit({"token": reply})
        return _done(state, "cancelled", reply=reply)
    raw = await stored_bytes(found)
    text = (mask_sensitive_numbers(raw.decode("utf-8", errors="replace"))
            if found["mime_type"] == "text/plain" else await run.read_pdf(raw))
    emit(line("read_documents", "ok", "첨부 서류 읽기", found["file_name"]))
    return flow_update(
        state,
        step="match",
        documents=text,
        posting=posting_text(posting_row),
        category=posting_row["job_category"],
        tenure=None,
        attachment_name=found["file_name"],
        baseline=await _baseline(run, state, posting_row["job_category"], None),
    )


async def rv_match(run: FlowRun, state: Any) -> dict[str, Any]:
    """Stage one: the requirement match (main model) and a light claim reader run together."""
    flow = flow_of(state)
    documents = flow["documents"]
    generate = run.generate_for(state)

    async def match() -> dict[str, Any]:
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


async def _fact_checked(run: FlowRun, state: dict[str, Any], flags: list[Flag], documents: str) -> tuple[list[Flag], list[str]]:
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


async def rv_verify(run: FlowRun, state: Any) -> dict[str, Any]:
    flow = flow_of(state)
    stats = flow.get("baseline") or await _baseline(run, state, flow.get("category"), flow.get("tenure"))
    flags = await nodes.verify_claims(
        run.generate_for(state),
        flow["documents"],
        flow["posting"],
        json.dumps(flow.get("matches") or [], ensure_ascii=False),
        stats,
        ledger=ledger_text(_notes(flow)),
    )
    flags, dropped = await _fact_checked(run, state, flags, flow["documents"])
    report = {
        "summary": "서류 전체는 공고와 잘 맞아요. " + nodes.report_summary(flags)
        if any(m.get("status") == "MET" for m in flow.get("matches") or [])
        else nodes.report_summary(flags),
        "matches": flow.get("matches") or [],
        "flags": [f.model_dump() for f in flags],
        "baseline": {"used": stats["used"], "sampleCount": stats["sample_count"]},
    }
    review_id = None
    if run.store:
        review_id = await run.store.save_review(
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


async def rv_next(run: FlowRun, state: Any) -> dict[str, Any]:
    pro = plan_allows(run.plan_of(state), "PRO")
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
        state, run.db, "rv_report", "다음으로 무엇을 할까요?", options, recommended="interview"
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
