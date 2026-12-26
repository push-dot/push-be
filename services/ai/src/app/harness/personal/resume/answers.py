"""What an answer to a gate changes."""
from __future__ import annotations

from typing import Any

from app.harness.personal.resume.gates import (
    _APPROACH_IDS,
    _LEVEL_IDS,
    _PREVENTION_IDS,
    _TARGET_IDS,
    _review_sections,
)
from app.harness.personal.resume.posting_input import (
    _pasted_material,
    merge_inputs,
)

_TEMPLATES = {"CLASSIC", "MODERN", "COMPACT", "ATS"}
_ACCESS_PATHS = {"credit": "CREDIT", "byok": "BYOK"}


def _option_ids(answer: dict[str, Any]) -> list[str]:
    raw = answer.get("option_ids")
    if raw is None:
        raw = answer.get("optionIds")
    if not isinstance(raw, list):
        return []
    return [str(item) for item in raw if str(item)]


def _has_submit(answer: dict[str, Any]) -> bool:
    if str(answer.get("option_id") or "") == "submit":
        return True
    return "submit" in _option_ids(answer)


def _answer_ids(answer: dict[str, Any]) -> list[str]:
    ids = _option_ids(answer)
    option_id = answer.get("option_id")
    if option_id:
        text = str(option_id)
        if text and text not in ids:
            return [text, *ids]
    return ids


def _section_answer(sections: list[Any], answer: dict[str, Any]) -> dict[str, list[str]]:
    """Bucket picks with the card the server built. Do not trust a client section label."""
    submitted = _has_submit(answer)
    picked = [item for item in _answer_ids(answer) if item != "submit"]
    out: dict[str, list[str]] = {}
    for section in sections:
        if not isinstance(section, dict) or section.get("kind") == "rows":
            continue
        kind = section.get("kind")
        offered = [
            opt["id"]
            for opt in (section.get("options") or [])
            if isinstance(opt, dict) and opt.get("id")
        ]
        offered_set = set(offered)
        if section.get("multiple"):
            chosen = [item for item in picked if item in offered_set]
        else:
            chosen = [item for item in offered if item in picked]
            if kind != "toggle":
                chosen = chosen[:1]
        if submitted:
            if kind == "toggle":
                chosen = [item for item in offered if item in picked]
            elif not chosen:
                chosen = [item for item in (section.get("selected") or []) if item in offered_set]
        elif kind == "toggle" and not chosen:
            chosen = [item for item in (section.get("selected") or []) if item in offered_set]
        out[str(section.get("id") or "")] = chosen
    return out


def _apply_answer(state: dict[str, Any], phase: str, answer: dict[str, Any]) -> dict[str, Any]:
    update: dict[str, Any] = {}
    option_id = answer.get("option_id")
    if phase == "mode_select" and option_id in {"resume_based", "experience_blueprint"}:
        update["work_mode"] = option_id
    if phase == "review":
        buckets = _section_answer(_review_sections(), answer)
        template_ids = buckets.get("template") or []
        if template_ids:
            update["template"] = template_ids[0]
        elif option_id in _TEMPLATES:
            update["template"] = option_id
        update["profile_photo"] = True
    if phase == "output_targets":
        picked = [item for item in _option_ids(answer) if item in _TARGET_IDS]
        if not picked and option_id in _TARGET_IDS:
            picked = [str(option_id)]
        if picked:
            update["output_targets"] = picked
    if phase == "tone" and option_id and option_id != "submit":
        update["tone"] = str(option_id)
    if phase == "projects" and option_id:
        update["chosen_project"] = str(option_id)
    if phase == "path":
        path = _ACCESS_PATHS.get(str(option_id or ""))
        if path:
            update["access_path"] = path
    if phase == "approach" and option_id in _APPROACH_IDS:
        update["approach"] = str(option_id)
    if phase == "level" and option_id in _LEVEL_IDS:
        update["bottleneck_level"] = str(option_id)
    if phase == "prevention":
        picked = [item for item in _option_ids(answer) if item in _PREVENTION_IDS]
        if not picked and option_id in _PREVENTION_IDS:
            picked = [str(option_id)]
        if picked:
            update["prevention_categories"] = picked
    if option_id == "2-B" or str(answer.get("text") or "").startswith("피드백만"):
        update["strategy"] = {**(state.get("strategy") or {}), "branch": "2-B"}
    text = answer.get("text")
    if text or answer.get("pages") or answer.get("attachments"):
        extra = answer
        if text and not _pasted_material(phase, str(text)):
            # A short gate answer steers the flow; it is not the resume material.
            extra = {key: value for key, value in answer.items() if key != "text"}
        inputs = merge_inputs(state.get("inputs") or {}, extra)
        if text:
            inputs["gate_text"] = text
        update["inputs"] = inputs
    return update
