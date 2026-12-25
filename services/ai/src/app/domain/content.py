from __future__ import annotations

from typing import TYPE_CHECKING, Any, cast
from urllib.parse import urlparse

from app.domain.entities import Block
from app.domain.errors import validation, validation_field

if TYPE_CHECKING:
    from app.domain.services.document import ExcerptEntry

ALLOWED_NODE_TYPES = {"doc", "paragraph", "heading", "bulletList", "orderedList",
                      "listItem", "text"}
BLOCK_NODE_TYPES = {"paragraph", "heading", "listItem"}


def _validate_url(raw: str) -> None:
    u = urlparse(raw)
    if u.scheme not in ("http", "https"):
        raise validation("url must be http(s)")
    if u.username or u.password:
        raise validation("url must not contain credentials")
    if not u.hostname:
        raise validation("url must have a host")


def node_text(n: dict[str, Any]) -> str:
    out = [n.get("text") or ""]
    for c in n.get("content") or []:
        out.append(node_text(c))
    return "".join(out)


def _walk(n: dict[str, Any], extracted: dict[str, str], order: list[str]) -> None:
    t = n.get("type")
    if t not in ALLOWED_NODE_TYPES:
        raise validation_field("content", "unsupported node type " + str(t))
    for m in n.get("marks") or []:
        if m.get("type") != "link":
            raise validation_field("content", "unsupported mark type " + str(m.get("type")))
        href = (m.get("attrs") or {}).get("href")
        if not isinstance(href, str) or not href:
            raise validation_field("content", "link mark requires href")
        _validate_url(href)
    if t in BLOCK_NODE_TYPES:
        attrs = n.get("attrs")
        if not isinstance(attrs, dict) or not attrs.get("blockId"):
            raise validation_field(
                "content", f"block node of type {t} requires attrs.blockId")
        bid = attrs["blockId"]
        if bid in extracted:
            raise validation_field("content", "duplicate blockId " + str(bid))
        extracted[bid] = node_text(n)
        order.append(bid)
    for c in n.get("content") or []:
        _walk(c, extracted, order)


def validate_document_content(content: Any, blocks: list[Block]) -> None:
    if not isinstance(content, dict):
        raise validation("content must be valid TipTap JSON")
    if content.get("type") != "doc":
        raise validation_field("content", "root node must be doc")
    extracted: dict[str, str] = {}
    order: list[str] = []
    _walk(content, extracted, order)
    seen: set[str] = set()
    for b in blocks:
        if not b.id:
            raise validation_field("blocks", "block id is required")
        if b.id in seen:
            raise validation_field("blocks", "duplicate block id " + b.id)
        seen.add(b.id)
        if b.id not in extracted:
            raise validation_field(
                "blocks", "block " + b.id + " has no matching content node")
        if extracted[b.id] != b.text:
            raise validation_field(
                "blocks", "block " + b.id + " text does not match content node text")
    for bid in order:
        if bid not in seen:
            raise validation_field(
                "content", "content node " + bid + " has no matching block")


def code_point_slice(s: str, start: int, end: int) -> str | None:
    if start < 0 or end < 0 or start >= end:
        return None
    if end > len(s) or start >= len(s):
        return None
    return s[start:end]


def build_excerpt_content(entries: list[ExcerptEntry]) -> tuple[dict[str, Any], list[Block]]:
    nodes, blocks = [], []
    for i, e in enumerate(entries, 1):
        bid = f"block-{i}"
        nodes.append({"type": "paragraph", "attrs": {"blockId": bid},
                      "content": [{"type": "text", "text": e.text}]})
        blocks.append(Block(
            id=bid, text=e.text,
            evidence_refs=cast("Any", [{"evidenceId": e.evidence_id, "start": e.start, "end": e.end}]),
            claim_status="SUPPORTED"))
    return {"type": "doc", "content": nodes}, blocks

