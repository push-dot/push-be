/**
 * Postgres refuses a zero character and half a surrogate pair, which text copied from a PDF or a cut-off emoji can hold.
 * The first is taken out and the second becomes U+FFFD. The Python twin is services/ai/src/app/domain/storable.py.
 */
export const storableText = (text: string): string => text.replaceAll("\0", "").replaceAll(/\p{Surrogate}/gu, "\uFFFD");

/** A password, code, token or signature is compared or checked as it came. */
const AS_TYPED = /password|token|secret|signature|signed|receipt|verifier|nonce|code$|^state$/i;

// Valid JSON can hold either only as an escape, so a text without one is not parsed at all.
const ESCAPED = /\\u(?:0000|d[89a-f])/i;

/** The same for every string inside a JSON text. The text itself comes back when nothing in it changes or it is no JSON. */
export const storableJson = (raw: string): string => {
  if (!ESCAPED.test(raw)) {return raw;}
  try {
    const parsed: unknown = JSON.parse(raw);
    const cleaned = JSON.stringify(parsed, (key, value: unknown) => {
      if (AS_TYPED.test(key)) {return value;}
      if (typeof value === "string") {return storableText(value);}
      if (typeof value !== "object" || value === null || Array.isArray(value)) {return value;}
      return Object.fromEntries(Object.entries(value).map(([name, item]) => [storableText(name), item]));
    });
    return cleaned === JSON.stringify(parsed) ? raw : cleaned;
  } catch {
    return raw;
  }
};

/** The same for every query value. */
export const storableUrl = (url: URL): URL => {
  if (!url.search.includes("%00")) {return url;}
  const cleaned = new URL(url);
  cleaned.search = new URLSearchParams([...url.searchParams].map(([key, value]) =>
    [storableText(key), AS_TYPED.test(key) ? value : storableText(value)])).toString();
  return cleaned;
};
