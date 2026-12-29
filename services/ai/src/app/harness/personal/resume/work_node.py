"""The node that does the work of a phase."""
from __future__ import annotations

import time
from typing import Any

from app.harness.evidence_loop.budget import (
    budget_for,
)
from app.harness.personal.resume.closing import (
    _PHASE_DONE,
    _PROFILE_STEPS,
    _done,
    _file_result,
    _file_steps,
    _left_out_lines,
    _profile_result,
    _reply,
    present_message,
)
from app.harness.personal.resume.drafts import (
    draft_text,
)
from app.harness.personal.resume.file_names import (
    edited_pdf_name,
    resume_source,
)
from app.harness.personal.resume.gates import (
    _targets,
)
from app.harness.personal.resume.phase_model import (
    _context,
    _draft_bodies,
    _output,
    _store_output,
)
from app.harness.personal.resume.posting_input import (
    normalize_analysis,
    posting_unreadable,
)
from app.harness.personal.resume.profile_document import (
    profile_card_names,
    resolve_uploaded_source,
    save_edited_file,
    save_profile_document,
)
from app.harness.personal.resume.progress import analyze_steps, think_event, todo_event
from app.harness.personal.resume.progress_closing import (
    blueprints_text,
    craft_text,
    evidence_kinds,
    paper_kind,
    strategy_line,
    strategy_plan,
    verify_text,
)
from app.harness.personal.resume.run import (
    ResumeRun,
    current_of,
)
from app.harness.personal.resume.run_helpers import (
    _emit_papers,
    explore,
    reviewed_strategy,
    user_plan,
    verified_craft,
)
from app.harness.personal.resume.state import (
    ResumeGraphState,
)
from app.harness.personal.resume.workspace import (
    load_notes,
)
from app.harness.reply_lang import (
    turn_lang,
)
from app.harness.status import (
    SAVE_DOCUMENT,
    running_job,
    working,
)
from app.harness.tools import (
    emit,
)
from app.harness.turn import (
    turn_model,
)


def _todo(steps: tuple[str, ...]) -> dict[str, Any]:
    return {
        "type": "todo",
        "items": [
            {"id": str(index + 1), "text": text, "state": "done"}
            for index, text in enumerate(steps)
        ],
    }


_THINK_PHASES = {"analyze", "strategy", "craft", "review", "blueprints"}


async def work_node(run: ResumeRun, phase: str, state: ResumeGraphState) -> dict[str, Any]:
    current = {**current_of(state), "phase": phase}
    stamped: dict[str, Any] = {}
    if phase in {"publish", "present"}:
        stamped = await resolve_uploaded_source(run.db, current)
        if stamped:
            current = {**current, **stamped}
    if phase == "analyze":
        emit(todo_event("analyze", analyze_steps(current.get("inputs") or {})[0], 0))
    chat = turn_model.get() or run.model
    started = time.monotonic()
    if phase == "analyze" and chat is not None:
        output = await explore(run, chat, current)
    elif phase == "present":
        # The closing message is built by code (present_message); no model call for it.
        output = {"message": _PHASE_DONE["present"]}
    else:
        output = await _output(chat, phase, current, _context(run.db, current))
    findings: list[dict[str, Any]] = []
    if phase in {"craft", "publish"} and chat is not None:
        output, findings = await verified_craft(run, chat, current, output, phase)
    if phase == "strategy" and chat is not None:
        output = await reviewed_strategy(run, chat, current, output)
    if chat is not None and phase in _THINK_PHASES:
        emit(think_event(phase, time.monotonic() - started))
    if phase == "analyze":
        output = normalize_analysis(current.get("inputs") or {}, output)
    stored = await _store_output(run.db, current, phase, output)
    # Set on `current` by resume_source_for while this phase read its sources.
    for key in ("attachment_left_out", "evidence_left_out"):
        if key in current:
            stored[key] = current[key]
    if phase == "publish" and _draft_bodies(output):
        # The final body replaces the draft's findings: the closing message lists its own.
        stored["drafts"] = {**(current.get("drafts") or {}), "verify_left": findings}
    kinds = evidence_kinds(await load_notes(_context(run.db, current)))
    if phase == "strategy" and output.get("valid") is not False:
        plan = strategy_plan(output, kinds, turn_lang.get())
        if plan is not None:
            emit(strategy_line(plan))
            emit(plan)
    if phase == "craft":
        await _emit_papers(run.db, current, stored)
        view = {**current, **stored}
        doc_id = await save_profile_document(view)
        stored["profile_unsaved"] = bool(view.get("profile_unsaved"))
        if doc_id:
            stored["profile_document_id"] = doc_id
    saved_to = ""
    if phase == "present":
        view = {**current, **stored}
        drafted = bool(draft_text(view.get("drafts")))
        known = str(view.get("profile_document_id") or "")
        if resume_source(view) == "external" and drafted:
            working(SAVE_DOCUMENT)
            display_name, _headline = await profile_card_names(run.db, view)
            saved = await save_edited_file(run.db, view, edited_pdf_name(view, display_name))
            if saved.get("documentId"):
                stored["profile_document_id"] = saved["documentId"]
            stored["source_saved"] = bool(saved.get("stored"))
            saved_to = str(saved.get("fileName") or "") if saved.get("stored") else ""
            emit(_todo(_file_steps(view)))
            emit({**_file_result(saved, view), **_done(view, "external", kinds)})
        elif resume_source(view) != "external" and (drafted or known):
            doc_id = known
            if drafted:
                working(SAVE_DOCUMENT)
                emit({"token": "Push 프로필에 저장하는 중…"})
                doc_id = await save_profile_document(view) or known
                stored["profile_unsaved"] = bool(view.get("profile_unsaved"))
            if doc_id:
                stored["profile_document_id"] = doc_id
            if view.get("profile_unsaved"):
                doc_id = ""
            if doc_id:
                saved_to = "Push 프로필에 저장"
            name, headline = await profile_card_names(run.db, view)
            emit(_todo(_PROFILE_STEPS))
            card = _profile_result(doc_id, name, headline, view)
            emit({**card, **_done(view, "profile", kinds)})
    reply = _reply(phase, output, kinds)
    if phase == "craft":
        changes = (stored.get("drafts") or {}).get("changes")
        reply = craft_text(
            int(current.get("draft_version") or 1),
            [str(item) for item in changes] if isinstance(changes, list) else [],
            "" if stored.get("profile_unsaved")
            else str(stored.get("profile_document_id")
                     or current.get("profile_document_id") or ""),
            kind=paper_kind(_targets(current)[0]),
            kinds=kinds,
        ) or reply
        left = verify_text(findings, _left_out_lines(current))
        if left:
            reply = f"{reply}\n\n{left}"
    if phase == "blueprints":
        reply = blueprints_text(output) or reply
    if phase == "present":
        view = {**current, **stored}
        notes = await load_notes(_context(run.db, view))
        extras = budget_for(await user_plan(run, view)).extras
        reply = present_message(view, notes, extras=extras, saved=saved_to) or reply
    # An unreadable posting gets one answer, from the read_failed notice that follows.
    if phase == "analyze" and posting_unreadable(current.get("inputs") or {}, output):
        stored = {**stored, "retry": False}
    else:
        emit({"token": reply})
        stored = {**stored, "reply": reply, "reply_job": running_job(), "retry": False}
    if stamped.get("inputs"):
        stored["inputs"] = stamped["inputs"]
    retries = int((current.get("strategy") or {}).get("retries") or 0)
    if phase == "strategy" and output.get("valid") is False and retries < 2:
        stored["strategy"] = {**stored["strategy"], "retries": retries + 1}
        return {**stored, "phase": "strategy", "status": "active", "retry": True}
    return stored
