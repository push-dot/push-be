"""The one rule for sensitive numbers: they are masked before anything is stored.

The TypeScript twin is packages/contracts/src/sensitive-numbers.ts; both pass sensitive-number-vectors.json.

A text is first folded (full-width and other digits to 0-9, every sign between digits to "-", invisible characters left
out), searched in the folded form and masked in the original: each hidden digit or letter becomes one "*", the rest stays.
"""
from __future__ import annotations

import re
from collections.abc import Iterable, Iterator
from dataclasses import dataclass, field, replace
from datetime import UTC, date, datetime
from math import inf
from urllib.parse import unquote_to_bytes

SENSITIVE_KINDS = ("RESIDENT_NUMBER", "PASSPORT", "DRIVER_LICENCE", "CARD", "CARD_CODE", "ACCOUNT", "HEALTH_INSURANCE")


@dataclass(frozen=True)
class _Found:
    """Indexes are of the folded text. `near`: how far the word that names the kind stands, infinity without one."""

    kind: str
    start: int
    end: int
    hide: list[int]
    near: float


@dataclass
class _Folded:
    """`at[i]`..`to[i]`: where folded character i stands in the original. `coded`: it was percent-encoded there."""

    text: str
    at: list[int] | range
    to: list[int] | range
    coded: set[int] = field(default_factory=set)
    # The same text where the signs that may stand between two numbers part them.
    parted: str = ""
    # Where a long number stands beside such a sign.
    near: list[tuple[int, int]] = field(default_factory=list)


def _fold_table() -> dict[int, str]:
    table = {code: chr(code - 0xFEE0) for code in range(0xFF01, 0xFF5F)}
    table |= {code: str((code - 0x1D7CE) % 10) for code in range(0x1D7CE, 0x1D800)}
    table |= {base + digit: str(digit) for base in (0x660, 0x6F0) for digit in range(10)}
    spaces = (0x09, 0xA0, 0x1680, *range(0x2000, 0x200B), 0x202F, 0x205F, 0x3000)
    for sign, codes in (("-", (*range(0x2010, 0x2016), 0x2212, 0x30FC, 0xFE58, 0xFE63, 0xFF70)), (".", (0xB7, 0x30FB, 0x2024)),
                        ("/", (0x2215,)), ("~", (0x223C, 0x301C)), (" ", spaces)):
        table |= dict.fromkeys(codes, sign)
    return table


_TABLE = _fold_table()
_INVISIBLE_CHARS = frozenset("\u200b\u200c\u200d\u2060\ufeff\u00ad")
_INVISIBLE = re.compile("[\u200b\u200c\u200d\u2060\ufeff\u00ad]")
# A dot, slash, tilde or underscore between digits is the same sign as a dash. The digit before is kept by the match.
_BETWEEN = re.compile(r"([0-9] {0,3})[._~/](?= {0,3}[0-9])")
# A dot parts numbers only beside a number with its own dash or space: a decimal stays one number.
_DOT = re.compile(r"(?<=[0-9])\.(?=[0-9])")
_DASHED_BEFORE = re.compile(r"[0-9][ -][0-9]{1,16}\Z")
_DASHED_BEHIND = re.compile(r"[0-9]{1,16}[ -][0-9]")
# No number shorter than 9 digits is hidden by its neighbour, so without one beside a sign one search is enough.
_LONG_BESIDE = re.compile(r"(?:[0-9][ \n\r|-]{0,8}){8}[0-9] {0,3}[._~/] {0,3}[0-9]|[0-9] {0,3}[._~/] {0,3}(?:[0-9][ \n\r|-]{0,8}){8}[0-9]")


# Text searched on each side of a place: the word of a number and the rest of it stand within this.
_AROUND = 200
# For the look at a number's length only: an encoded digit is that digit, any other code a sign.
_CODE = re.compile(r"%(?:3([0-9])|[0-9a-fA-F]{2})")


def _places(plain: str) -> list[tuple[int, int]]:
    """Where to search the parted text, close places taken together."""
    places: list[tuple[int, int]] = []
    for match in _LONG_BESIDE.finditer(_CODE.sub(lambda code: "-" * (len(code[0]) - 1) + (code[1] or "-"), plain)):
        if places and match.start() - places[-1][1] <= 2 * _AROUND:
            places[-1] = (places[-1][0], match.end())
        else:
            places.append(match.span())
    return places


def _part(text: str) -> str:
    return _DOT.sub(lambda dot: "." if (_DASHED_BEFORE.search(text, max(0, dot.start() - 20), dot.start())
                                        or _DASHED_BEHIND.match(text, dot.end())) else "-", text)


def _fold(text: str) -> _Folded:
    if _INVISIBLE.search(text):
        at: list[int] | range = [index for index, char in enumerate(text) if char not in _INVISIBLE_CHARS]
        to: list[int] | range = [index + 1 for index in at]
        kept = _INVISIBLE.sub("", text)
    else:
        at, to, kept = range(len(text)), range(1, len(text) + 1), text
    plain = kept.translate(_TABLE)
    joined = _BETWEEN.sub(r"\1-", plain)
    near = _places(plain) if joined != plain else []
    return _Folded(joined, at, to, parted=_part(plain) if near else joined, near=near)


def _rule(pattern: str, flags: int = 0) -> re.Pattern[str]:
    """`\\d` means 0-9 only, as in the TypeScript twin."""
    return re.compile(pattern, re.ASCII | flags)


# Separators between the digits of one number. Bounded, so a search stays linear.
_SEP = r"(?:[ \n\r|]{0,4}-)?[ \n\r|]{0,4}"
_GAP = r"(?:[ \n\r|]{0,4}-[ \n\r|]{0,4}|[ \n\r|]{1,4})"
# Not the middle of a longer number.
_HEAD = r"(?<!\d)(?<!\d-)"
_TAIL = r"(?!\d)(?!-\d)"

_RESIDENT_WORD = _rule(r"주민|외국인|resident|rrn|jumin", re.IGNORECASE)
_PASSPORT_WORD = _rule(r"여권|passport", re.IGNORECASE)
_LICENCE_WORD = _rule(r"면허|licen[cs]e", re.IGNORECASE)
_CARD_WORD = _rule(r"카드|card", re.IGNORECASE)
_ACCOUNT_WORD = _rule(r"계좌|통장|account|은행|뱅크|bank", re.IGNORECASE)
_HEALTH_WORD = _rule(r"건강 ?보험|insurance|insured", re.IGNORECASE)
_SHORT_BANK = _rule(r"(?:국민|신한|하나|우리|기업|농협|수협|신협|새마을|우체국|씨티|케이|토스|카카오|부산|대구|광주|전북|경남|제주|산업)[ :|\n]{0,3}\Z")
# How far before a number its word may stand.
_CONTEXT = 12


def _before(text: str, start: int) -> str:
    """The text before a number, line ends and table bars not counted."""
    return text[max(0, start - 60):start].replace("\n", "").replace("\r", "").replace("|", "")[-_CONTEXT - 8:]


def _nearest(words: re.Pattern[str], lead: str) -> float:
    near = inf
    for match in words.finditer(lead):
        distance = len(lead) - match.end()
        if distance <= _CONTEXT:
            near = distance
    return near


_DIGIT = _rule(r"\d")


def _digits_at(text: str, start: int, end: int) -> list[int]:
    return [match.start() for match in _DIGIT.finditer(text, start, end)]


def _only_digits(value: str) -> str:
    return "".join(_DIGIT.findall(value))


def _is_birthday(six: str, seventh: str, now: datetime) -> bool:
    """A day that exists, has come and is at most 100 years back. Seventh digit 1, 2, 5, 6: 19yy; 3, 4, 7, 8: 20yy."""
    if not "1" <= seventh <= "8":
        return False
    year = (1900 if seventh in "1256" else 2000) + int(six[:2])
    try:
        return date(year, int(six[2:4]), int(six[4:6])) <= now.date() and year >= now.year - 100
    except ValueError:
        return False


_COMPANY_KINDS = {"11", "12", "13", "14", "15", "21", "22", "31"}


def _is_company(digits: str) -> bool:
    """A company's registration number has the same form: court, kind of company, serial, check digit."""
    total = sum(int(digit) * (1 + at % 2) for at, digit in enumerate(digits[:12]))
    return "11" <= digits[:2] <= "28" and digits[4:6] in _COMPANY_KINDS and (total + int(digits[12])) % 10 == 0


def _is_clock(digits: str, now: datetime) -> bool:
    """A clock reading in milliseconds or microseconds."""
    if len(digits) not in (13, 16):
        return False
    millis = int(digits) / 1000 if len(digits) == 16 else int(digits)
    return abs(millis - now.timestamp() * 1000) < 400 * 86_400_000


def _luhn(digits: str) -> bool:
    total = 0
    for index, digit in enumerate(reversed(digits)):
        value = int(digit) * (1 + index % 2)
        total += value - 9 if value > 9 else value
    return total % 10 == 0


_RESIDENT = _rule(rf"{_HEAD}(\d{{6}}|\d\d[ -]\d\d[ -]\d\d|\d(?:[ \n\r|-]{{1,3}}\d){{5}}){_SEP}\d(?:{_SEP}\d){{6}}{_TAIL}")
_BACK_HALF = _rule(r"뒷 ?자리[^\d\n]{0,8}(?<!\d)([1-8]\d{6})(?!\d)")
_ONE_BY_ONE = _rule(r"\d \d \d")
# Digits with any mix of blanks, line ends and signs between them. Possessive, so a search stays linear.
_LOOSE = _rule(r"(?<!\d)\d(?:[ \n\r|._~/-]{0,8}\d)*+")
_LOOSE_SIGNS = _rule(r"[ \n\r|._~/-]+")
_WRITTEN_DATE = _rule(r"(?:19|20)\d\d[ -]{1,3}(?:0?[1-9]|1[0-2])[ -]{1,3}(?:0?[1-9]|[12]\d|3[01])(?!\d)")
_LOOSE_PHONE = _rule(r"0(?:1[016789]|2|[3-6][1-5]|70|80|50\d)\d{7,8}")


def _loose(text: str, least: int) -> Iterator[tuple[re.Match[str], list[int]]]:
    """Each run of at least `least` digits, with the places of its first 14: they stand within its first 130 characters."""
    for match in _LOOSE.finditer(text):
        if match.end() - match.start() >= least:
            places = _digits_at(text, match.start(), min(match.end(), match.start() + 130))[:14]
            if len(places) >= least:
                yield match, places


def _behind(text: str, words: re.Pattern[str], count: int) -> Iterator[tuple[re.Match[str], list[int], float]]:
    """A run of exactly `count` digits behind the word of its kind."""
    for match, places in _loose(text, count) if words.search(text) else ():
        near = _nearest(words, _before(text, match.start()))
        if len(places) == count and near <= _CONTEXT:
            yield match, places, near


def _residents(text: str, now: datetime) -> list[_Found]:
    found = []
    for match in _RESIDENT.finditer(text):
        start, end = match.span()
        digits = _only_digits(match[0])
        # Digits typed one by one that go on to either side are a longer number.
        if _ONE_BY_ONE.match(match[0]) and (_rule(r"\d \Z").search(text[max(0, start - 2):start]) or _rule(r" \d").match(text, end)):
            continue
        near = _nearest(_RESIDENT_WORD, _before(text, start))
        plain = _is_birthday(digits, digits[6], now) and not _is_company(digits) and not (len(match[0]) == 13 and _is_clock(digits, now))
        if near <= _CONTEXT or plain:
            found.append(_Found("RESIDENT_NUMBER", start, end, _digits_at(text, start, end)[-6:], near))
    for match, places in _loose(text, 13):
        start, end = match.start(), places[12] + 1
        digits = "".join(text[place] for place in places[:13])
        near = _nearest(_RESIDENT_WORD, _before(text, start))
        # Without its word the run has to be these 13 digits and no more: a column of a table goes on.
        plain = len(places) == 13 and _is_birthday(digits, digits[6], now) and not _is_company(digits) and not _is_clock(digits, now)
        if near <= _CONTEXT or plain:
            found.append(_Found("RESIDENT_NUMBER", start, end, places[7:13], near))
    for match in _BACK_HALF.finditer(text):
        start, end = match.span(1)
        lead = text[max(0, start - 40):start]
        if _nearest(_RESIDENT_WORD, lead) <= 40 or "주민" in lead or "외국인" in lead:
            found.append(_Found("RESIDENT_NUMBER", start, end, _digits_at(text, start + 1, end), 0))
    return found


_PASSPORT = _rule(r"(?<![A-Za-z0-9])[MSROD](?: ?\d{4} ?\d{4}|\d{3}[A-Z]\d{4})(?![A-Za-z0-9])")
_PASSPORT_NAMED = _rule(r"(?<![A-Za-z0-9])(?:[A-Za-z]{1,2} ?\d{3,4} ?\d{4}|[A-Za-z]\d{3}[A-Za-z]\d{4}|\d{9})(?![A-Za-z0-9])")
# The machine readable line of a passport.
_MRZ = _rule(r"(?<![A-Z0-9<])[A-Z][A-Z0-9<]{8,10}[A-Z]{3}\d{7}[MFX<]\d{7}[A-Z0-9<]{0,30}")
_VERSION_DATE = _rule(r"\D20\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])")


def _passport(text: str, match: re.Match[str], near: float) -> _Found:
    """All letters and digits but the first are hidden."""
    start, end = match.span()
    return _Found("PASSPORT", start, end, [index for index in range(start + 1, end) if text[index] != " "], near)


def _passports(text: str) -> list[_Found]:
    found = [_passport(text, match, 0) for match in _MRZ.finditer(text)]
    for match in _PASSPORT.finditer(text):
        # M20240101 is a version or a date, unless the word passport stands before it.
        if not _VERSION_DATE.fullmatch(match[0]):
            found.append(_passport(text, match, _nearest(_PASSPORT_WORD, _before(text, match.start()))))
    for match in _PASSPORT_NAMED.finditer(text):
        near = _nearest(_PASSPORT_WORD, _before(text, match.start()))
        if near <= _CONTEXT:
            found.append(_passport(text, match, near))
    for match, places, near in _behind(text, _PASSPORT_WORD, 9):
        if not _WRITTEN_DATE.match(match[0]):
            found.append(_Found("PASSPORT", *match.span(), places[1:], near))
    return found


# What a word alone names is not masked when it reads as two dates or as a phone number with the country code.
_DATE = (r"(?:(?:19|20)\d\d[ \n-]{1,5}(?:0?[1-9]|1[0-2])(?:[ \n-]{1,5}(?:0?[1-9]|[12]\d|3[01]))?(?!\d)"
         r"|(?:19|20)\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))")
_TWO_DATES = _rule(rf"{_DATE}[ \n-]{{1,7}}{_DATE}")
_PHONE_82 = _rule(r"82[ -]{1,3}0?(?:1[016789]|2|[3-6][1-5]|70|80|50\d)[ -]{0,3}\d{3,4}[ -]{0,3}\d{4}")


def _not_a_number(written: str) -> bool:
    return bool(_TWO_DATES.fullmatch(written) or _PHONE_82.fullmatch(written))


_LICENCE = _rule(rf"{_HEAD}(?:1[1-9]|2[0-8]){_GAP}\d\d{_GAP}\d{{6}}{_GAP}\d\d{_TAIL}")
_LICENCE_REGION = _rule(r"(?:서울|부산|대구|인천|광주|대전|울산|경기|강원|충북|충남|전북|전남|경북|경남|제주)[ -]{0,3}"
    rf"(\d\d{_GAP}\d{{6}}{_GAP}\d\d){_TAIL}")
_LICENCE_BARE = _rule(rf"{_HEAD}\d{{12}}{_TAIL}")


def _licence(text: str, start: int, end: int, keep: int, near: float) -> _Found:
    return _Found("DRIVER_LICENCE", start, end, _digits_at(text, start, end)[keep:], near)


def _licences(text: str) -> list[_Found]:
    found = [_licence(text, *match.span(), 2, _nearest(_LICENCE_WORD, _before(text, match.start()))) for match in _LICENCE.finditer(text)]
    found += [_licence(text, *match.span(1), 0, 0) for match in _LICENCE_REGION.finditer(text)]
    for match in _LICENCE_BARE.finditer(text):
        near = _nearest(_LICENCE_WORD, _before(text, match.start()))
        if near <= _CONTEXT and not _not_a_number(match[0]):
            found.append(_licence(text, *match.span(), 2, near))
    return found


_CARD = _rule(rf"{_HEAD}(?<!\+)(?:\d{{14,16}}|\d{{4}}{_GAP}\d{{4}}{_GAP}\d{{4}}{_GAP}\d{{4}}"
    rf"|\d{{4}}{_GAP}\d{{6}}{_GAP}\d{{4,5}}|\d(?:[ \n\r|-]\d){{15}}){_TAIL}")
# A card issued here: 16 digits from 9 in four groups of four count with a wrong check digit too.
_LOCAL_CARD = _rule(r"9\d{3}(?:[ -]\d{4}){3}")
_DATE_TIME = _rule(r"20\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?:[01]\d|2[0-3])[0-5]\d[0-5]\d")


def _cards(text: str, now: datetime) -> list[_Found]:
    found = []
    for match in _CARD.finditer(text):
        start, end = match.span()
        digits = _only_digits(match[0])
        near = _nearest(_CARD_WORD, _before(text, start))
        if (near <= _CONTEXT or _LOCAL_CARD.fullmatch(match[0])
                or (_luhn(digits) and not _DATE_TIME.fullmatch(digits) and not _is_clock(digits, now))):
            found.append(_Found("CARD", start, end, _digits_at(text, start, end)[:-4], near))
    return found


# Only a colon, a particle or "번호" may stand between these words and their value.
_LINK_WORD = r"(?:번호)?[ \n\r|:=]{0,4}(?:[는은이가][ ]{0,2})?"
_CODES = (_rule(rf"(?:cvc2?|cvv2?){_LINK_WORD}(\d{{3,4}}){_TAIL}", re.IGNORECASE), _rule(rf"(?:유효 ?기간|valid ?thru|good ?thru|expiry){_LINK_WORD}"
                rf"((?:0[1-9]|1[0-2])(?:[ ]{{0,2}}-[ ]{{0,2}}(?:20)?\d\d|\d\d)){_TAIL}", re.IGNORECASE))


def _card_codes(text: str) -> list[_Found]:
    return [_Found("CARD_CODE", *match.span(1), _digits_at(text, *match.span(1)), 0) for rule in _CODES for match in rule.finditer(text)]


_ACCOUNT = _rule(rf"{_HEAD}\d{{1,16}}(?:(?:-[ ]?\n?| )\d{{1,16}}){{0,7}}{_TAIL}")
_PHONE = _rule(r"(?:01[016789]-?\d{3,4}-?\d{4}|0(?:2|[3-6][1-5]|70|80|50\d)-\d{3,4}-\d{4})")
_COMPANY_NUMBER = _rule(r"\d{3}-\d\d-\d{5}")
_WON = _rule(r" ?원")
# Beside a word for an account a line end parts the groups of one number too.
_ACCOUNT_LINES = _rule(rf"{_HEAD}\d{{1,16}}(?:(?:-[ ]?\n?| ?\r?\n ?| )\d{{1,16}}){{0,7}}{_TAIL}")


def _is_company_number(written: str) -> bool:
    """A company's registration number (3-2-5) has a check digit."""
    if not _COMPANY_NUMBER.fullmatch(written):
        return False
    digits = [int(digit) for digit in _only_digits(written)]
    total = sum(weight * digit for weight, digit in zip((1, 3, 7, 1, 3, 7, 1, 3, 5), digits, strict=False))
    return (10 - (total + digits[8] * 5 // 10) % 10) % 10 == digits[9]


def _accounts(text: str, hidden: set[int]) -> list[_Found]:
    found = []
    crossing = _ACCOUNT_LINES.finditer(text) if "\n" in text and _ACCOUNT_WORD.search(text) else ()
    lines = (match for match in crossing
             if len(match[0]) >= 10 and "\n" in match[0] and _nearest(_ACCOUNT_WORD, _before(text, match.start())) <= _CONTEXT)
    for match in (*_ACCOUNT.finditer(text), *lines):
        start, end = match.span()
        if end - start < 10:
            continue
        written = match[0].replace(" ", "").replace("\r", "").replace("\n", "")
        if (not 10 <= len(_only_digits(written)) <= 16 or _PHONE.fullmatch(written) or _not_a_number(match[0])
                or _is_company_number(written)
                # An amount is written whole; a number with 원 behind it and parted into groups is no amount.
                or (written == match[0] and "-" not in written and _WON.match(text, end)) or (start and text[start - 1] == "+")):
            continue
        lead = _before(text, start)
        near = _nearest(_ACCOUNT_WORD, lead)
        if near > _CONTEXT and "-" in written and _SHORT_BANK.search(lead):
            near = 0
        # A word after the number: not where another word before it and that word's own rule name the number.
        others = (_RESIDENT_WORD, _PASSPORT_WORD, _LICENCE_WORD, _CARD_WORD, _HEALTH_WORD)
        if near > _CONTEXT and not (any(_nearest(words, lead) <= _CONTEXT for words in others) and hidden.intersection(range(start, end))):
            word = _ACCOUNT_WORD.search(text[end:end + _CONTEXT + 8].split("\n")[0])
            if word and word.start() <= _CONTEXT:
                near = word.start()
        if near <= _CONTEXT:
            found.append(_Found("ACCOUNT", start, end, _digits_at(text, start, end)[:-3], near))
    return found


_HEALTH = _rule(rf"{_HEAD}\d-?\d{{10}}{_TAIL}")


def _insurances(text: str) -> list[_Found]:
    found = []
    for match in _HEALTH.finditer(text):
        near = _nearest(_HEALTH_WORD, _before(text, match.start()))
        if near <= _CONTEXT and not _not_a_number(match[0]):
            found.append(_Found("HEALTH_INSURANCE", *match.span(), _digits_at(text, *match.span()), near))
    for match, places, near in _behind(text, _HEALTH_WORD, 11):
        if not _LOOSE_PHONE.fullmatch(_LOOSE_SIGNS.sub("", match[0])) and not _not_a_number(_LOOSE_SIGNS.sub("-", match[0])):
            found.append(_Found("HEALTH_INSURANCE", *match.span(), places, near))
    return found


def _search(text: str, now: datetime) -> list[_Found]:
    found = [*_residents(text, now), *_passports(text), *_licences(text), *_cards(text, now), *_card_codes(text), *_insurances(text)]
    return [*found, *_accounts(text, {place for find in found for place in find.hide})]


def _order(find: _Found) -> int:
    return SENSITIVE_KINDS.index(find.kind)


def _settle(found: list[_Found]) -> list[_Found]:
    """Of the finds on the same digits, the one that hides most gives the mask and the one whose word is nearest the kind."""
    groups: list[list[_Found]] = []
    reach = 0
    for find in sorted(found, key=lambda item: (item.start, _order(item))):
        if not groups or find.start >= reach:
            groups.append([])
        groups[-1].append(find)
        reach = max(reach, find.end)
    return [replace(max(group, key=lambda item: len(item.hide)),
                    kind=min(group, key=lambda item: (item.near, _order(item))).kind) for group in groups]


_PERCENT = _rule(r"%([0-9a-fA-F]{2})")
_PERCENTS = _rule(r"(?:%[0-9a-fA-F]{2})+")
_LINK_SIGN = _rule(r"(?<=\d)[._~](?=\d{7}(?!\d))")


def _percent_decoded(raw: str) -> str:
    """The one character of the Basic Multilingual Plane these percent signs stand for, else nothing."""
    if not _PERCENTS.fullmatch(raw):
        return ""
    try:
        decoded = unquote_to_bytes(raw).decode("utf-8")
    except UnicodeDecodeError:
        return ""
    return decoded if len(decoded) == 1 and ord(decoded) < 0x10000 else ""


def _decode_link(folded: _Folded, view: str, start: int, end: int) -> _Folded:
    """A link with its percent-encoding read: each decoded character remembers the three or more it stood for."""
    link = view[start:end]
    chars: list[str] = []
    at, to = list[int](), list[int]()
    coded: set[int] = set()
    index = 0
    while index < len(link):
        head = _PERCENT.match(link, index)
        if head:
            lead = int(head[1], 16)
            size = 1 if lead < 0x80 else 4 if lead >= 0xF0 else 3 if lead >= 0xE0 else 2
            raw = link[index:index + 3 * size]
            if decoded := _percent_decoded(raw):
                coded.add(len(chars))
                chars.append(decoded.translate(_TABLE))
                at.append(folded.at[start + index])
                to.append(folded.to[start + index + len(raw) - 1])
                index += len(raw)
                continue
        chars.append(link[index])
        at.append(folded.at[start + index])
        to.append(folded.to[start + index])
        index += 1
    return _Folded(_LINK_SIGN.sub("-", "".join(chars)), at, to, coded)


_IN_LINK = _rule(r"(?<![^/?=&#;])\d{6}-\d{7}(?![^/?=&#;])")
_PARAMETER = _rule(r"[?&#;]([^=/?&#;]{1,40})=([^&#;]{1,200})")
_NAMED = tuple((_rule(pattern, re.IGNORECASE), word) for pattern, word in (
    (r"rrn|jumin|resident|주민", "주민 "), (r"passport|여권", "여권 "), (r"licen[cs]e|면허", "운전면허 "), (r"card|카드", "카드 "),
    (r"account|계좌", "계좌 "), (r"insurance|건강보험", "건강보험 "), (r"cvc|cvv", "cvc "),))


def _moved(find: _Found, by: int) -> _Found:
    return replace(find, start=find.start + by, end=find.end + by, hide=[place + by for place in find.hide])


def _beside(view: str, near: list[tuple[int, int]], now: datetime) -> list[_Found]:
    """The finds of the parted text that reach such a place. Only the text around each is searched again."""
    found = []
    for start, end in near:
        low = max(0, start - _AROUND)
        moved = (_moved(find, low) for find in _search(view[low:end + _AROUND], now))
        found += [find for find in moved if find.start <= end and find.end >= start]
    return found


def _in_link(link: str, now: datetime) -> list[_Found]:
    """In a link only a number that stands alone with its sign, or one its parameter names."""
    found = []
    for match in _IN_LINK.finditer(link):
        digits = _only_digits(match[0])
        if _is_birthday(digits, digits[6], now) and not _is_company(digits):
            found.append(_Found("RESIDENT_NUMBER", *match.span(), _digits_at(link, *match.span())[-6:], 0))
    for match in _PARAMETER.finditer(link):
        word = next((word for name, word in _NAMED if name.search(match[1])), None)
        if word is None:
            continue
        shift = match.start(2) - len(word)
        found += [_moved(find, shift) for find in _search(word + match[2], now)]
    return found


def _cuts(folded: _Folded, finds: Iterable[_Found]) -> list[tuple[int, int, int]]:
    """(from, to, stars) in the original: one "*" for a character, one for each character of an encoded one."""
    return [(folded.at[place], folded.to[place], folded.to[place] - folded.at[place] if place in folded.coded else 1)
            for find in finds for place in find.hide]


_LINK = re.compile(r"""https?://[^\s"'<>()\[\]{}|`,]+""")  # ends at white space, a quote, a bracket, a bar or a comma
# An id a program made. Its digit groups can read as a card or a registration number.
_UUID = _rule(r"(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])", re.IGNORECASE)
_ANY_DIGIT = re.compile(r"\d")


def _blanked(view: str) -> str:
    """The text the other rules search: they do not look into a link or an id."""
    return _UUID.sub(_blank, _LINK.sub(_blank, view))


def _blank(match: re.Match[str]) -> str:
    return "\x01" * len(match[0])


def mask_sensitive(text: str, now: datetime | None = None) -> tuple[str, list[str]]:
    """The text with its sensitive numbers hidden, and which kinds were found."""
    if not _ANY_DIGIT.search(text):
        return text, []
    moment = now or datetime.now(UTC)
    folded = _fold(text)
    views = [folded.text] if folded.parted == folded.text else [folded.text, folded.parted]
    kinds: set[str] = set()
    cuts: list[tuple[int, int, int]] = []
    for link in _LINK.finditer(folded.text):
        decoded = [_decode_link(folded, view, *link.span()) for view in views]
        finds = _settle([find for each in decoded for find in _in_link(each.text, moment)])
        kinds.update(find.kind for find in finds)
        cuts += _cuts(decoded[0], finds)
    finds = _settle([*_search(_blanked(folded.text), moment), *_beside(_blanked(folded.parted), folded.near, moment)])
    kinds.update(find.kind for find in finds)
    cuts += _cuts(folded, finds)
    parts: list[str] = []
    at = 0
    for start, end, stars in sorted(cuts, key=lambda cut: cut[0]):
        if start < at:
            continue
        parts += [text[at:start], "*" * stars]
        at = end
    parts.append(text[at:])
    return "".join(parts), [kind for kind in SENSITIVE_KINDS if kind in kinds]


def mask_sensitive_numbers(text: str, now: datetime | None = None) -> str:
    return mask_sensitive(text, now)[0]
