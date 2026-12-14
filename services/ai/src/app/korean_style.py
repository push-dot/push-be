"""Compact Korean UX-writing rules and deterministic checks for user-facing text.

The long form lives in the personal and employer prompt.md files. Python-built prompts
(resume phases, quick starts, the Code plan) append these so every surface follows the same
rules without copying the whole guide.
"""

from __future__ import annotations

import re
from collections import Counter
from collections.abc import Iterator

REPLY_STYLE = (
    "사용자에게 보이는 한국어는 해요체로 짧게 써요. 한 문장에 하나만 말해요. "
    "문장을 `~예요/어요`로만 맺지 말고 `~요`, `~죠`, `~네요`와 명사형 줄을 자연스럽게 섞어요. "
    "같은 문형과 종결을 되풀이하지 않아요. "
    '"~할 수 있습니다", "~하도록 하겠습니다", "~하시기 바랍니다"로 맺지 않아요. '
    '"~에 대해", "~를 통해", "~에 의해", "~되어지다", "다양한", "효과적인", '
    '"중요한", "그리고 또한"은 쓰지 않아요. "수행/진행/처리" 대신 실제 동작을 말하고, '
    '이모지와 불릿은 꼭 필요할 때만 써요. 버튼은 "지원하기"처럼 짧은 동작으로, 에러는 무엇이 '
    "안 됐는지와 다음에 할 일을 함께 써요."
)

PLAN_STYLE = (
    "각 항목은 `- `로 한 줄씩, 한 줄에 하나만 써요. 중첩 목록과 긴 문단은 쓰지 않아요. "
    "문장 대신 `첫 화면: 결제 퍼널 실험, 완료율 6.5%p 상승`처럼 명사형 조각으로 써요. "
    "`~예요`, `~어요`, `~해요`로 끝내지 말고, `필수 요건은 ~이에요` 대신 `필수: React 실무 3년`, "
    "`~도 서류에 없어요` 대신 `근거 없음: Kafka`처럼 `라벨: 내용` 꼴로 써요. "
    "`가장 앞에 둬요` 대신 `첫 화면: ...`처럼 자리와 내용을 구체적으로 써요. "
    "한 섹션은 4개, 전체는 15개까지, 한 항목은 60자 안쪽으로 써요. "
    "긴 기술 나열은 쉼표로 짧게 줄이거나 여러 항목으로 나눠요. "
    '"~에 대해", "~를 통해", "다양한", "중요한", "~할 수 있습니다", "~되어지다"는 쓰지 않아요. '
    "끝에 인사나 다른 말은 붙이지 않아요."
)

MAX_PLAN_BULLETS_PER_SECTION = 4
MAX_PLAN_BULLETS_TOTAL = 15
MAX_PLAN_BULLET_CHARS = 60
CHAT_ENDING_MIN_SENTENCES = 4
CHAT_ENDING_MAX_SHARE = 0.70

_BULLET = re.compile(r"^\s*(?:[-*•]|\d+[.)])\s+(.+?)\s*$")
_SENTENCE_END = re.compile(
    r"(?:요|죠|네|습니다|ㅂ니다|습니까|ㅂ니까|한다|된다|했다|ㄴ다|는다|구나|는구나)$"
)
_CHAT_ENDINGS = (
    (re.compile(r"(?:습니다|ㅂ니다|합니다|입니다|습니까|ㅂ니까)$"), "습니다"),
    (re.compile(r"(?:죠|지요)$"), "죠"),
    (re.compile(r"네요$"), "네요"),
    (re.compile(r"(?:는군요|군요)$"), "군요"),
    (re.compile(r"(?:까요|나요|인가요|ㄹ까요|을까요)$"), "까요"),
    (re.compile(r"(?:ㄹ게요|을게요)$"), "ㄹ게요"),
    (re.compile(r"(?:ㄹ래요|을래요)$"), "ㄹ래요"),
    (re.compile(r"요$"), "요"),
    (re.compile(r"(?:는구나|구나)$"), "구나"),
    (re.compile(r"(?:는다|ㄴ다|다)$"), "다"),
)
_CHAT_HEADINGS = frozenset({"만든 것", "대신 정한 것", "확인이 필요한 점", "다음"})


def _trim_end(text: str) -> str:
    return re.sub(r"[\W_]+$", "", text.strip(), flags=re.UNICODE)


def plan_issues(text: str) -> list[str]:
    """Plan shape problems: sentence bullets, crowding, and long list lines."""
    lines = text.splitlines()
    headings = [line for line in lines if line.startswith("#")]
    issues = []
    if any(line.startswith("###") for line in headings):
        issues.append("3단계 제목")
    if len([line for line in headings if line.startswith("## ")]) > 5:
        issues.append("섹션 5개 초과")
    if any(re.match(r"^\s+[-*•]", line) for line in lines):
        issues.append("중첩 목록")

    bullets: list[str] = []
    sections: list[list[str | int]] = []
    for line in lines:
        if line.startswith("## "):
            sections.append([line[3:].strip(), 0])
        found = _BULLET.match(line)
        if not found:
            continue
        bullet = found.group(1).strip()
        bullets.append(bullet)
        if sections:
            sections[-1][1] = int(sections[-1][1]) + 1

    if any(_SENTENCE_END.search(_trim_end(bullet)) for bullet in bullets):
        issues.append("문장형 불릿")
    long = [len(bullet) for bullet in bullets if len(bullet) > MAX_PLAN_BULLET_CHARS]
    if long:
        issues.append(f"긴 불릿({max(long)}자)")
    for heading, count in sections:
        if int(count) > MAX_PLAN_BULLETS_PER_SECTION:
            issues.append(f"섹션 불릿 {MAX_PLAN_BULLETS_PER_SECTION}개 초과: {heading} ({count}개)")
    if len(bullets) > MAX_PLAN_BULLETS_TOTAL:
        issues.append(f"전체 불릿 {MAX_PLAN_BULLETS_TOTAL}개 초과({len(bullets)}개)")
    return issues


def _chat_sentences(text: str) -> Iterator[str]:
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("#"):
            continue
        line = re.sub(r"^(?:[-*•]|\d+[.)])\s*", "", line).strip()
        if _trim_end(line) in _CHAT_HEADINGS:
            continue
        for part in re.split(r"(?<=[.!?])\s+", line):
            if part.strip() and re.search(r"[가-힣]", part):
                yield part.strip()


def _chat_ending(sentence: str) -> str:
    trimmed = _trim_end(sentence)
    for pattern, label in _CHAT_ENDINGS:
        if pattern.search(trimmed):
            return label
    return trimmed.rsplit(maxsplit=1)[-1] if trimmed else ""


def chat_issues(text: str) -> list[str]:
    """Chat ending problems: four or more sentences leaning on one ending."""
    endings = [ending for sentence in _chat_sentences(text) if (ending := _chat_ending(sentence))]
    if len(endings) < CHAT_ENDING_MIN_SENTENCES:
        return []
    ending, count = Counter(endings).most_common(1)[0]
    if count / len(endings) > CHAT_ENDING_MAX_SHARE:
        return [f"종결 반복: {ending} {count}/{len(endings)}"]
    return []


plan_violations = plan_issues
chat_ending_issues = chat_issues
reply_issues = chat_issues
