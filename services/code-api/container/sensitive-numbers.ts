/**
 * The one rule for sensitive numbers: they are masked before anything is stored. The Python twin is
 * services/ai/src/app/domain/sensitive_numbers.py; both pass sensitive-number-vectors.json.
 * This file imports nothing: the web copies it as it is.
 *
 * A text is first folded (full-width and other digits to 0-9, every sign between digits to "-", invisible
 * characters left out), searched in the folded form and masked in the original: each hidden digit or letter
 * becomes one "*", everything between them stays.
 */

export const SENSITIVE_KINDS = ["RESIDENT_NUMBER", "PASSPORT", "DRIVER_LICENCE", "CARD", "CARD_CODE", "ACCOUNT", "HEALTH_INSURANCE"] as const;
export type SensitiveKind = (typeof SENSITIVE_KINDS)[number];
export type Masked = { text: string; kinds: Array<SensitiveKind> };

/** Indexes are of the folded text. `near`: how far the word that names the kind stands, Infinity without one. */
type Found = { kind: SensitiveKind; start: number; end: number; hide: Array<number>; near: number };
/** `at[i]`..`to[i]`: where folded character i stands in the original. `coded`: it was percent-encoded there. */
type Folded = { text: string; at: Array<number> | Int32Array; to: Array<number> | Int32Array; coded: Set<number>; /** The same text where the signs that may stand between two numbers part them. */ parted: string; near: Array<Span> };
type Span = { from: number; to: number };

const INVISIBLE = /[\u200b-\u200d\u2060\ufeff\u00ad]/u;
const DASH = /[\u2010-\u2015\u2212\u30fc\ufe58\ufe63\uff70]/u;
const SPACE = /[\t\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/u;

const foldChar = (char: string): string => {
  const code = char.codePointAt(0) ?? 0;
  if (code < 128) {return code === 9 ? " " : char;}
  if (code >= 0xff_01 && code <= 0xff_5e) {return String.fromCharCode(code - 0xfe_e0);}
  if (code >= 0x1_d7_ce && code <= 0x1_d7_ff) {return String((code - 0x1_d7_ce) % 10);}
  if (code >= 0x6_60 && code <= 0x6_69) {return String(code - 0x6_60);}
  if (code >= 0x6_f0 && code <= 0x6_f9) {return String(code - 0x6_f0);}
  if (DASH.test(char)) {return "-";}
  if (code === 0xb7 || code === 0x30_fb || code === 0x20_24) {return ".";}
  if (code === 0x22_15) {return "/";}
  if (code === 0x22_3c || code === 0x30_1c) {return "~";}
  return SPACE.test(char) ? " " : char;
};

/** Every character that the fold changes or leaves out is one of these. */
const FOLDABLE = /[\t\u00a0\u00ad\u00b7\u0660-\u0669\u06f0-\u06f9\u1680\u2000-\u2015\u2024\u202f\u205f\u2060\u2212\u2215\u223c\u3000\u301c\u30fb\u30fc\ufe58\ufe63\ufeff\uff01-\uff5e\uff70\ud800-\udfff]/;
const BETWEEN = /(?<=\d {0,3})[._~/](?= {0,3}\d)/g;
// A dot parts numbers only beside a number with its own dash or space: a decimal stays one number.
const DOT = /(?<=\d)\.(?=\d)/g;
const DASHED_BEFORE = /\d[ -]\d{1,16}$/;
const DASHED_BEHIND = /^\d{1,16}[ -]\d/;
// No number shorter than 9 digits is hidden by its neighbour, so without one beside a sign one search is enough.
const LONG_BESIDE = /(?:\d[ \n\r|-]{0,8}){8}\d {0,3}[._~/] {0,3}\d|\d {0,3}[._~/] {0,3}(?:\d[ \n\r|-]{0,8}){8}\d/g;
// For the look at a number's length only: an encoded digit is that digit, any other code a sign.
const CODE = /%(?:3(\d)|[0-9a-fA-F]{2})/g;
// Text searched on each side of a place: the word of a number and the rest of it stand within this.
const AROUND = 200;
/** Where to search the parted text, close places taken together. */
const places = (plain: string): Array<Span> => {
  const out: Array<Span> = [];
  const read = plain.replaceAll(CODE, (code: string, digit?: string) => "-".repeat(code.length - 1) + (digit ?? "-"));
  for (const match of read.matchAll(LONG_BESIDE)) {
    const to = match.index + match[0].length;
    const last = out.at(-1);
    if (last && match.index - last.to <= 2 * AROUND) {last.to = to;} else {out.push({ from: match.index, to });}
  }
  return out;
};
const part = (text: string): string => text.replaceAll(DOT, (dot: string, at: number) =>
  (DASHED_BEFORE.test(text.slice(Math.max(0, at - 20), at)) || DASHED_BEHIND.test(text.slice(at + 1, at + 40)) ? dot : "-"));
/** `text` with the signs between digits read as dashes, `parted` with those that may stand between two numbers left. */
const views = (plain: string) => {
  const text = plain.replaceAll(BETWEEN, "-");
  const near = text === plain ? [] : places(plain);
  return { text, parted: near.length ? part(plain) : text, near };
};

const fold = (text: string): Folded => {
  // Most texts have none: the places stay as they are, without a list built character by character.
  if (!FOLDABLE.test(text)) {
    const at = new Int32Array(text.length).map((_, index) => index);
    return { ...views(text), at, to: at.map((place) => place + 1), coded: new Set() };
  }
  const chars: Array<string> = [];
  const at: Array<number> = [];
  const to: Array<number> = [];
  let index = 0;
  for (const char of text) {
    const end = index + char.length;
    if (!INVISIBLE.test(char)) {
      const folded = foldChar(char);
      // A character outside the folded digits may take two units; each keeps its own place.
      for (let unit = 0; unit < folded.length; unit += 1) { chars.push(folded.charAt(unit)); at.push(index + unit); to.push(folded.length === 1 ? end : index + unit + 1); }
    }
    index = end;
  }
  return { ...views(chars.join("")), at, to, coded: new Set() };
};

// Separators between the digits of one number. Bounded, so a search stays linear.
const SEP = String.raw`(?:[ \n\r|]{0,4}-)?[ \n\r|]{0,4}`;
const GAP = String.raw`(?:[ \n\r|]{0,4}-[ \n\r|]{0,4}|[ \n\r|]{1,4})`;
/** Not the middle of a longer number. */
const HEAD = String.raw`(?<!\d)(?<!\d-)`;
const TAIL = String.raw`(?!\d)(?!-\d)`;

const WORDS: Readonly<Record<"RESIDENT" | "PASSPORT" | "LICENCE" | "CARD" | "ACCOUNT" | "HEALTH", RegExp>> = {
  RESIDENT: /주민|외국인|resident|rrn|jumin/gi, PASSPORT: /여권|passport/gi, LICENCE: /면허|licen[cs]e/gi,
  CARD: /카드|card/gi, ACCOUNT: /계좌|통장|account|은행|뱅크|bank/gi, HEALTH: /건강 ?보험|insurance|insured/gi,
};
const SHORT_BANK = /(?:국민|신한|하나|우리|기업|농협|수협|신협|새마을|우체국|씨티|케이|토스|카카오|부산|대구|광주|전북|경남|제주|산업)[ :|\n]{0,3}$/;
/** How far before a number its word may stand. */
const CONTEXT = 12;

/** The text before a number, line ends and table bars not counted. */
const before = (text: string, start: number): string => text.slice(Math.max(0, start - 60), start).replaceAll(/[\n\r|]/g, "").slice(-CONTEXT - 8);

const nearest = (words: RegExp, lead: string): number => {
  let near = Infinity;
  for (const match of lead.matchAll(words)) {
    const distance = lead.length - match.index - match[0].length;
    if (distance <= CONTEXT) {near = distance;}
  }
  return near;
};

/** Where the digits of text[start, end) stand. */
const digitsAt = (text: string, start: number, end: number): Array<number> => {
  const places: Array<number> = [];
  for (let index = start; index < end; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 48 && code <= 57) {places.push(index);}
  }
  return places;
};

const onlyDigits = (value: string): string => value.replaceAll(/\D/g, "");

/** A day that exists, has come and is at most 100 years back. Seventh digit 1, 2, 5, 6: 19yy; 3, 4, 7, 8: 20yy. */
const isBirthday = (six: string, seventh: string, now: Date): boolean => {
  if (seventh < "1" || seventh > "8") {return false;}
  const year = ("1256".includes(seventh) ? 1900 : 2000) + Number(six.slice(0, 2));
  const month = Number(six.slice(2, 4));
  const date = Number(six.slice(4, 6));
  const day = new Date(Date.UTC(year, month - 1, date));
  return day.getUTCMonth() === month - 1 && day.getUTCDate() === date && day.getTime() <= now.getTime() && year >= now.getUTCFullYear() - 100;
};

const COMPANY_KINDS = new Set(["11", "12", "13", "14", "15", "21", "22", "31"]);

/** A company's registration number has the same form: court, kind of company, serial, check digit. */
const isCompany = (digits: string): boolean => {
  const total = Array.from(digits.slice(0, 12), (digit, at) => Number(digit) * (1 + at % 2)).reduce((sum, value) => sum + value, 0);
  return digits >= "11" && digits < "29" && COMPANY_KINDS.has(digits.slice(4, 6)) && (total + Number(digits[12])) % 10 === 0;
};

/** A clock reading in milliseconds or microseconds. */
const isClock = (digits: string, now: Date): boolean => {
  const millis = digits.length === 16 ? Number(digits) / 1000 : Number(digits);
  return (digits.length === 13 || digits.length === 16) && Math.abs(millis - now.getTime()) < 400 * 86_400_000;
};

const luhn = (digits: string): boolean => {
  let total = 0;
  for (let index = 0; index < digits.length; index += 1) {
    const value = Number(digits[digits.length - 1 - index]) * (1 + index % 2);
    total += value > 9 ? value - 9 : value;
  }
  return total % 10 === 0;
};

const RESIDENT = new RegExp(String.raw`${HEAD}(\d{6}|\d\d[ -]\d\d[ -]\d\d|\d(?:[ \n\r|-]{1,3}\d){5})${SEP}\d(?:${SEP}\d){6}${TAIL}`, "g");
const BACK_HALF = /뒷 ?자리[^\d\n]{0,8}(?<!\d)([1-8]\d{6})(?!\d)/g;

// Digits with any mix of blanks, line ends and signs between them.
const LOOSE = /(?<!\d)\d(?:[ \n\r|._~/-]{0,8}\d)*/g;
const LOOSE_SIGNS = /[ \n\r|._~/-]+/g;
const WRITTEN_DATE = /^(?:19|20)\d\d[ -]{1,3}(?:0?[1-9]|1[0-2])[ -]{1,3}(?:0?[1-9]|[12]\d|3[01])(?!\d)/;
const LOOSE_PHONE = /^0(?:1[016789]|2|[3-6][1-5]|70|80|50\d)\d{7,8}$/;

type Run = { start: number; end: number; written: string; places: Array<number> };
const says = (words: RegExp, text: string): boolean => text.search(words) >= 0;
/** Each run of at least `least` digits, with the places of its first 14: they stand within its first 130 characters. */
const loose = (text: string, least: number): Array<Run> => Array.from(text.matchAll(LOOSE))
  .filter((match) => match[0].length >= least)
  .map((match) => ({ start: match.index, end: match.index + match[0].length, written: match[0], places: digitsAt(text, match.index, Math.min(match.index + match[0].length, match.index + 130)).slice(0, 14) }))
  .filter((run) => run.places.length >= least);

/** A run of exactly `count` digits behind the word of its kind. */
const behind = (text: string, words: RegExp, count: number): Array<Run & { near: number }> => (says(words, text) ? loose(text, count) : [])
  .map((run) => ({ ...run, near: nearest(words, before(text, run.start)) }))
  .filter((run) => run.places.length === count && run.near <= CONTEXT);

const residents = (text: string, now: Date): Array<Found> => {
  const found: Array<Found> = [];
  for (const match of text.matchAll(RESIDENT)) {
    const start = match.index;
    const end = start + match[0].length;
    const digits = onlyDigits(match[0]);
    // Digits typed one by one that go on to either side are a longer number.
    if (/^\d \d \d/.test(match[0]) && (/\d $/.test(text.slice(Math.max(0, start - 2), start)) || /^ \d/.test(text.slice(end, end + 2)))) {continue;}
    const near = nearest(WORDS.RESIDENT, before(text, start));
    const plain = isBirthday(digits, digits.charAt(6), now) && !isCompany(digits) && !(match[0].length === 13 && isClock(digits, now));
    if (near <= CONTEXT || plain) {found.push({ kind: "RESIDENT_NUMBER", start, end, hide: digitsAt(text, start, end).slice(-6), near });}
  }
  for (const { start, places } of loose(text, 13)) {
    const digits = places.slice(0, 13).map((place) => text.charAt(place)).join("");
    const near = nearest(WORDS.RESIDENT, before(text, start));
    // Without its word the run has to be these 13 digits and no more: a column of a table goes on.
    const plain = places.length === 13 && isBirthday(digits, digits.charAt(6), now) && !isCompany(digits) && !isClock(digits, now);
    if (near <= CONTEXT || plain) {found.push({ kind: "RESIDENT_NUMBER", start, end: (places[12] ?? start) + 1, hide: places.slice(7, 13), near });}
  }
  for (const match of text.matchAll(BACK_HALF)) {
    const end = match.index + match[0].length;
    const start = end - (match[1] ?? "").length;
    if (nearest(WORDS.RESIDENT, text.slice(Math.max(0, start - 40), start)) <= 40 || /주민|외국인/.test(text.slice(Math.max(0, start - 40), start))) {
      found.push({ kind: "RESIDENT_NUMBER", start, end, hide: digitsAt(text, start + 1, end), near: 0 });
    }
  }
  return found;
};

/** Letters and digits of a passport number: all but the first are hidden. */
const lettersAt = (text: string, start: number, end: number): Array<number> =>
  Array.from({ length: end - start - 1 }, (_, at) => start + 1 + at).filter((index) => text[index] !== " ");

const PASSPORT = /(?<![A-Za-z0-9])[MSROD](?: ?\d{4} ?\d{4}|\d{3}[A-Z]\d{4})(?![A-Za-z0-9])/g;
const PASSPORT_NAMED = /(?<![A-Za-z0-9])(?:[A-Za-z]{1,2} ?\d{3,4} ?\d{4}|[A-Za-z]\d{3}[A-Za-z]\d{4}|\d{9})(?![A-Za-z0-9])/g;
/** The machine readable line of a passport. */
const MRZ = /(?<![A-Z0-9<])[A-Z][A-Z0-9<]{8,10}[A-Z]{3}\d{7}[MFX<]\d{7}[A-Z0-9<]{0,30}/g;

const passports = (text: string): Array<Found> => {
  const found: Array<Found> = [];
  const add = (start: number, value: string, near: number): void => {
    found.push({ kind: "PASSPORT", start, end: start + value.length, hide: lettersAt(text, start, start + value.length), near });
  };
  for (const match of text.matchAll(MRZ)) {add(match.index, match[0], 0);}
  for (const match of text.matchAll(PASSPORT)) {
    // M20240101 is a version or a date, unless the word passport stands before it.
    if (!/^\D20\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/.test(match[0])) {add(match.index, match[0], nearest(WORDS.PASSPORT, before(text, match.index)));}
  }
  for (const match of text.matchAll(PASSPORT_NAMED)) {
    const near = nearest(WORDS.PASSPORT, before(text, match.index));
    if (near <= CONTEXT) {add(match.index, match[0], near);}
  }
  for (const { start, end, written, places, near } of behind(text, WORDS.PASSPORT, 9)) {
    if (!WRITTEN_DATE.test(written)) {found.push({ kind: "PASSPORT", start, end, hide: places.slice(1), near });}
  }
  return found;
};

// What a word alone names is not masked when it reads as two dates or as a phone number with the country code.
const DATE = String.raw`(?:(?:19|20)\d\d[ \n-]{1,5}(?:0?[1-9]|1[0-2])(?:[ \n-]{1,5}(?:0?[1-9]|[12]\d|3[01]))?(?!\d)|(?:19|20)\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))`;
const TWO_DATES = new RegExp(String.raw`^${DATE}[ \n-]{1,7}${DATE}$`);
const PHONE_82 = /^82[ -]{1,3}0?(?:1[016789]|2|[3-6][1-5]|70|80|50\d)[ -]{0,3}\d{3,4}[ -]{0,3}\d{4}$/;
const notANumber = (written: string): boolean => TWO_DATES.test(written) || PHONE_82.test(written);

const LICENCE = new RegExp(String.raw`${HEAD}(?:1[1-9]|2[0-8])${GAP}\d\d${GAP}\d{6}${GAP}\d\d${TAIL}`, "g");
const LICENCE_REGION = new RegExp(String.raw`(?:서울|부산|대구|인천|광주|대전|울산|경기|강원|충북|충남|전북|전남|경북|경남|제주)[ -]{0,3}(\d\d${GAP}\d{6}${GAP}\d\d)${TAIL}`, "g");
const LICENCE_BARE = new RegExp(String.raw`${HEAD}\d{12}${TAIL}`, "g");

const licences = (text: string): Array<Found> => {
  const found: Array<Found> = [];
  const add = (start: number, end: number, keep: number, near: number): void => {
    found.push({ kind: "DRIVER_LICENCE", start, end, hide: digitsAt(text, start, end).slice(keep), near });
  };
  for (const match of text.matchAll(LICENCE)) {add(match.index, match.index + match[0].length, 2, nearest(WORDS.LICENCE, before(text, match.index)));}
  for (const match of text.matchAll(LICENCE_REGION)) {
    const end = match.index + match[0].length;
    add(end - (match[1] ?? "").length, end, 0, 0);
  }
  for (const match of text.matchAll(LICENCE_BARE)) {
    const near = nearest(WORDS.LICENCE, before(text, match.index));
    if (near <= CONTEXT && !notANumber(match[0])) {add(match.index, match.index + match[0].length, 2, near);}
  }
  return found;
};

const CARD = new RegExp(String.raw`${HEAD}(?<!\+)(?:\d{14,16}|\d{4}${GAP}\d{4}${GAP}\d{4}${GAP}\d{4}|\d{4}${GAP}\d{6}${GAP}\d{4,5}|\d(?:[ \n\r|-]\d){15})${TAIL}`, "g");

/** A card issued here: 16 digits from 9 in four groups of four count with a wrong check digit too. */
const LOCAL_CARD = /^9\d{3}(?:[ -]\d{4}){3}$/;

const cards = (text: string, now: Date): Array<Found> => {
  const found: Array<Found> = [];
  for (const match of text.matchAll(CARD)) {
    const start = match.index;
    const end = start + match[0].length;
    const digits = onlyDigits(match[0]);
    const near = nearest(WORDS.CARD, before(text, start));
    const dated = /^20\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?:[01]\d|2[0-3])[0-5]\d[0-5]\d$/.test(digits);
    if (near <= CONTEXT || LOCAL_CARD.test(match[0]) || (luhn(digits) && !dated && !isClock(digits, now))) {
      found.push({ kind: "CARD", start, end, hide: digitsAt(text, start, end).slice(0, -4), near });
    }
  }
  return found;
};

// Only a colon, a particle or "번호" may stand between these words and their value.
const LINK_WORD = String.raw`(?:번호)?[ \n\r|:=]{0,4}(?:[는은이가][ ]{0,2})?`;
const CODES = [
  new RegExp(String.raw`(?:cvc2?|cvv2?)${LINK_WORD}(\d{3,4})${TAIL}`, "gi"),
  new RegExp(String.raw`(?:유효 ?기간|valid ?thru|good ?thru|expiry)${LINK_WORD}((?:0[1-9]|1[0-2])(?:[ ]{0,2}-[ ]{0,2}(?:20)?\d\d|\d\d))${TAIL}`, "gi"),
];

const cardCodes = (text: string): Array<Found> => CODES.flatMap((rule) => Array.from(text.matchAll(rule), (match): Found => {
  const end = match.index + match[0].length;
  const start = end - (match[1] ?? "").length;
  return { kind: "CARD_CODE", start, end, hide: digitsAt(text, start, end), near: 0 };
}));

const ACCOUNT = new RegExp(String.raw`${HEAD}\d{1,16}(?:(?:-[ ]?\n?| )\d{1,16}){0,7}${TAIL}`, "g");
const PHONE = /^(?:01[016789]-?\d{3,4}-?\d{4}|0(?:2|[3-6][1-5]|70|80|50\d)-\d{3,4}-\d{4})$/;
const COMPANY_NUMBER = /^\d{3}-\d\d-\d{5}$/;
/** Beside a word for an account a line end parts the groups of one number too. */
const ACCOUNT_LINES = new RegExp(String.raw`${HEAD}\d{1,16}(?:(?:-[ ]?\n?| ?\r?\n ?| )\d{1,16}){0,7}${TAIL}`, "g");

/** A company's registration number (3-2-5) has a check digit. */
const isCompanyNumber = (written: string): boolean => {
  if (!COMPANY_NUMBER.test(written)) {return false;}
  const digits = Array.from(onlyDigits(written), Number);
  const weights = [1, 3, 7, 1, 3, 7, 1, 3, 5];
  const total = weights.reduce((sum, weight, at) => sum + weight * (digits[at] ?? 0), Math.floor((digits[8] ?? 0) * 5 / 10));
  return (10 - total % 10) % 10 === digits[9];
};

const accounts = (text: string, hidden: ReadonlySet<number>): Array<Found> => {
  const found: Array<Found> = [];
  const crossing = text.includes("\n") && says(WORDS.ACCOUNT, text) ? Array.from(text.matchAll(ACCOUNT_LINES)) : [];
  const lines = crossing.filter((match) => match[0].length >= 10 && match[0].includes("\n") && nearest(WORDS.ACCOUNT, before(text, match.index)) <= CONTEXT);
  for (const match of [...text.matchAll(ACCOUNT), ...lines]) {
    if (match[0].length < 10) {continue;}
    const start = match.index;
    const end = start + match[0].length;
    const written = match[0].replaceAll(/[ \r\n]/g, "");
    const count = onlyDigits(written).length;
    // An amount is written whole; a number with 원 behind it and parted into groups is no amount.
    const amount = written === match[0] && !written.includes("-") && /^ ?원/.test(text.slice(end, end + 2));
    if (count < 10 || count > 16 || PHONE.test(written) || notANumber(match[0]) || isCompanyNumber(written) || amount || text[start - 1] === "+") {continue;}
    const lead = before(text, start);
    let near = nearest(WORDS.ACCOUNT, lead);
    if (near > CONTEXT && written.includes("-") && SHORT_BANK.test(lead)) {near = 0;}
    // A word after the number: not where another word before it and that word's own rule name the number.
    if (near > CONTEXT && !([WORDS.RESIDENT, WORDS.PASSPORT, WORDS.LICENCE, WORDS.CARD, WORDS.HEALTH].some((words) => nearest(words, lead) <= CONTEXT) && digitsAt(text, start, end).some((place) => hidden.has(place)))) {
      const after = text.slice(end, end + CONTEXT + 8).split("\n")[0] ?? "";
      const word = after.search(new RegExp(WORDS.ACCOUNT.source, "i"));
      if (word >= 0 && word <= CONTEXT) {near = word;}
    }
    if (near <= CONTEXT) {found.push({ kind: "ACCOUNT", start, end, hide: digitsAt(text, start, end).slice(0, -3), near });}
  }
  return found;
};

const HEALTH = new RegExp(String.raw`${HEAD}\d-?\d{10}${TAIL}`, "g");

const insurances = (text: string): Array<Found> => {
  const found: Array<Found> = [];
  for (const match of text.matchAll(HEALTH)) {
    const near = nearest(WORDS.HEALTH, before(text, match.index));
    const end = match.index + match[0].length;
    if (near <= CONTEXT && !notANumber(match[0])) {found.push({ kind: "HEALTH_INSURANCE", start: match.index, end, hide: digitsAt(text, match.index, end), near });}
  }
  for (const { start, end, written, places, near } of behind(text, WORDS.HEALTH, 11)) {
    if (!LOOSE_PHONE.test(written.replaceAll(LOOSE_SIGNS, "")) && !notANumber(written.replaceAll(LOOSE_SIGNS, "-"))) {found.push({ kind: "HEALTH_INSURANCE", start, end, hide: places, near });}
  }
  return found;
};

const search = (text: string, now: Date): Array<Found> => {
  const found = [...residents(text, now), ...passports(text), ...licences(text), ...cards(text, now), ...cardCodes(text), ...insurances(text)];
  return [...found, ...accounts(text, new Set(found.flatMap((find) => find.hide)))];
};

/** Of the finds on the same digits, the one that hides most gives the mask and the one whose word is nearest the kind. */
const settle = (found: Array<Found>): Array<Found> => {
  const order = (find: Found): number => SENSITIVE_KINDS.indexOf(find.kind);
  const sorted = Array.from(found).sort((a, b) => a.start - b.start || order(a) - order(b));
  const out: Array<Found> = [];
  let group: Array<Found> = [];
  let reach = 0;
  const close = (): void => {
    if (!group.length) {return;}
    const widest = group.reduce((best, find) => (find.hide.length > best.hide.length ? find : best));
    const named = group.reduce((best, find) => (find.near < best.near || (find.near === best.near && order(find) < order(best)) ? find : best));
    out.push({ ...widest, kind: named.kind });
    group = [];
  };
  for (const find of sorted) {
    if (find.start >= reach) {close();}
    group.push(find);
    reach = Math.max(reach, find.end);
  }
  close();
  return out;
};

const percentDecoded = (raw: string): string => {
  try {
    return decodeURIComponent(raw);
  } catch {
    return "";
  }
};

/** A link with its percent-encoding read: each decoded character remembers the three or more it stood for. */
const decodeLink = (folded: Folded, view: string, from: number, to: number): Folded => {
  const starts: Array<number> = [];
  const ends: Array<number> = [];
  const coded = new Set<number>();
  const chars: Array<string> = [];
  const link = view.slice(from, to);
  const push = (char: string, start: number, end: number): void => { chars.push(char); starts.push(start); ends.push(end); };
  let index = 0;
  while (index < link.length) {
    const head = /^%([0-9a-fA-F]{2})/.exec(link.slice(index, index + 3));
    if (head) {
      const lead = Number.parseInt(head[1] ?? "", 16);
      const size = lead < 0x80 ? 1 : lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : 2;
      const raw = link.slice(index, index + 3 * size);
      const decoded = percentDecoded(raw);
      if (decoded.length === 1) {
        coded.add(chars.length);
        push(foldChar(decoded), folded.at[from + index] ?? 0, folded.to[from + index + raw.length - 1] ?? 0);
        index += raw.length;
        continue;
      }
    }
    push(link.charAt(index), folded.at[from + index] ?? 0, folded.to[from + index] ?? 0);
    index += 1;
  }
  const read = chars.join("").replaceAll(/(?<=\d)[._~](?=\d{7}(?!\d))/g, "-");
  return { text: read, parted: read, at: starts, to: ends, coded };
};

const IN_LINK = /(?<![^/?=&#;])\d{6}-\d{7}(?![^/?=&#;])/g;
const PARAMETER = /[?&#;]([^=/?&#;]{1,40})=([^&#;]{1,200})/g;
const NAMED: ReadonlyArray<[RegExp, string]> = [
  [/rrn|jumin|resident|주민/i, "주민 "], [/passport|여권/i, "여권 "], [/licen[cs]e|면허/i, "운전면허 "], [/card|카드/i, "카드 "],
  [/account|계좌/i, "계좌 "], [/insurance|건강보험/i, "건강보험 "], [/cvc|cvv/i, "cvc "],
];

const moved = (find: Found, by: number): Found => ({ ...find, start: find.start + by, end: find.end + by, hide: find.hide.map((place) => place + by) });

/** The finds of the parted text that reach such a place. Only the text around each is searched again. */
const beside = (view: string, near: ReadonlyArray<Span>, now: Date): Array<Found> => near.flatMap(({ from, to }) => {
  const low = Math.max(0, from - AROUND);
  return search(view.slice(low, to + AROUND), now).map((find) => moved(find, low)).filter((find) => find.start <= to && find.end >= from);
});

/** In a link only a number that stands alone with its sign, or one its parameter names. */
const inLink = (link: string, now: Date): Array<Found> => {
  const found: Array<Found> = [];
  for (const match of link.matchAll(IN_LINK)) {
    const digits = onlyDigits(match[0]);
    const end = match.index + match[0].length;
    if (isBirthday(digits, digits.charAt(6), now) && !isCompany(digits)) {
      found.push({ kind: "RESIDENT_NUMBER", start: match.index, end, hide: digitsAt(link, match.index, end).slice(-6), near: 0 });
    }
  }
  for (const match of link.matchAll(PARAMETER)) {
    const word = NAMED.find(([name]) => name.test(match[1] ?? ""))?.[1];
    if (!word) {continue;}
    const value = match[2] ?? "";
    const shift = match.index + match[0].length - value.length - word.length;
    found.push(...search(word + value, now).map((find) => moved(find, shift)));
  }
  return found;
};

/** A link ends at white space, a quote, a bracket, a bar or a comma. */
const LINK = /https?:\/\/[^\s"'<>()[\]{}|`,]+/g;

/** An id a program made. Its digit groups can read as a card or a registration number. */
const UUID = /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/gi;

type Cut = { from: number; to: number; stars: number };
const cutsOf = (folded: Folded, finds: Array<Found>, cuts: Array<Cut>): void => {
  for (const place of finds.flatMap((find) => find.hide)) {
    const from = folded.at[place] ?? 0;
    const to = folded.to[place] ?? 0;
    // One "*" for a character, however many units it takes; one for each character of an encoded one.
    cuts.push({ from, to, stars: folded.coded.has(place) ? to - from : 1 });
  }
};

/** The text the other rules search: they do not look into a link or an id. */
const blank = (found: string): string => "\u0001".repeat(found.length);
const blanked = (view: string): string => view.replaceAll(LINK, blank).replaceAll(UUID, blank);

export const maskSensitive = (text: string, now: Date = new Date()): Masked => {
  if (!/\p{Nd}/u.test(text)) {return { text, kinds: [] };}
  const folded = fold(text);
  const kinds = new Set<SensitiveKind>();
  const cuts: Array<Cut> = [];
  const read = folded.parted === folded.text ? [folded.text] : [folded.text, folded.parted];
  for (const link of folded.text.matchAll(LINK)) {
    const decoded = read.map((view) => decodeLink(folded, view, link.index, link.index + link[0].length));
    const finds = settle(decoded.flatMap((each) => inLink(each.text, now)));
    for (const find of finds) {kinds.add(find.kind);}
    cutsOf(decoded[0] ?? folded, finds, cuts);
  }
  const finds = settle([...search(blanked(folded.text), now), ...beside(blanked(folded.parted), folded.near, now)]);
  for (const find of finds) {kinds.add(find.kind);}
  cutsOf(folded, finds, cuts);
  const parts: Array<string> = [];
  let at = 0;
  for (const cut of Array.from(cuts).sort((a, b) => a.from - b.from)) {
    if (cut.from < at) {continue;}
    parts.push(text.slice(at, cut.from), "*".repeat(cut.stars));
    at = cut.to;
  }
  parts.push(text.slice(at));
  return { text: parts.join(""), kinds: SENSITIVE_KINDS.filter((kind) => kinds.has(kind)) };
};

export const maskSensitiveNumbers = (text: string, now: Date = new Date()): string => maskSensitive(text, now).text;

/** The same for every string inside a JSON text, but those under a `kept` name. No JSON or nothing found: the text as it came. */
export const maskSensitiveNumbersInJson = (raw: string, kept: ReadonlySet<string> = new Set()): string => {
  if (!/\p{Nd}|\\u/u.test(raw)) {return raw;}
  let found = false;
  try {
    const parsed: unknown = JSON.parse(raw, (key, value: unknown) => {
      if (typeof value !== "string" || kept.has(key)) {return value;}
      const masked = maskSensitiveNumbers(value);
      found ||= masked !== value;
      return masked;
    });
    return found ? JSON.stringify(parsed) : raw;
  } catch {
    return raw;
  }
};
