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

const matches = (text: string, pattern: RegExp): Array<string> => text.match(pattern) ?? [];

export const messageLang = (text: string): Lang | null => {
  const said = (text || "").replaceAll(SKIP, " ");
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