"""A stored Bot card payload as A2UI messages, in v0.9.1 (Android) or 1.0 (iOS, web).

Graph code keeps emitting the legacy card dicts and chat_events keeps them as the stored truth.
`to_a2ui` builds the surface the clients draw from one payload, live (`_live_event`) and on replay
(`chat_turns`, with the answer from the approvals row baked into the data model). Every result is
a full snapshot: createSurface, updateComponents, updateDataModel. The per-kind builders write one
version-neutral component list (bindings are `Bind`); `_serialise` writes it per version. The
components are those of packages/contracts/a2ui/push-catalog.json (v0.9.1) and
push-catalog.v1.json (1.0); all text is plain text and no theme is sent.
"""

from __future__ import annotations

from typing import Any
from uuid import uuid4

from app.domain import a2ui_limits
from app.domain.a2ui_cards import _BUILDERS, Bind, _list

V091 = "v0.9.1"
V1 = "1.0"
VERSIONS = (V091, V1)
CATALOG_ID = "https://push.app/a2ui/catalogs/push/v1/catalog.json"
CARD_KINDS = frozenset({"approval", "choice", "plan", "paper", "todo", "diff", "fit", "result"})
_KEYED = frozenset({"plan", "paper", "todo"})


def mint_sid(kind: str, payload: dict[str, Any], scope: str) -> str | None:
    """The surface id a new row stores as `sid`. A card is its approval id and stores none.

    plan, paper and todo are replaced in place within one job; scope is the job id, so a later
    run's card with the same id is a new surface."""
    if kind in _KEYED:
        return f"{kind}:{payload.get('id') or kind}:{scope}"
    if kind in CARD_KINDS and kind not in ("approval", "choice"):
        return str(uuid4())
    return None


def version_of(header: str | None) -> str:
    """The A2UI version a request asks for with its A2UI-Version header. Anything else is v0.9.1."""
    return V1 if (header or "").strip() == V1 else V091


def _neutral(kind: str, payload: dict[str, Any], resolution: dict[str, Any] | None) -> tuple[str, list[dict[str, Any]], dict[str, Any]] | None:
    build = _BUILDERS.get(kind)
    sid = (
        str(payload.get("id") or "")
        if kind in ("approval", "choice")
        else str(payload.get("sid") or "")
    )
    if build is None or not sid:
        return None
    built = build(payload, resolution)
    # drawn() cuts a card that is too large and puts it in the turn's language.
    return None if built is None else (sid, *a2ui_limits.drawn(kind, built, payload.get("lang")))


def _component(version: str, component: dict[str, Any]) -> dict[str, Any]:
    out = {}
    for key, value in component.items():
        if isinstance(value, Bind):
            value = {"@path" if version == V1 else "path": value.path}
        out[key] = value
    # 1.0 Text has only caption and body; a heading is body, since surfaces never carry Markdown.
    if (
        version == V1
        and out.get("component") == "Text"
        and out.get("variant") not in (None, "caption")
    ):
        out.pop("variant")
    return out


def _serialise(version: str, sid: str, components: list[dict[str, Any]], data: dict[str, Any]) -> dict[str, Any]:
    wire = [_component(version, component) for component in components]
    return {
        "surfaceId": sid,
        "messages": [
            {"version": version, "createSurface": {"surfaceId": sid, "catalogId": CATALOG_ID}},
            {"version": version, "updateComponents": {"surfaceId": sid, "components": wire}},
            {"version": version, "updateDataModel": {"surfaceId": sid, "path": "/", "value": data}},
        ],
    }


def to_a2ui(
    kind: str, payload: dict[str, Any], resolution: dict[str, Any] | None = None, version: str = V091
) -> dict[str, Any] | None:
    """{surfaceId, messages} for a card row, None for a row no client draws (an auto-picked
    choice, a row without a surface id). `resolution` is the approvals row's answer."""
    neutral = _neutral(kind, payload, resolution)
    return None if neutral is None else _serialise(version, *neutral)


def surfaces(kind: str, payload: dict[str, Any]) -> dict[str, Any] | None:
    """Every version's projection of a new row, by version: what a live row stores under a2ui."""
    neutral = _neutral(kind, payload, None)
    return None if neutral is None else {v: _serialise(v, *neutral) for v in VERSIONS}


def frame(kind: str, projection: dict[str, Any]) -> dict[str, Any]:
    """The wire frame of a projected row, as the gateway's frameOf sends it (without seq and at)."""
    return {
        "type": "a2ui",
        "kind": kind,
        "surfaceId": projection["surfaceId"],
        "messages": projection["messages"],
    }


def auto_pick_line(event: dict[str, Any]) -> str | None:
    """The Bot line for a gate the server answered itself: the recommended option, or for a
    submit gate the selected ids of its sections. The present gate says nothing (nothing picked)."""
    if event.get("gate") == "present":
        return None
    options = [option for option in _list(event.get("options")) if isinstance(option, dict)]
    recommended = next(
        (o.get("label") for o in options if o.get("id") == event.get("recommended")), None
    )
    sections = [section for section in _list(event.get("sections")) if isinstance(section, dict)]
    submit = event.get("submit") if isinstance(event.get("submit"), dict) else None
    picked = recommended
    if sections and submit:
        ids = {str(i) for section in sections for i in _list(section.get("selected"))}
        labels = [
            str(o.get("label"))
            for section in sections
            for o in _list(section.get("options"))
            if isinstance(o, dict) and o.get("id") in ids
        ]
        picked = ", ".join(labels) if labels else (submit.get("zeroLabel") or recommended)
    return f"자동으로 골랐어요: {picked}" if picked else None
