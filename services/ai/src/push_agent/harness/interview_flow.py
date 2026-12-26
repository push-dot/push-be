"""Interview flow node: plan check, inherited review, design and the kit tied to flags."""

from __future__ import annotations

import json
from typing import Any

from app.harness.evidence_loop.final import Final, render
from app.harness.evidence_loop.subagent import line
from app.harness.tools import emit
from push_agent.harness import nodes
from push_agent.harness.flow_run import FlowRun
from push_agent.harness.flow_values import _done, _title_key, flow_of, kit_text, plan_allows
from push_agent.harness.schemas import Flag, InterviewKit
from push_agent.infrastructure.store_employer import posting_text


async def iv_start(run: FlowRun, state: Any) -> Any:
    flow = flow_of(state)
    if not plan_allows(run.plan_of(state), "PRO"):
        reply = (
            "면접 질문은 기업 Pro 요금제부터 만들 수 있어요. 요금제는 관리자가 바꿀 수 있어요."
        )
        emit({"token": reply})
        return _done(state, "cancelled", reply=reply)
    app_id = flow.get("application_id")
    found = (
        await run.store.latest_review(state.get("company_id"), app_id) if run.store and app_id else None
    )
    if found is None:
        return {"flow": {"name": "review", "step": "read", "application_id": app_id}}
    report = found["report"]
    report = json.loads(report) if isinstance(report, str) else report
    row = await run.store.application(app_id, state.get("company_id"))
    docs = await run.store.snapshots(app_id, state.get("company_id"))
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
        run.generate_for(state),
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
    await run.store.save_kit(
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
