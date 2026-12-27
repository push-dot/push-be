import { AROUND } from "../../../packages/contracts/src/sensitive-fold.ts";
import { maskSensitiveNumbers } from "../../../packages/contracts/src/sensitive-numbers.ts";

/**
 * One run's answer, in parts. A number can be cut between two parts, so only the tail that can still
 * grow stays until the next part or the end of the run. Masking reads the parts alone, joined directly,
 * and joined with the blank line the summary uses. A star in any of those readings stays.
 */

/** A word after an account is read at most this far (`CONTEXT` is 12, and the slice adds 8). */
const LATE = 20;

const LONG = 10;

const RUN = /\p{Nd}(?:[\s|._~/\-–—−ー·]*\p{Nd})*/gu;

const SIGN = /[\s|._~/\-–—−ー·]/;

const digit = (char: string): boolean => /\p{Nd}/u.test(char);

/**
 * Characters at the end that a later part can still turn into a mask.
 * An open run of digits, signs, blanks and line ends, plus one or two passport letters in front of it.
 * A run of 10 or more digits that ended within the last 20 characters, because a word after it can still name it.
 */
const held = (text: string): number => {
  let at = text.length;
  while (at > 0 && (digit(text.charAt(at - 1)) || SIGN.test(text.charAt(at - 1)))) {at -= 1;}
  let from = text.length;
  if (/\p{Nd}/u.test(text.slice(at))) {
    from = at;
    const stop = Math.max(0, at - 2);
    while (from > stop && /[A-Za-z]/.test(text.charAt(from - 1))) {from -= 1;}
    if (from > 0 && /[A-Za-z]/.test(text.charAt(from - 1))) {from = at;}
  }
  let late = 0;
  for (const match of text.matchAll(RUN)) {
    const count = match[0].replaceAll(/\P{Nd}/gu, "").length;
    const end = match.index + match[0].length;
    if (count >= LONG && end >= text.length - LATE) {late = Math.max(late, text.length - match.index);}
  }
  return Math.max(text.length - from, late);
};

const starAt = (masked: string, raw: string, index: number): boolean =>
  masked.length === raw.length && masked.charAt(index) === "*";

/** Each part, with a star wherever any reading of the joined answer has one. Length-changing masks keep the part's own stars. */
const maskParts = (parts: ReadonlyArray<string>): Array<string> => {
  const direct = parts.join("");
  const spaced = parts.join("\n\n");
  const directMask = maskSensitiveNumbers(direct);
  const spacedMask = maskSensitiveNumbers(spaced);
  let directAt = 0;
  let spacedAt = 0;
  return parts.map((part, index) => {
    const alone = maskSensitiveNumbers(part);
    const same = alone.length === part.length;
    let out = "";
    for (let place = 0; place < part.length; place += 1) {
      const star = (same && alone.charAt(place) === "*")
        || starAt(directMask, direct, directAt + place)
        || starAt(spacedMask, spaced, spacedAt + place);
      out += star ? "*" : part.charAt(place);
    }
    directAt += part.length;
    spacedAt += part.length;
    if (index < parts.length - 1) {spacedAt += 2;}
    return same ? out : alone;
  });
};

/**
 * Holds the raw parts of one run and returns each part once, masked, when it can no longer grow.
 * Of the parts already sent, only the last `AROUND` characters stay. `beside` reads at most that far
 * before a place, so anything older cannot change a character that is still held.
 */
export class AnswerMask {
  private readonly pending: Array<string> = [];
  private sent = "";

  /** The parts that are now complete. A part still inside the held tail is not among them. */
  push(part: string): Array<string> {
    this.pending.push(part);
    return this.release(false);
  }

  /** The parts still held. Called when the run ends, fails, stops or times out. */
  end(): Array<string> {
    return this.release(true);
  }

  private release(flush: boolean): Array<string> {
    const raw = this.pending.join("");
    const limit = flush ? raw.length : raw.length - held(raw);
    const head = this.sent.length > 0 ? [this.sent] : [];
    const masked = maskParts([...head, ...this.pending]).slice(head.length);
    const out: Array<string> = [];
    let at = 0;
    let emit = 0;
    for (let index = 0; index < this.pending.length; index += 1) {
      const part = this.pending[index] ?? "";
      const end = at + part.length;
      if (end <= limit) {
        out.push(masked[index] ?? "");
        emit = index + 1;
      }
      at = end;
    }
    if (emit > 0) {
      this.sent = (this.sent + this.pending.slice(0, emit).join("")).slice(-AROUND);
      this.pending.splice(0, emit);
    }
    return out;
  }
}
