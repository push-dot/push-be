import re
from typing import Any

_PREFERRED = ("markdown", "text", "summary", "message")


def draft_text(drafts: object) -> str:
    if not isinstance(drafts, dict):
        return ""
    for key in _PREFERRED:
        value = drafts.get(key)
        if isinstance(value, str) and value.strip():
            return value
    for value in drafts.values():
        if isinstance(value, str) and value.strip():
            return value
    return ""


def chosen_document_text(inputs: object) -> str:
    if not isinstance(inputs, dict):
        return ""
    for key in ("document", "markdown", "text"):
        value = inputs.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def drafts_from_chosen(drafts: object, inputs: object) -> dict[str, Any]:
    current = dict(drafts) if isinstance(drafts, dict) else {}
    if draft_text(current):
        return current
    chosen = chosen_document_text(inputs)
    if not chosen:
        return current
    return {"markdown": chosen}


_HINT = re.compile(r"\[([^\]\n]*)\](?!\()")
_HEADING = re.compile(r"^#{1,6}\s+(.+?)\s*$")
_SKILL_NAMES = frozenset({
    "skills", "skill", "tech stack", "technical skills", "기술 스택", "기술",
})
_CHECKBOX = frozenset({" ", "x"})


def _heading(line: str) -> str | None:
    match = _HEADING.match(line.strip())
    if match is None:
        return None
    return match.group(1).strip().rstrip(":").strip().casefold()


def _real_hint(match: re.Match[str]) -> bool:
    return match.group(1) not in _CHECKBOX


def _dashes(line: str) -> str:
    def swap(match: re.Match[str]) -> str:
        if not _real_hint(match):
            return match.group(0)
        inner = match.group(1).replace(" — ", ": ").replace(" – ", ": ")
        return f"[{inner}]"

    return _HINT.sub(swap, line)


def _skill_line(line: str) -> str | None:
    if not line.strip():
        return line
    text = _HINT.sub(lambda match: "" if _real_hint(match) else match.group(0), line)
    if text == line:
        return line
    previous = None
    while previous != text:
        previous = text
        text = re.sub(r"\s*[,·、]\s*$", "", text)
        text = re.sub(r"^\s*[,·、]\s*", "", text)
    return text if text.strip() else None


def _first_hint(lines: list[str]) -> str | None:
    for line in lines:
        for match in _HINT.finditer(line):
            if not _real_hint(match):
                continue
            inner = re.sub(r"\s*[,·、]\s*", " / ", match.group(1))
            return f"[{inner}]"
    return None


def _skill_body(lines: list[str]) -> list[str]:
    if not any(_real_hint(match) for line in lines for match in _HINT.finditer(line)):
        return lines
    kept = [line for line in (_skill_line(item) for item in lines) if line is not None]
    if any(line.strip() for line in kept):
        return kept
    hint = _first_hint(lines)
    return [hint] if hint else []


def plain_hints(markdown: str) -> str:
    """Skill hints that are not skills come out. Other hints only lose a dash."""
    if not _HINT.search(markdown):
        return markdown
    lines = markdown.splitlines()
    skill: set[int] = set()
    index = 0
    while index < len(lines):
        if _heading(lines[index]) in _SKILL_NAMES:
            index += 1
            while index < len(lines) and _heading(lines[index]) is None:
                skill.add(index)
                index += 1
            continue
        index += 1
    out: list[str] = []
    index = 0
    while index < len(lines):
        if index not in skill:
            out.append(_dashes(lines[index]))
            index += 1
            continue
        end = index
        while end < len(lines) and end in skill:
            end += 1
        out.extend(_skill_body(lines[index:end]))
        index = end
    ending = "\n" if markdown.endswith("\n") else ""
    return "\n".join(out) + ending
