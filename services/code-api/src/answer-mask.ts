import { maskSensitiveNumbers } from "../../../packages/contracts/src/sensitive-numbers.ts";

/**
 * One run's answer, in parts. A number can be cut between two parts, so the tail that still holds a digit
 * stays until the next part or the end of the run. Masking reads the parts alone, joined directly, and joined
 * with the blank line the summary uses. A star in any of those readings stays. Earlier parts are context only.
 */

/** The last characters that can still grow into a number. `AROUND` in the rule is 200. */
const HOLD = 200;

const held = (text: string): number => {
  const tail = text.slice(-HOLD);
  const at = tail.search(/\p{Nd}/u);
  return at < 0 ? 0 : tail.length - at;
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
    for (let at = 0; at < part.length; at += 1) {
      const star = (same && alone.charAt(at) === "*")
        || starAt(directMask, direct, directAt + at)
        || starAt(spacedMask, spaced, spacedAt + at);
      out += star ? "*" : part.charAt(at);
    }
    directAt += part.length;
    spacedAt += part.length;
    if (index < parts.length - 1) {spacedAt += 2;}
    return same ? out : alone;
  });
};

/** Holds the raw parts of one run and returns each part once, masked, when it can no longer grow. */
export class AnswerMask {
  private readonly parts: Array<string> = [];
  private sent = 0;

  /** The parts that are now complete. A part still inside the held tail is not among them. */
  push(part: string): Array<string> {
    this.parts.push(part);
    return this.release(false);
  }

  /** The parts still held. Called when the run ends, fails, stops or times out. */
  end(): Array<string> {
    return this.release(true);
  }

  private release(flush: boolean): Array<string> {
    const raw = this.parts.join("");
    const limit = flush ? raw.length : raw.length - held(raw);
    const masked = maskParts(this.parts);
    const out: Array<string> = [];
    let at = 0;
    for (let index = 0; index < this.parts.length; index += 1) {
      const part = this.parts[index] ?? "";
      const end = at + part.length;
      if (index >= this.sent && end <= limit) {
        out.push(masked[index] ?? "");
        this.sent = index + 1;
      }
      at = end;
    }
    return out;
  }
}
