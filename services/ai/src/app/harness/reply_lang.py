"""The language of one chat turn: the user's own message first, then the request/user locale."""

from __future__ import annotations

import contextvars
import re

turn_lang: contextvars.ContextVar[str] = contextvars.ContextVar("turn_lang", default="ko")
# The language of the app that sent the job. Its own lines (waiting, thinking, a tool's line)
# follow it, whatever the message and the answer are written in.
app_lang: contextvars.ContextVar[str] = contextvars.ContextVar("app_lang", default="ko")

_SKIP = re.compile(r"https?://\S+|\S+@\S+|`[^`]*`")
_HANGUL = re.compile(r"[가-힣]")
_WORD = re.compile(r"[A-Za-z][A-Za-z'’]*")  # noqa: RUF001 - the curly apostrophe is matched
# Words an English sentence has and a Korean sentence full of English job terms does not.
_ENGLISH = frozenset(
    {
        "a",
        "an",
        "the",
        "to",
        "for",
        "my",
        "me",
        "i",
        "you",
        "your",
        "is",
        "are",
        "was",
        "do",
        "does",
        "did",
        "can",
        "could",
        "should",
        "would",
        "will",
        "what",
        "how",
        "why",
        "when",
        "where",
        "which",
        "who",
        "this",
        "that",
        "these",
        "with",
        "of",
        "in",
        "on",
        "at",
        "from",
        "and",
        "or",
        "please",
        "show",
        "make",
        "write",
        "find",
        "help",
        "give",
        "tell",
        "plan",
        "start",
        "create",
        "build",
        "check",
        "review",
        "rewrite",
        "fix",
        "it",
        "not",
        "hello",
        "hi",
        "thanks",
        "yes",
    }
)
_ENOUGH_WORDS = 4
# A wish for the reply language: "reply in Korean", "English please.", "영어로 답해 줘".
# The language of a document or a translation is not one.
_ASKED = re.compile(
    r"\b(?:reply|answer|respond|write back|speak|talk|explain(?: (?:to me|this|it))?)"
    r" in (korean|english)\b"
    r"|\b(?:in )?(korean|english),? please(?=\s*(?:[.!?\n]|$))"
    r"|(한국어|한글|영어)로(?!\s*(?:된|쓴|적힌))(?:(?!한국어|한글|영어|말고|번역)[^.!?\n]){0,10}?"
    r"(?:답(?!장)|대답|말해|말씀|설명(?!서)|알려|얘기|이야기|응답)",
    re.I,
)
_NEGATED_BEFORE = re.compile(r"(?:\bnot|n['’]t|\bdont|\bnever|\bstop)(?: +[A-Za-z]+){0,3} *$", re.I)  # noqa: RUF001 - the curly apostrophe is matched
_NEGATED_AFTER = re.compile(r"[가-힣]{0,3}?지(?:는)? *(?:마|말|않)")
# "Write my resume in English, please" names the document's language, not the reply's.
_DOCUMENT_SENTENCE = re.compile(
    r"(?:\b(?:resume|cv|cover letter|portfolio|document|into|translate)\b|résumé)[^.!?\n]*$", re.I
)
# A pasted posting ("write documents in English") is longer than a request: a wish stands at the
# start or the end of a long text, not inside the posting.
_REQUEST_CHARS = 300


def _asked_lang(said: str) -> str | None:
    """The language the text asks to be answered in; the last wish counts."""
    found = None
    for wish in _ASKED.finditer(said):
        if wish.start() >= _REQUEST_CHARS and wish.end() <= len(said) - _REQUEST_CHARS:
            continue
        before = said[: wish.start()]
        if _NEGATED_BEFORE.search(before) or _NEGATED_AFTER.match(said, wish.end()):
            continue
        if wish[2] and _DOCUMENT_SENTENCE.search(before):
            continue
        named = (wish[1] or wish[2] or wish[3]).lower()
        found = "en" if named in ("english", "영어") else "ko"
    return found


def message_lang(text: str) -> str | None:
    """ "ko" or "en", or None when the text does not say (a link, a name, numbers, one word)."""
    said = _SKIP.sub(" ", text or "")
    if asked := _asked_lang(said):
        return asked
    hangul = len(_HANGUL.findall(said))
    words = [word.lower() for word in _WORD.findall(said)]
    english = any(word in _ENGLISH for word in words)
    if hangul:
        # "Apply to 토스 frontend role" is English; "Frontend Engineer React 써줘" is Korean.
        return "en" if english and len(words) > hangul else "ko"
    return "en" if english or len(words) >= _ENOUGH_WORDS else None


def resolve_lang(text: str, hint: object) -> str:
    return message_lang(text) or ("en" if hint == "en" else "ko")


_RECENT = (
    "SELECT text FROM messages WHERE conversation_id = $1 AND role = 'USER' "
    "ORDER BY created_at DESC LIMIT 5"
)


async def lang_of_turn(db, payload: dict) -> str:
    """A card tap or a server-written note has no words of the user's: their last ones decide."""
    text = "" if payload.get("system_note") else str(payload.get("text") or "")
    if text.strip():
        return resolve_lang(text, payload.get("lang"))
    try:
        rows = await db.q().fetch(_RECENT, payload.get("conversation_id"))
        langs = (message_lang(str(row["text"] or "")) for row in rows)
        found = next((lang for lang in langs if lang), None)
    except Exception:
        found = None
    return found or resolve_lang("", payload.get("lang"))


_ENGLISH_NOTE = (
    "Reply language: English. This overrides every Korean writing rule above. "
    "Write everything the user reads in English: replies, card titles, choice labels, reasons, "
    "notes, and in JSON the message, summary, question, options, title, name, problem, fix, "
    "reason, improvements and changes values. Keep JSON keys, ids and the fixed "
    "values a rule lists "
    "(such as a tag, action or verdict) exactly as given. Keep names of companies, postings and "
    "files as they are. Write app screen names in English: use the English "
    "name the screen list gives. Without a list, 마이 is My, 설정 is Settings, "
    "서류 is Documents, 제안함 is Offers. "
    "Write a document body (resume, cover letter, portfolio) "
    "in the language the user "
    "asked for; if they named none, in the language of their source document; with no source "
    "document, in English."
)


_DOCUMENT = r"(?:resume|résumé|cv|cover letter|portfolio|document|it|this)"
_NAMED = (
    re.compile(
        r"\b(?:write|make|create|draft|rewrite|translate|build|prepare)\b"
        r"[^.\n]{0,80}\bin (english|korean)\b",
        re.I,
    ),
    re.compile(rf"\b{_DOCUMENT} in (english|korean)\b", re.I),
    re.compile(r"\b(english|korean) (?:resume|résumé|cv|cover letter|portfolio|version)\b", re.I),
    re.compile(
        r"(영어|영문|한국어|한글|국문)\s*(?:으로|로)?\s*(?:된\s*)?"
        r"(?:이력서|자기소개서|자소서|포트폴리오|서류|버전)"
    ),
    re.compile(
        r"(?:이력서|자기소개서|자소서|포트폴리오|서류)[^.\n]{0,20}"
        r"(영어|영문|한국어|한글|국문)(?:으로|로)"
    ),
    re.compile(r"(영어|영문|한국어|한글|국문)(?:으로|로)\s*(?:써|쓰|작성|만들|바꿔|번역|고쳐)"),
)


def named_document_language(text: str) -> str | None:
    """ "English" or "Korean" when the user says which language the document should be in."""
    said = (text or "").strip()
    if len(said) > _REQUEST_CHARS:
        return None
    found = next((hit for pattern in _NAMED if (hit := pattern.search(said))), None)
    if found is None:
        return None
    return "English" if found[1].lower() in ("english", "영어", "영문") else "Korean"


def phase_note(inputs: object = None) -> str:
    """Added at the end of a system prompt whose output the user reads. A Korean turn that names
    no document language stays unchanged."""
    note = f"\n\n{_ENGLISH_NOTE}" if turn_lang.get() == "en" else ""
    named = inputs.get("document_language") if isinstance(inputs, dict) else None
    if named in ("English", "Korean"):
        note += (
            f"\n\nDocument language: {named}. The user asked for it. "
            f"Write document bodies in {named}; "
            "this wins over every other language rule."
        )
    return note


def english_note() -> str:
    return _ENGLISH_NOTE
