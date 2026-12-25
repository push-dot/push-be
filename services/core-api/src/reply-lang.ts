// The language of one chat turn: the user's own message first, then the request/user locale.
// Same rule as services/ai/src/app/harness/reply_lang.py, so the queued status speaks the
// language the AI service will answer in.

export type Lang = "en" | "ko";

const SKIP = /https?:\/\/\S+|\S+@\S+|`[^`]*`/g;
const HANGUL = /[가-힣]/g;
const WORD = /[A-Za-z][A-Za-z'’]*/g;
// Words an English sentence has and a Korean sentence full of English job terms does not.
const ENGLISH = new Set([
  "a", "an", "the", "to", "for", "my", "me", "i", "you", "your", "is", "are", "was", "do",
  "does", "did", "can", "could", "should", "would", "will", "what", "how", "why", "when",
  "where", "which", "who", "this", "that", "these", "with", "of", "in", "on", "at", "from",
  "and", "or", "please", "show", "make", "write", "find", "help", "give", "tell", "plan",
  "start", "create", "build", "check", "review", "rewrite", "fix", "it", "not", "hello", "hi",
  "thanks", "yes",
]);
const ENOUGH_WORDS = 4;
// A wish for the reply language: "reply in Korean", "English please.", "영어로 답해 줘".
// The language of a document or a translation is not one.
const ASKED = new RegExp(
  String.raw`\b(?:reply|answer|respond|write back|speak|talk|explain(?: (?:to me|this|it))?)` +
    String.raw` in (korean|english)\b` +
    String.raw`|\b(?:in )?(korean|english),? please(?=\s*(?:[.!?\n]|$))` +
    String.raw`|(한국어|한글|영어)로(?!\s*(?:된|쓴|적힌))(?:(?!한국어|한글|영어|말고|번역)[^.!?\n]){0,10}?` +
    "(?:답(?!장)|대답|말해|말씀|설명(?!서)|알려|얘기|이야기|응답)",
  "gi",
);
const NEGATED_BEFORE = /(?:\bnot|n['’]t|\bdont|\bnever|\bstop)(?: +[A-Za-z]+){0,3} *$/i;
const NEGATED_AFTER = /^[가-힣]{0,3}?지(?:는)? *(?:마|말|않)/;
// "Write my resume in English, please" names the document's language, not the reply's.
const DOCUMENT_SENTENCE =
  /(?:\b(?:resume|cv|cover letter|portfolio|document|into|translate)\b|résumé)[^.!?\n]*$/i;
// A wish stands at the start or the end of a long text, not inside a pasted posting.
const REQUEST_CHARS = 300;

const matches = (text: string, pattern: RegExp): Array<string> => text.match(pattern) ?? [];

// The language the text asks to be answered in; the last wish counts.
const askedLang = (said: string): Lang | null => {
  let found: Lang | null = null;
  for (const wish of said.matchAll(ASKED)) {
    const end = wish.index + wish[0].length;
    if (wish.index >= REQUEST_CHARS && end <= said.length - REQUEST_CHARS) {
      continue;
    }
    const before = said.slice(0, wish.index);
    if (NEGATED_BEFORE.test(before) || NEGATED_AFTER.test(said.slice(end))) {
      continue;
    }
    if (wish[2] && DOCUMENT_SENTENCE.test(before)) {
      continue;
    }
    const named = (wish[1] ?? wish[2] ?? wish[3] ?? "").toLowerCase();
    found = named === "english" || named === "영어" ? "en" : "ko";
  }
  return found;
};

export const messageLang = (text: string): Lang | null => {
  const said = (text || "").replaceAll(SKIP, " ");
  const asked = askedLang(said);
  if (asked) {
    return asked;
  }
  const hangul = matches(said, HANGUL).length;
  const words = matches(said, WORD).map((word) => word.toLowerCase());
  const english = words.some((word) => ENGLISH.has(word));
  if (hangul) {
    // "Apply to 토스 frontend role" is English; "Frontend Engineer React 써줘" is Korean.
    return english && words.length > hangul ? "en" : "ko";
  }
  return english || words.length >= ENOUGH_WORDS ? "en" : null;
};

export const resolveLang = (text: string, hint: unknown): Lang =>
  messageLang(text) ?? (hint === "en" ? "en" : "ko");

export const waitingText = (lang: Lang): string => (lang === "en" ? "Waiting" : "대기 중");

export const aheadText = (lang: Lang, ahead: number): string =>
  lang === "en" ? `${ahead} ahead of you` : `앞에 ${ahead}개 대기`;