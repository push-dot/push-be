"""The largest card the server sends: components, items of one list, depth and bytes.

A long list is cut and says how many are missing. A card that is still too large becomes plain text.
Buttons and the ids they send are never cut. Only what is drawn changes, never what is stored.
"""

from __future__ import annotations

import json
from collections.abc import Callable, Iterator
from typing import Any

from app.domain.ui_text import Verbatim, english, english_text
from app.framework.log_event import CARD_CUT, log_event

# Each is at least three times the largest real card (bytes: a site form approval of 183 KB).
MAX_COMPONENTS = 200
MAX_ITEMS = 200
MAX_DEPTH = 32
MAX_BYTES = 600_000
_ENVELOPE_BYTES = 1_000
_TEXT_CHARS = 2_000
_NOTE_CHARS = 100
_PIECE_CHARS = 500
_LABEL_CHARS = 200
MORE = "외 {n}개 생략"
HIDDEN_FIELDS = "{n}개 항목은 여기에 보이지 않아요."
HIDDEN_LINES = "{n}줄은 여기에 보이지 않아요."

Part = dict[str, Any]
Card = tuple[list[Part], Part]

_MARKERS: dict[tuple[str, str], Callable[[str], Any]] = {
    ("PushPlan", "rows"): lambda said: {"tag": "", "tone": "accent", "label": said, "note": ""},
    ("PushPlan", "keywords"): str,
    ("PushDocument", "lines"): str,
    ("PushDiff", "lines"): lambda said: {"sign": "", "text": said},
    ("PushFit", "missing"): str,
    ("PushFit", "rounds"): str,
}


def drawn(kind: str, built: Card, lang: object) -> Card:
    # The limit comes first, so a huge card is never translated whole.
    components, data = limit(kind, built, lang)
    return (english(components), english(data)) if lang == "en" else (components, data)


def limit(kind: str, built: Card, lang: object) -> Card:
    components, data = built
    counts = _counts(components, data)
    over = _over(counts)
    if not over:
        return built
    fields: dict[str, Any] = {"kind": kind, "limit": ",".join(over), **counts}
    log_event(CARD_CUT, **fields)
    cut, cut_data, hidden, noun = _cut(components, data, lang)
    if kind == "approval" and hidden:
        cut = _noted(cut, _said(noun, hidden, lang))
    if not _over(_counts(cut, cut_data)):
        return cut, cut_data
    return _as_text(kind, components, data, lang)


def _longest_and_depth(value: object) -> tuple[int, int]:
    if not isinstance(value, (dict, list)):
        return 0, 0
    longest, depth = len(value) if isinstance(value, list) else 0, 0
    for item in value.values() if isinstance(value, dict) else value:
        inner_longest, inner_depth = _longest_and_depth(item)
        longest, depth = max(longest, inner_longest), max(depth, inner_depth)
    return longest, depth + 1


def _counts(components: list[Part], data: Part) -> dict[str, int]:
    wire = {
        "messages": [
            {"updateComponents": {"components": components}},
            {"updateDataModel": {"value": data}},
        ]
    }
    text = json.dumps(wire, ensure_ascii=False, default=lambda bind: {"@path": bind.path})
    longest, depth = _longest_and_depth(wire)
    return {
        "components": len(components),
        "longest": longest,
        "depth": depth,
        "bytes": len(text.encode("utf-8", "replace")) + _ENVELOPE_BYTES,
    }


def _over(counts: dict[str, int]) -> list[str]:
    most = {
        "components": MAX_COMPONENTS,
        "longest": MAX_ITEMS,
        "depth": MAX_DEPTH,
        "bytes": MAX_BYTES,
    }
    return [name for name, value in counts.items() if value > most[name]]


def _said(template: str, count: int, lang: object) -> str:
    text = template.replace("{n}", str(count))
    return Verbatim(english_text(text) if lang == "en" else text)


def _short(items: list[Any], marker: Callable[[str], Any], lang: object) -> tuple[list[Any], int]:
    if len(items) <= MAX_ITEMS:
        return items, 0
    hidden = len(items) - MAX_ITEMS + 1
    return [*items[: MAX_ITEMS - 1], marker(_said(MORE, hidden, lang))], hidden


def _cut(components: list[Part], data: Part, lang: object) -> tuple[list[Part], Part, int, str]:
    out: list[Part] = []
    hidden, noun = 0, HIDDEN_FIELDS
    for original in components:
        component = dict(original)
        for (name, key), marker in _MARKERS.items():
            if component["component"] == name and key in component:
                component[key], dropped = _short(component[key], marker, lang)
                if name == "PushDiff" and dropped:
                    hidden, noun = hidden + dropped, HIDDEN_LINES
        if component["component"] == "PushChoice":
            component["questions"] = [_cut_question(q, lang) for q in component["questions"]]
        out.append(component)
    out, dropped = _cut_rows(out, lang)
    cut_data = dict(data)
    if "items" in cut_data:
        cut_data["items"], _ = _short(
            cut_data["items"], lambda said: {"text": said, "state": "waiting"}, lang
        )
    if "selected" in cut_data:
        cut_data["selected"] = {k: ids[:MAX_ITEMS] for k, ids in cut_data["selected"].items()}
    return out, cut_data, hidden + dropped, noun


def _cut_question(question: Part, lang: object) -> Part:
    """A section that only shows rows has no buttons, so it can be cut."""
    if question.get("answerable") is not False:
        return question
    choices, _ = _short(question["choices"], lambda said: {"id": "more", "label": said}, lang)
    return {**question, "choices": choices}


def _cut_rows(components: list[Part], lang: object) -> tuple[list[Part], int]:
    """The rows of an approval and the bullets of a result are one component each."""
    root = components[0]
    if root["component"] != "Column":
        return components, 0
    rows = [cid for cid in root["children"] if cid.startswith(("row", "bullet"))]
    spare = min(MAX_COMPONENTS - len(components), MAX_ITEMS - len(root["children"]))
    room = spare + len(rows)
    if len(rows) <= room:
        return components, 0
    # Two places stay free: the "N more" line and the sentence of an approval.
    keep = max(room - 2, 0)
    gone = set(rows[keep:])
    more = {"id": "more", "component": "Text", "text": _said(MORE, len(gone), lang)}
    at = root["children"].index(rows[keep])
    children = [cid for cid in root["children"] if cid not in gone]
    children.insert(at, "more")
    rest = [component for component in components[1:] if component["id"] not in gone]
    return [{**root, "children": children}, *rest, more], len(gone)


def _noted(components: list[Part], sentence: str) -> list[Part]:
    """The sentence stands right after the question."""
    root = components[0]
    children = list(root["children"])
    children.insert(children.index("title") + 1, "hidden")
    note = {"id": "hidden", "component": "Text", "text": sentence}
    return [{**root, "children": children}, *components[1:], note]


def _pieces(components: list[Part], data: Part) -> Iterator[tuple[bool, str]]:
    """(is a diff line, text) of what the card says, in reading order. Buttons are not here."""
    for part in components:
        name = part["component"]
        if name == "Text":
            yield False, part["text"]
        elif name == "PushTodo":
            yield from ((False, item["text"]) for item in data.get("items", []))
        elif name == "PushChoice":
            for question in part["questions"]:
                yield from ((False, question[k]) for k in ("title", "detail") if question.get(k))
        else:
            for key in ("title", "name", "meta", "caption", "sentence", "summary"):
                if part.get(key):
                    yield False, part[key]
            if name == "PushPlan":
                for row in part["rows"]:
                    yield False, " ".join(filter(None, (row["tag"], row["label"], row["note"])))
            for line in part.get("lines", []):
                if name == "PushDiff":
                    yield True, f"{line['sign']} {line['text']}".strip()
                else:
                    yield False, line
            for key in ("keywords", "missing", "rounds"):
                yield from ((False, word) for word in part.get(key, []))


def _clip(text: str, chars: int) -> str:
    if len(text) <= chars:
        return text
    return type(text)(f"{text[: chars - 1]}…")


def _clipped(part: Part, keys: tuple[str, ...]) -> Part:
    return {**part, **{key: _clip(part[key], _LABEL_CHARS) for key in keys if key in part}}


def _buttons(components: list[Part]) -> list[Part]:
    """The components that carry buttons, with every id, label and action as before."""
    kept: list[Part] = []
    for part in components:
        if part["component"] == "PushChoice":
            questions = [
                {
                    **_clipped(question, ("title", "detail")),
                    "choices": [
                        _clipped(c, ("desc",)) for c in question["choices"][: MAX_ITEMS + 1]
                    ],
                }
                for question in part["questions"]
                if question.get("answerable") is not False
            ]
            kept.append({**part, "id": "choice", "questions": questions})
        elif part.get("actions"):
            rest = {key: value for key, value in part.items() if key != "lines"}
            kept.append(_clipped(rest, ("title", "name", "meta")))
    return kept


def _labels(components: list[Part]) -> Iterator[str]:
    for part in components:
        if part["component"] != "PushChoice":
            continue
        for question in part["questions"]:
            if question.get("answerable") is not False:
                yield from (choice["label"] for choice in question["choices"])


def _column(parts: list[Part]) -> list[Part]:
    return [{"id": "root", "component": "Column", "children": [p["id"] for p in parts]}, *parts]


def _as_text(kind: str, components: list[Part], data: Part, lang: object) -> Card:
    def said(text: str) -> str:
        if isinstance(text, Verbatim) or lang != "en":
            return text
        return english_text(text[:_TEXT_CHARS])

    pieces = _pieces(components, data)
    head_line, head = next(pieces, (False, ""))
    title = _clip(said(head), _PIECE_CHARS)
    left = _TEXT_CHARS - _NOTE_CHARS - len(title)
    # Pieces not shown in full: [other, diff lines].
    hidden = [0, 0]
    hidden[head_line] += len(head) > _PIECE_CHARS
    body: list[str] = []
    # A person answers a choice by writing, so its labels come right after the question.
    for label in _labels(components) if kind == "choice" else ():
        shown = f"• {said(_clip(label, _LABEL_CHARS))}"
        if left <= len(shown):
            break
        body.append(shown)
        left -= len(shown) + 1
    for is_line, text in pieces:
        chars = min(_PIECE_CHARS, left)
        hidden[is_line] += left <= 1 or len(text) > chars
        if left <= 1:
            continue
        shown = _clip(said(text), chars)
        body.append(shown)
        left -= len(shown) + 1

    texts: list[Part] = [
        {"id": "title", "component": "Text", "text": Verbatim(title), "variant": "h3"}
    ]
    if kind == "approval":
        fields, lines = hidden
        noun, count = (HIDDEN_LINES, lines) if lines else (HIDDEN_FIELDS, max(fields, 1))
        texts.append({"id": "hidden", "component": "Text", "text": _said(noun, count, lang)})
    if body:
        texts.append({"id": "body", "component": "Text", "text": Verbatim("\n".join(body))})

    kept = _buttons(components)
    if kept:
        state = {key: value for key, value in data.items() if key != "items"}
        ids = {c["id"] for part in kept for q in part.get("questions", []) for c in q["choices"]}
        if "selected" in state:
            state["selected"] = {
                key: [i for i in picked if i in ids][:MAX_ITEMS]
                for key, picked in state["selected"].items()
            }
        whole = _column([*texts, *kept])
        if not _over(_counts(whole, state)):
            return whole, state
    return _column(texts), {}
