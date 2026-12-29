"""The steps of a run that more than one node takes."""
from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import Awaitable, Callable, Mapping
from typing import TYPE_CHECKING, Any
from uuid import (
    UUID,
)

from app.domain.posting_text import (
    posting_terms,
)
from app.harness.evidence_loop.ask import (
    ask_once,
    ask_options,
    ask_title,
)
from app.harness.evidence_loop.budget import (
    budget_for,
)
from app.harness.evidence_loop.review import (
    run_reviewers,
)
from app.harness.evidence_loop.subagent import (
    mid_model,
)
from app.harness.evidence_loop.verify import (
    confirm_mismatches,
    finding,
    fix_once,
    label_only,
)
from app.harness.personal.resume.drafts import (
    draft_text,
    plain_hints,
)
from app.harness.personal.resume.explore import (
    prefetch,
    run_explore,
)
from app.harness.personal.resume.gates import (
    _strategy_items,
    _targets,
    strategy_asks,
)
from app.harness.personal.resume.github_agent import (
    github_agent,
)
from app.harness.personal.resume.phase_instructions import (
    _REVIEWERS,
    phase_instructions,
)
from app.harness.personal.resume.phase_model import (
    _READ_TOOLS,
    _context,
    _draft_bodies,
    _output,
    _phase_context,
    resume_text_for,
    target_body,
)
from app.harness.personal.resume.posting_input import (
    _job_terms,
)
from app.harness.personal.resume.profile_document import (
    profile_card_names,
)
from app.harness.personal.resume.progress_closing import paper_event
from app.harness.personal.resume.run import (
    ResumeRun,
)
from app.harness.personal.resume.saved_posting import (
    save_posting,
)
from app.harness.personal.resume.source_agents import (
    fact_check_agent,
    stage_one,
)
from app.harness.personal.resume.subagent import (
    light_model,
)
from app.harness.personal.resume.tools import (
    _github_targets,
    _repo_target,
    save_artifact,
)
from app.harness.personal.resume.verify import (
    verify_draft,
)
from app.harness.personal.resume.workspace import (
    ledger_text,
    load_notes,
    save_notes,
)
from app.harness.tools import (
    ToolContext,
    emit,
)
from app.jsonutil import (
    to_jsonable,
)

if TYPE_CHECKING:
    from app.db import DB


def _fit_user(state: Mapping[str, Any]) -> UUID | None:
    raw = state.get("user_id")
    if not raw:
        return None
    try:
        return UUID(str(raw))
    except (TypeError, ValueError):
        return None


async def _soft(run: Awaitable[Any], fallback: Any) -> Any:
    """A subagent that fails leaves its part out; the flow goes on."""
    try:
        return await run
    except Exception:
        logging.getLogger(__name__).warning("subagent failed", exc_info=True)
        return fallback


# The explore loop reads attachments itself and leaves scoring to classify_scenario.
_EXPLORE_TOOLS = [tool for name, tool in _READ_TOOLS.items() if name not in {"parse_attachment", "compute_fit"}]


def _strategy_usable(output: dict[str, Any]) -> bool:
    return output.get("valid") is not False and bool(_strategy_items(output))


def _user_words(state: dict[str, Any], notes: Mapping[str, Any]) -> list[str]:
    """What the user said in this flow: steering messages and gate answers typed in."""
    inputs: Any = state.get("inputs") if isinstance(state.get("inputs"), dict) else {}
    said = [*(inputs.get("steer") or []), inputs.get("gate_text") or "", *(notes.get("steer") or [])]
    return list(dict.fromkeys(str(item) for item in said if str(item).strip()))


async def _emit_papers(db: DB | None, state: dict[str, Any], stored: dict[str, Any]) -> None:
    version = int(state.get("draft_version") or 1)
    drafts: Any = stored.get("drafts") if isinstance(stored.get("drafts"), dict) else {}
    markdown = draft_text(drafts)
    if not isinstance(markdown, str) or not markdown.strip():
        return
    name, headline = await profile_card_names(db, state)
    fallback = " · ".join(part for part in (name, headline) if part)
    for target in _targets(state):
        event = paper_event(target, version, target_body(state, drafts, target, markdown), fallback)
        if event is not None:
            emit(event)


async def user_plan(run: ResumeRun, state: Mapping[str, Any]) -> str:
    from app.infrastructure.posting_fit_cache import read_plan

    return await read_plan(None if run.db is None else run.db.q(), _fit_user(state)) or ""


async def explore(run: ResumeRun, chat: Any, current: dict[str, Any]) -> dict[str, Any]:
    ctx = _context(run.db, current)
    terms: list[str] = _job_terms(current.get("analysis") or {}) if isinstance(current.get("analysis"), dict) else []
    if not terms:
        posted = posting_terms(" ".join(str(text) for text in ((current.get("inputs") or {}).get("pages") or {}).values()))
        terms = list(dict.fromkeys([*posted["required"], *posted["preferred"]]))

    async def agent(repo: str, focus: str) -> dict[str, Any]:
        target = await _repo_target(ctx, repo)
        if isinstance(target, dict):
            return target
        owner, name = target
        # Only an account link names the user: a repo link's owner may be an organisation.
        targets = await _github_targets(ctx)
        logins = list(dict.fromkeys(item for item, linked in targets if linked is None))
        found = await github_agent(light_model(chat) or chat, owner, name, logins=logins, emit=emit,
                                   focus=focus or ", ".join(terms[:15]))
        if "error" not in found:
            await save_artifact(ctx, f"01_github_{owner}_{name}.json",
                                json.dumps(found, ensure_ascii=False))
        return found

    pages = {str(url): str(text) for url, text in ((current.get("inputs") or {}).get("pages") or {}).items()}

    async def search(company: str, focus: str) -> str:
        from app.harness.binding import bound_services

        svc = bound_services.get()
        gate = getattr(svc, "ai", None) if svc is not None else None
        if gate is None or not hasattr(gate, "company_research"):
            return ""
        try:
            user_id = UUID(ctx.user_id)
        except ValueError:
            user_id = None
        from app.harness.reply_lang import turn_lang

        posting = "\n\n".join(pages.values())
        language = "영어" if turn_lang.get() == "en" else "한국어"
        return await gate.company_research(company, context=f"{posting}\n\n조사 초점: {focus}",
                                           user_id=user_id, job_id=ctx.usage_job_id or None,
                                           language=language)

    async def stage(documents: list[dict[str, Any]], only: list[str]) -> dict[str, Any]:
        light = light_model(chat)
        if light is None:
            return {}

        async def save(name: str, body: dict[str, Any]) -> None:
            await save_artifact(ctx, name, json.dumps(body, ensure_ascii=False))
            posting_id = (current.get("inputs") or {}).get("postingId")
            if name == "01_agent_posting.json" and not posting_id:
                await save_posting(ctx.db, ctx.user_id, pages, body)

        return await stage_one(light, pages=pages, documents=documents, search=search, emit=emit, save=save,
                               only=only)

    turn = getattr(chat, "turn", None)
    turn = turn if isinstance(turn, dict) else {}

    def main_tokens() -> int:
        return int(((turn.get("tiers") or {}).get("main") or {}).get("in") or 0)

    spent = main_tokens()
    return await run_explore(
        chat, current, ctx,
        budget=budget_for(await user_plan(run, current)),
        # Only what this explore loop reads counts against its input-token budget: its subagents
        # run on other tiers.
        used_tokens=lambda: main_tokens() - spent,
        system=phase_instructions("analyze", current),
        context=await _phase_context("analyze", current, ctx),
        tools=_EXPLORE_TOOLS,
        agent=agent,
        read_attachment=attachment_reader(run, ctx),
        stage=stage,
    )


def attachment_reader(run: ResumeRun, ctx: ToolContext) -> Callable[[str], Awaitable[dict[str, Any]]]:
    async def read(attachment_id: str) -> dict[str, Any]:
        spec = _READ_TOOLS["parse_attachment"]
        args = spec.args_model.model_validate({"attachment_id": attachment_id})
        result: dict[str, Any] = to_jsonable(await spec.run(ctx, args))
        return result

    return read


async def user_sources(run: ResumeRun, current: dict[str, Any], ctx: ToolContext, notes: Mapping[str, Any]) -> str:
    """Everything the user gave this flow: the resume source, every attachment, what they
    typed. The job posting page is not resume evidence, so a true fact from it reads as made up."""
    early = await prefetch(current, read=attachment_reader(run, ctx))
    parts = [
        await resume_text(run, current),
        *(item["text"] for item in early["attachments"]),
        *_user_words(current, notes),
    ]
    return "\n\n".join(part for part in parts if part.strip())


async def _drop_supported(chat: Any, findings: list[dict[str, Any]], sources: str) -> list[dict[str, Any]]:
    """Headings and empty labels are not claims. A second look drops a fact it can quote."""
    facts = [item for item in findings if item.get("rule") == "fact_mismatch"]
    stayed: set[str] | None = None
    if facts and light_model(chat) is not None:
        stayed = set(await confirm_mismatches(
            mid_model(chat), [str(item.get("detail") or "") for item in facts], sources))
    kept: list[dict[str, Any]] = []
    for item in findings:
        if item.get("rule") != "fact_mismatch":
            kept.append(item)
            continue
        detail = str(item.get("detail") or "")
        if label_only(detail):
            continue
        if stayed is not None and detail not in stayed:
            continue
        kept.append(item)
    return kept


async def verified_craft(run: ResumeRun, chat: Any, current: dict[str, Any], output: dict[str, Any],
                         phase: str = "craft") -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Every document body a phase writes (craft, each boost, publish) passes the same checks;
    one redo, then what is left goes to `verify_left` for the closing message."""
    ctx = _context(run.db, current)
    notes = await load_notes(ctx)

    async def check(result: dict[str, Any]) -> list[dict[str, Any]]:
        bodies = _draft_bodies(result)
        if not bodies:
            return []
        used = [str(item) for item in result.get("used_evidence") or []
                if isinstance(item, str)]
        found = verify_draft("\n\n".join(bodies), used, notes, resume_text=source_text)
        light = light_model(chat)
        if light is None:
            return found
        sources = f"{source_text}\n\n{ledger_text(notes)}"
        checked = await asyncio.gather(
            *(fact_check_agent(light, body, sources, emit) for body in bodies),
            return_exceptions=True)
        failed = [item for item in checked if isinstance(item, BaseException)]
        if failed:
            logging.getLogger(__name__).warning("fact check failed: %s", failed[0])
            # Not checked is not "nothing found": the user is told; no redo for it.
            found.append(finding("P1", "fact_unchecked", "사실 대조를 끝내지 못했어요"))
        return found + [{"level": "P0", "rule": "fact_mismatch", "detail": item["sentence"]}
                        for items in checked if isinstance(items, list) for item in items]

    async def redo(findings: list[dict[str, Any]]) -> dict[str, Any]:
        return await _output(chat, phase, {**current, "verify_feedback": findings}, ctx)

    source_text = await user_sources(run, current, ctx, notes)
    output, findings = await fix_once(
        output, check, redo, lambda result: bool(str(result.get("markdown") or "").strip()))
    findings = await _drop_supported(chat, findings, f"{source_text}\n\n{ledger_text(notes)}")
    cleaned = dict(output)
    if isinstance(cleaned.get("markdown"), str):
        cleaned["markdown"] = plain_hints(cleaned["markdown"])
    documents = cleaned.get("documents")
    if isinstance(documents, dict):
        cleaned["documents"] = {
            key: plain_hints(value) if isinstance(value, str) else value
            for key, value in documents.items()
        }
    return {**cleaned, "verify_left": findings}, findings


async def reviewed_strategy(run: ResumeRun, chat: Any, current: dict[str, Any], output: dict[str, Any]) -> dict[str, Any]:
    """Reviewers object, the main model redoes the strategy once, then the ask policy runs."""
    ctx = _context(run.db, current)
    notes = await load_notes(ctx)
    said = _user_words(current, notes)
    count = budget_for(await user_plan(run, current)).reviewers if _strategy_usable(output) else 0
    if count:
        analysis: Any = current.get("analysis") if isinstance(current.get("analysis"), dict) else {}
        subject = {"items": _strategy_items(output), "posting": analysis.get("jobs") or {},
                   "ledger": ledger_text(notes), "steer": said}
        reviewed = await _soft(run_reviewers(mid_model(chat), list(_REVIEWERS[:count]), subject, emit), {})
        objections = reviewed.get("objections") or []
        if objections:
            redo = await _output(chat, "strategy", {**current, "review_objections": objections}, ctx)
            # An invalid redo leaves the first strategy in place.
            if _strategy_usable(redo):
                output = redo
    if output.get("valid") is False:
        return output
    items = strategy_asks(output, said)
    if items and ask_once(notes):
        notes["ask"] = {"question": ask_title(items), "options": [option["label"] for option in ask_options()]}
        await save_notes(ctx, notes)
    else:
        items = []
    return {**output, "ask_items": items}


async def resume_text(run: ResumeRun, state: dict[str, Any]) -> str:
    return await resume_text_for(run.db, state, ctx=_context(run.db, state))


async def save_named(run: ResumeRun, state: Mapping[str, Any], name: str, payload: dict[str, Any] | list[Any]) -> str:
    body = json.dumps(payload, ensure_ascii=False)
    return await save_artifact(_context(run.db, state), name, body)
