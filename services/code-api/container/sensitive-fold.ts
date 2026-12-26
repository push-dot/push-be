/**
 * How sensitive-numbers.ts reads a text: the folding of its characters and the reading of a link. The Python twin is
 * services/ai/src/app/domain/sensitive_fold.py. This file imports nothing: the web copies it beside the rule.
 */

/** `at[i]`..`to[i]`: where folded character i stands in the original. `coded`: it was percent-encoded there. */
export type Folded = { text: string; at: Array<number> | Int32Array; to: Array<number> | Int32Array; coded: Set<number>; /** The same text where the signs that may stand between two numbers part them. */ parted: string; near: Array<Span> };
export type Span = { from: number; to: number };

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
export const AROUND = 200;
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

export const fold = (text: string): Folded => {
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
      for (let unit = 0; unit < folded.length; unit += 1) {
        chars.push(folded.charAt(unit));
        at.push(index + unit);
        to.push(folded.length === 1 ? end : index + unit + 1);
      }
    }
    index = end;
  }
  return { ...views(chars.join("")), at, to, coded: new Set() };
};

const percentDecoded = (raw: string): string => {
  try {
    return decodeURIComponent(raw);
  } catch {
    return "";
  }
};

/** A link with its percent-encoding read: each decoded character remembers the three or more it stood for. */
export const decodeLink = (folded: Folded, view: string, from: number, to: number): Folded => {
  const starts: Array<number> = [];
  const ends: Array<number> = [];
  const coded = new Set<number>();
  const chars: Array<string> = [];
  const link = view.slice(from, to);
  const push = (char: string, start: number, end: number): void => {
    chars.push(char);
    starts.push(start);
    ends.push(end);
  };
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
  return { text: read, parted: read, near: [], at: starts, to: ends, coded };
};
