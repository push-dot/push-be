"""Guides, saved results, pages and sources."""
from __future__ import annotations

import asyncio
import hashlib
import logging
import re
from collections.abc import Awaitable, Callable
from dataclasses import replace
from pathlib import Path
from typing import Any
from uuid import UUID

from app.config import site_writes_off
from app.framework.untrusted import page_text
from app.harness.approval import site_granted, site_host, user_supplied
from app.harness.evidence_loop.ledger import add_evidence, empty_notes
from app.harness.evidence_loop.stage import Task, run_stage
from app.harness.evidence_loop.subagent import Corpus, light_model, single_call
from app.harness.personal.document_tools import _document_lines
from app.harness.personal.prompt import apply_on_web_only
from app.harness.personal.tool_args import PageArgs, ReadGuideArgs, RecallResultArgs, SourcesArgs
from app.harness.source_text import read_source_text
from app.harness.tools import ToolContext
from app.harness.turn import _dictated, turn_model
from app.ingest.web_http import LeftSite
from app.ingest.web_page import fetch_page

_GUIDES = Path(__file__).resolve().parents[1] / "guides"
_APPLY_STEP = ("5. 지원하기 전에 list_applications로 지금 상태를 확인해요. "
               "지원은 apply_to_posting으로 하고 항상 사용자 승인을 받아요.")
_APPLY_STEP_WEB = ("5. 지원을 물으면 list_applications로 지금 상태를 확인해요. "
                   "apply_link로 공고 링크를 주고, 지원은 사용자가 웹에서 직접 해요.")
_APPLY_DOCUMENTS_SENTENCE = " 그 공고에 지원할 때는 공고용 사본을 document_ids로 넣어요."
GUIDE_TOOLS_LINE = re.compile(r"\A<!-- tools: ([^>]*) -->\n")


def guide_tools(text: str) -> frozenset[str]:
    """Write tools a guide declares on its first line."""
    match = GUIDE_TOOLS_LINE.match(text)
    if match is None:
        return frozenset()
    return frozenset(name.strip() for name in match.group(1).split(",") if name.strip())


async def _read_guide(ctx: ToolContext, args: ReadGuideArgs) -> dict[str, Any]:
    """A-29: long procedures live in guides/.

    A second read of the same text in one thread is a one-line reference.
    """
    if args.name == "site_apply" and site_writes_off():
        return {"error": "NOT_FOUND"}
    try:
        text = (_GUIDES / f"{args.name}.md").read_text(encoding="utf-8")
    except OSError:
        return {"error": "NOT_FOUND"}
    if args.name == "job_search" and apply_on_web_only():
        # apply_link only reads, so no tool is declared.
        text = GUIDE_TOOLS_LINE.sub("", text, count=1).replace(_APPLY_STEP, _APPLY_STEP_WEB)
    if args.name == "documents" and apply_on_web_only():
        text = text.replace(_APPLY_DOCUMENTS_SENTENCE, "")
    tools = sorted(guide_tools(text))
    text = GUIDE_TOOLS_LINE.sub("", text, count=1)
    digest = hashlib.sha256(text.encode("utf-8")).hexdigest()[:12]
    if (args.name, digest) in ctx.read_guides:
        return {
            "name": args.name,
            "reference": (
                f"이 대화에서 이미 {args.name} 안내서를 읽었어요. 앞서 읽은 순서를 따라요."
            ),
            "tools": tools,
            "hash": digest,
        }
    return {"name": args.name, "text": text, "tools": tools, "hash": digest}


async def _recall_result(ctx: ToolContext, args: RecallResultArgs) -> dict[str, Any]:
    """B-36: page the full result that shorten_tool_results replaced."""
    from app.harness.tool_results import recall_tool_result

    text = ctx.original_results.get(args.call_id)
    if text is not None:
        return {"call_id": args.call_id, **page_text(text, args.offset, args.limit)}
    found = recall_tool_result(args.call_id, args.offset, args.limit)
    if found is None:
        return {
            "error": "NOT_FOUND",
            "note": "줄이기 전 원문이 이 대화에 없어요. 읽기 도구를 다시 불러 주세요.",
        }
    return found


async def _read_page(ctx: ToolContext, args: PageArgs) -> dict[str, Any]:
    """A URL the user gave is followed wherever it leads, a short link included. A page read on
    an approval or a site grant stays on that host: a redirect elsewhere is a new decision for the
    model."""
    host = site_host(args.url)
    if ctx.supplied is not None:
        supplied = ctx.supplied
    else:
        supplied = await user_supplied(ctx.db, ctx.conversation_id, ctx.user_id, args.url)
    same_site = None if supplied else lambda hop: site_host(hop) == host
    try:
        page = await fetch_page(args.url, allow_hop=same_site)
    except LeftSite as left:
        return {"error": "REDIRECTED", "to": left.to}
    except Exception:
        await _mark_link_check(ctx, args.url, False)
        raise
    await _mark_link_check(ctx, args.url, True)
    result = {"url": page.url, "text": page.text}
    if reason := getattr(page, "reason", ""):
        result["reason"] = reason
    return result


async def _mark_link_check(ctx: ToolContext, url: str, ok: bool) -> None:
    """The only writer of a saved link's 마지막 확인. There is no link-check job."""
    await ctx.db.q().execute(
        "UPDATE user_links SET last_checked_at = now(), last_check_ok = $3 "
        "WHERE user_id = $1 AND url = $2 AND deleted_at IS NULL",
        UUID(ctx.user_id), url, ok)


_SOURCE_SECONDS = 20
_READ_SECONDS = 60
_SOURCE_CAP = 12000
_RAW_CAP = 4000
_FINDINGS_PER_SOURCE = 8
_READER = """너는 자료 하나만 읽는 하위 에이전트다.
brief.text는 brief.source에서 읽은 원문이다. brief.question에 답하는 데 필요한 내용만 이 원문에서 찾는다.
원문에 없는 내용은 쓰지 않는다. JSON 하나로 답한다:
{"findings": [{"quote": 원문에서 그대로 복사한 한 줄, "claim": 그 줄이 말하는 것 한 문장}]}
관련 내용이 없으면 빈 배열."""


async def _open_source(ctx: ToolContext, url: str) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    """(source, unread): a URL read_page would open without a card is read here; any other comes back
    as NEEDS_READ_PAGE, so the model calls read_page and the user sees the usual card."""
    try:
        PageArgs(url=url)
    except ValueError:
        return None, {"url": url, "error": "INVALID_URL"}
    supplied = await user_supplied(ctx.db, ctx.conversation_id, ctx.user_id, url)
    # A granted host is opened without a card when read_page would open it without one.
    if not supplied and (_dictated(url, ctx.exposure, "", True)
                         or not await site_granted(ctx.db, ctx.conversation_id, url)):
        return None, {"url": url, "error": "NEEDS_READ_PAGE"}
    page = await _read_page(replace(ctx, supplied=supplied), PageArgs(url=url))
    if "error" in page:
        return None, {"url": url, **page}
    return {"source": url, "text": str(page.get("text") or "")[:_SOURCE_CAP]}, None


async def _open_document(ctx: ToolContext, document_id: UUID) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    lines = await _document_lines(ctx, document_id)
    if lines is None:
        found = await read_source_text(ctx.db, ctx.user_id, document_id)
        if found is None:
            return None, {"documentId": str(document_id), "error": "NOT_FOUND"}
        if found.get("error"):
            return None, {"documentId": str(document_id), "error": found["error"]}
        return {
            "source": f"source:{document_id}",
            "text": str(found.get("text") or "")[:_SOURCE_CAP],
        }, None
    return {"source": f"document:{document_id}", "text": "\n".join(lines)[:_SOURCE_CAP]}, None


async def _timed_open(opening: Awaitable[tuple[dict[str, Any] | None, dict[str, Any] | None]], label: dict[str, Any]) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    try:
        async with asyncio.timeout(_SOURCE_SECONDS):
            return await opening
    except TimeoutError:
        return None, {**label, "error": "TIMEOUT"}
    except Exception as exc:
        logging.getLogger(__name__).warning("source not read: %s", type(exc).__name__)
        return None, {**label, "error": "TOOL_FAILED"}


async def _read_sources(ctx: ToolContext, args: SourcesArgs) -> dict[str, Any]:
    """Mechanical first: every source is opened at once. Then one light reader per source, all at once;
    code keeps a finding only when its quote is in that source. Raw text never reaches the main model,
    unless there is no light tier."""
    opened = await asyncio.gather(
        *(_timed_open(_open_source(ctx, url), {"url": url}) for url in dict.fromkeys(args.urls)),
        *(_timed_open(_open_document(ctx, doc), {"documentId": str(doc)})
          for doc in dict.fromkeys(args.document_ids)))
    sources = [source for source, _ in opened if source and source["text"].strip()]
    unread = [miss for _, miss in opened if miss]
    unread += [{"source": source["source"], "error": "EMPTY"}
               for source, _ in opened if source and not source["text"].strip()]
    light = light_model(turn_model.get())
    if light is None:
        return {"sources": [{**item, "text": item["text"][:_RAW_CAP]} for item in sources], "unread": unread}
    if not sources:
        return {"findings": [], "late": [], "unread": unread}

    def reader(item: dict[str, Any]) -> Callable[[], Awaitable[dict[str, Any]]]:
        return lambda: single_call(light, _READER, {"question": args.question, **item})

    tasks = [Task(f"source_{index}", reader(item), seconds=_READ_SECONDS) for index, item in enumerate(sources)]
    staged = await run_stage(tasks)
    # Ids are per call: nothing reads them after this result, so nothing is stored.
    notes = empty_notes()
    findings, late = [], []
    for task, item in zip(tasks, sources, strict=True):
        if task.name in staged["late"]:
            late.append(item["source"])
            continue
        if task.name in staged["failed"]:
            unread.append({"source": item["source"], "error": "READ_FAILED"})
            continue
        corpus = Corpus({item["source"]: item["text"]})
        found = staged["out"][task.name].get("findings") or []
        found = found if isinstance(found, list) else []
        for raw in [entry for entry in found if isinstance(entry, dict)][:_FINDINGS_PER_SOURCE]:
            quote, claim = str(raw.get("quote") or ""), str(raw.get("claim") or "")
            if not claim.strip() or not corpus.verified(item["source"], quote):
                continue
            evidence = add_evidence(notes, "source", item["source"], quote, claim, text=item["text"])
            findings.append({key: evidence[key] for key in ("id", "source", "claim", "quote")})
    return {"findings": findings, "late": late, "unread": unread}
