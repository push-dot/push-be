"""What the person and the posting give."""
from __future__ import annotations

import json
from collections.abc import Iterable
from typing import TYPE_CHECKING, Any

from app.domain.posting_text import (
    posting_terms,
)
from app.harness.personal.resume.progress import (
    analyze_steps,
)
from app.harness.personal.resume.saved_posting import (
    save_posting,
)
from app.harness.personal.resume.subject import (
    github_links,
)

if TYPE_CHECKING:
    from app.db import DB

_JOB_KEYS = ("requirements", "required", "preferred", "keywords")
_POSTING_CAP = 6000


def _job_terms(analysis: dict[str, Any]) -> list[Any]:
    jobs = analysis.get("jobs") if isinstance(analysis, dict) else None
    nodes: list[Any]
    if isinstance(jobs, dict):
        nodes = [jobs]
    elif isinstance(jobs, list):
        nodes = jobs
    else:
        nodes = []
    terms = []
    for node in nodes:
        if not isinstance(node, dict):
            continue
        for key in _JOB_KEYS:
            value = node.get(key)
            if isinstance(value, list):
                terms.extend(value)
    return terms


def _jobs_node(analysis: dict[str, Any]) -> dict[str, Any]:
    jobs = analysis.get("jobs") if isinstance(analysis, dict) else None
    if isinstance(jobs, list):
        jobs = next((item for item in jobs if isinstance(item, dict)), {})
    return jobs if isinstance(jobs, dict) else {}


def _read_error(analysis: dict[str, Any]) -> str:
    reason = _jobs_node(analysis).get("read_error")
    return reason.strip() if isinstance(reason, str) else ""


_JOB_FIELDS = (
    "company", "title", "required", "requirements", "preferred", "keywords", "read_error",
)


def _job_nodes(output: dict[str, Any]) -> list[dict[str, Any]]:
    """Every posting shape the analyze model has returned, as a flat list of dicts."""
    for key in ("jobs", "job", "posting"):
        value = output.get(key)
        if isinstance(value, dict) and isinstance(value.get("postings"), list):
            value = value["postings"]
        elif (
            isinstance(value, dict)
            and value
            and not any(field in value for field in _JOB_FIELDS)
            and all(isinstance(item, dict) for item in value.values())
        ):
            value = list(value.values())
        nodes = [value] if isinstance(value, dict) else value if isinstance(value, list) else []
        nodes = [node for node in nodes if isinstance(node, dict)]
        if nodes:
            return nodes
    return []


def _term(item: object) -> str:
    if isinstance(item, dict):
        item = next((value for value in item.values() if isinstance(value, str)), "")
    return str(item).strip() if isinstance(item, (str, int, float)) else ""


def _unique(items: Iterable[object]) -> list[str]:
    return list(dict.fromkeys(term for term in map(_term, items) if term))


def _gathered(nodes: list[dict[str, Any]], *keys: str) -> list[str]:
    return _unique(
        item
        for node in nodes
        for key in keys
        if isinstance(node.get(key), list)
        for item in node[key]
    )


def _posting_page_text(inputs: dict[str, Any]) -> str:
    pages: Any = inputs.get("pages") if isinstance(inputs.get("pages"), dict) else {}
    posting: Any = inputs.get("posting") if isinstance(inputs.get("posting"), dict) else {}
    chunks = [posting.get("description")] + [
        body for url, body in pages.items() if "github.com" not in str(url).lower()
    ]
    return "\n".join(chunk for chunk in chunks if isinstance(chunk, str) and chunk.strip())


def normalize_analysis(inputs: dict[str, Any], output: dict[str, Any]) -> dict[str, Any]:
    """One canonical `jobs` dict, filled from the posting we already hold when the model left
    the terms out, so a readable page never asks for the posting again."""
    bag = inputs if isinstance(inputs, dict) else {}
    nodes = _job_nodes(output)
    required = _gathered(nodes, "requirements", "required")
    preferred = _gathered(nodes, "preferred")
    keywords = _gathered(nodes, "keywords")
    posting: Any = bag.get("posting") if isinstance(bag.get("posting"), dict) else {}
    if not (required or preferred or keywords):
        if posting.get("requirements") or posting.get("preferred"):
            required = _gathered([posting], "requirements")
            preferred = _gathered([posting], "preferred")
        else:
            found = posting_terms(_posting_page_text(bag))
            required, preferred = found["required"], found["preferred"]
    if not (nodes or required or preferred):
        return output
    job = {key: value for key, value in dict(nodes[0] if nodes else {}).items()
           if key not in ("requirements", "postings")}
    for key in ("company", "title"):
        if not job.get(key) and posting.get(key):
            job[key] = posting[key]
    job.update(required=required, preferred=preferred, keywords=keywords)
    if required or preferred or keywords:
        job.pop("read_error", None)
    rest = {key: value for key, value in output.items() if key not in ("job", "posting")}
    return {**rest, "jobs": job}


def posting_unreadable(inputs: dict[str, Any] | None, analysis: dict[str, Any] | None) -> bool:
    found = analysis if isinstance(analysis, dict) else {}
    bag = inputs if isinstance(inputs, dict) else {}
    steps, added = analyze_steps(bag, found)
    if not any(key == "posting" for key, _label in steps) or "posting" in added:
        return False
    if found.get("posting_read") is False:
        return True
    if _read_error(found) and not _job_terms(found):
        return True
    return not _job_terms(found)


def _page_text(inputs: object) -> str:
    pages = inputs.get("pages") if isinstance(inputs, dict) else None
    if isinstance(pages, dict):
        chunks = list(pages.values())
    elif isinstance(pages, list):
        chunks = pages
    else:
        return ""
    return "\n".join(chunk.strip() for chunk in chunks if isinstance(chunk, str) and chunk.strip())


def _posting(state: Any) -> tuple[list[Any], str]:
    analysis = state.get("analysis") if isinstance(state.get("analysis"), dict) else {}
    jobs = analysis.get("jobs")
    blob = json.dumps(jobs if jobs else analysis, ensure_ascii=False)
    pages = _page_text(state.get("inputs") if isinstance(state.get("inputs"), dict) else {})
    text = f"{blob}\n{pages}" if pages else blob
    return _job_terms(analysis), text[:_POSTING_CAP]


def _fit_posting(state: Any) -> dict[str, Any]:
    """The terms every fit score of one posting reads, so boost rounds compare like with like."""
    inputs = state.get("inputs") if isinstance(state.get("inputs"), dict) else {}
    if isinstance(inputs.get("fit_posting"), dict):
        return inputs["fit_posting"]
    analysis = state.get("analysis") if isinstance(state.get("analysis"), dict) else {}
    nodes = _job_nodes(analysis)
    return {
        "required": _gathered(nodes, "requirements", "required"),
        "preferred": _gathered(nodes, "preferred"),
        "keywords": _gathered(nodes, "keywords"),
    }


def _has_posting(state: Any) -> bool:
    """A job posting is attached: a bookmark, a pasted/read posting, or frozen fit terms."""
    inputs = state.get("inputs") if isinstance(state.get("inputs"), dict) else {}
    if any(inputs.get(key) for key in ("postingId", "posting", "requirements")):
        return True
    pages: Any = inputs.get("pages") if isinstance(inputs.get("pages"), dict) else {}
    if any("github.com" not in str(url).lower() for url in pages):
        return True
    return any(_fit_posting(state).values())


_PASTED_POSTING = "붙여넣은 공고"
_PASTED_MIN_CHARS = 80


def _pasted_material(phase: str, text: str) -> bool:
    """The intake gate collects material; elsewhere a long or multi-line answer is a paste."""
    return phase == "intake" or "\n" in text or len(text) >= _PASTED_MIN_CHARS


def merge_inputs(inputs: dict[str, Any], extra: dict[str, Any]) -> dict[str, Any]:
    merged = dict(inputs)
    merged["pages"] = {**(inputs.get("pages") or {}), **(extra.get("pages") or {})}
    attachments = list(inputs.get("attachments") or [])
    for item in extra.get("attachments") or []:
        if item not in attachments:
            attachments.append(item)
    merged["attachments"] = attachments
    github = [*github_links(inputs.get("github")), *github_links(extra.get("github"))]
    if github:
        merged["github"] = list(dict.fromkeys(github))
    links = [*(inputs.get("links") or []), *(extra.get("links") or [])]
    if links:
        merged["links"] = list(dict.fromkeys(links))
    for key in ("documentId", "postingId"):
        if extra.get(key):
            merged[key] = str(extra[key])
    # Material the user pasted in the conversation is a resume source, not a job page.
    for key in ("document", "markdown", "text"):
        value = extra.get(key)
        if isinstance(value, str) and value.strip():
            merged[key] = value
    if isinstance(extra.get("posting"), dict):
        merged["posting"] = extra["posting"]
    # A new posting or page re-freezes the fit terms on the next analyze.
    if any(extra.get(key) for key in ("pages", "posting", "postingId")):
        merged.pop("fit_posting", None)
    if extra.get("document_language"):
        merged["document_language"] = extra["document_language"]
    return merged


def _readable_posting_page(inputs: dict[str, Any]) -> bool:
    """Whether inputs.pages holds a posting page that was actually read.

    The reader signal behind posting_unreadable is that requirements came out of the page.
    Apply the same test to the prefetched text: an empty fetch or a JS shell yields none, so
    intake must still ask for the posting.
    """
    pages: Any = inputs.get("pages") if isinstance(inputs.get("pages"), dict) else {}
    text = "\n".join(
        body
        for url, body in pages.items()
        if "github.com" not in str(url).lower() and isinstance(body, str) and body.strip()
    )
    if not text:
        return False
    terms = posting_terms(text)
    return bool(terms["required"] or terms["preferred"])


async def _remember_pasted_posting(db: DB | None, user_id: Any, state: object, text: object) -> str | None:
    """The stage-one reader saves URL pages; this saves a posting the user pasted as text."""
    pasted = str(text or "").strip()
    bag = state if isinstance(state, dict) else {}
    inputs: Any = bag.get("inputs") if isinstance(bag.get("inputs"), dict) else {}
    if not pasted or inputs.get("postingId"):
        return None
    analysis: Any = bag.get("analysis") if isinstance(bag.get("analysis"), dict) else {}
    jobs: Any = analysis.get("jobs") if isinstance(analysis.get("jobs"), dict) else {}
    title = str(jobs.get("title") or "").strip()
    if not title:
        title = next((line.strip() for line in pasted.splitlines() if line.strip()), "")
    body = {
        "company": str(jobs.get("company") or "").strip() or title,
        "title": title,
        "required": jobs.get("required") or [],
        "preferred": jobs.get("preferred") or [],
        "keywords": jobs.get("keywords") or [],
    }
    return await save_posting(db, str(user_id or ""), {_PASTED_POSTING: pasted}, body)
