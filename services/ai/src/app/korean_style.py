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
    "문장은 해요체로 맺고 `습니다/합니다`로 맺지 않아요. "
    "만든 이력서·자기소개서 본문은 합니다체로 둬요. "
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
DOCUMENT_SURFACES = frozenset({"document", "resume", "cover_letter", "cover-letter"})

_BULLET = re.compile(r"^\s*(?:[-*•]|\d+[.)])\s+(.+?)\s*$")
_POLITE_END = (
    r"(?:이에요|예요|에요|아요|어요|여요|해요|돼요|되요|세요|셔요|려요|와요|줘요|쳐요|켜요|"
    r"펴요|워요|봐요|내요|서요|죠|지요|네요|군요|까요|나요|인가요|은가요|는가요|ㄴ가요|게요|래요)"
)
_FORMAL_END = r"(?:니다|니까|ㅂ니다|ㅂ니까|십시오)"
_PLAIN_END = r"(?:한다|된다|했다|였다|이다|있다|없다|같다|싶다|는다|구나|는구나)"
_SENTENCE_END = re.compile(rf"(?:{_POLITE_END}|{_FORMAL_END}|{_PLAIN_END})$")
_CHAT_ENDINGS = (
    (re.compile(rf"{_FORMAL_END}$"), "습니다"),
    (re.compile(r"(?:죠|지요)$"), "죠"),
    (re.compile(r"네요$"), "네요"),
    (re.compile(r"(?:는군요|군요)$"), "군요"),
    (re.compile(r"(?:까요|나요|인가요|ㄹ까요|을까요)$"), "까요"),
    (re.compile(r"(?:ㄹ게요|을게요)$"), "ㄹ게요"),
    (re.compile(r"(?:ㄹ래요|을래요)$"), "ㄹ래요"),
    (re.compile(rf"{_POLITE_END}$"), "요"),
    (re.compile(r"(?:는구나|구나)$"), "구나"),
    (re.compile(rf"{_PLAIN_END}$"), "다"),
)
_CHAT_HEADINGS = frozenset({"만든 것", "대신 정한 것", "확인이 필요한 점", "다음"})
_HAEYO_SLIP_END = re.compile(r"니다$")
_FENCED_CODE = re.compile(r"```.*?(?:```|$)|~~~.*?(?:~~~|$)", re.DOTALL)
_INLINE_CODE = re.compile(r"`[^`\n]*`")
_QUOTED = re.compile(
    r'"[^"]*"|“[^”]*”|\u2018[^\u2019]*\u2019|「[^」]*」|『[^』]*」|\'[가-힣][^\'\n]*\''
)


def _reply_text(text: str) -> str:
    """Chat/Code reply text without code blocks, quotes, or blockquote lines."""
    text = _FENCED_CODE.sub(" ", text)
    text = _INLINE_CODE.sub(" ", text)
    text = _QUOTED.sub(" ", text)
    return "\n".join(line for line in text.splitlines() if not line.lstrip().startswith(">"))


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


def formal_ending_issues(text: str) -> list[str]:
    """합니다체 sentence endings in chat or Code reply text.

    Sentence-final only, so 습니다만 inside a sentence is not hit. Quoted text and code blocks
    are excluded; document/resume/cover-letter bodies are a separate surface.
    """
    issues = []
    for sentence in _chat_sentences(_reply_text(text)):
        trimmed = _trim_end(sentence)
        if _HAEYO_SLIP_END.search(trimmed):
            issues.append(f"합니다체 종결: {trimmed.rsplit(maxsplit=1)[-1]}")
    return issues


def chat_issues(text: str, *, surface: str = "chat") -> list[str]:
    """Chat/Code reply problems: 합니다체 slips and one ending repeated across four+ sentences.

    Document, resume, and cover-letter bodies keep 합니다체 on purpose, so those surfaces skip
    the chat rules.
    """
    if surface in DOCUMENT_SURFACES:
        return []
    issues = formal_ending_issues(text)
    endings = [ending for sentence in _chat_sentences(text) if (ending := _chat_ending(sentence))]
    if len(endings) < CHAT_ENDING_MIN_SENTENCES:
        return issues
    ending, count = Counter(endings).most_common(1)[0]
    if count / len(endings) > CHAT_ENDING_MAX_SHARE:
        issues.append(f"종결 반복: {ending} {count}/{len(endings)}")
    return issues


plan_violations = plan_issues
chat_ending_issues = chat_issues
reply_issues = chat_issues
