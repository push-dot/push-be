/**
 * A masked line never overwrites the real one. The model reads files with their numbers masked (egress.ts, own-key.ts)
 * and may write what it read back: before a write, an edit or a patch reaches the disk, each masked number in the new
 * text becomes the one of the same file again, or the change is refused.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { maskSensitiveNumbers } from "./sensitive-numbers.ts";

export const REFUSED = "this line holds a hidden number; leave it unchanged";

/** A number with its separators, masked or not. A passport's letters come first. */
const TOKEN = /(?:[A-Z]{1,2})?[\p{Nd}*](?:[ \t\-–—−ー.·/_~]{0,3}[\p{Nd}*])*/gu;

/** A mask, not `2**10` and not the `********` of a password. */
const looksHidden = (token: string): boolean =>
  (token.match(/\*/g)?.length ?? 0) >= 4 && /\p{Nd}|^[A-Z]/u.test(token);

/** What each token of the masked file stands for in the real one. */
function behind(present: string) {
  const masked = maskSensitiveNumbers(present);
  const reals = new Map<string, Set<string>>();
  // Digits outside the basic plane are two units and mask to one "*": the places no longer match, so nothing is put back.
  if (masked.length !== present.length) {return { masked, reals };}
  for (const found of masked.matchAll(TOKEN)) {
    const token = found[0];
    if (!token.includes("*")) {continue;}
    const real = present.slice(found.index, found.index + token.length);
    reals.set(token, (reals.get(token) ?? new Set()).add(real));
  }
  return { masked, reals };
}

/** `text` with the real numbers of `present` in place of the masked ones. */
export function restore(text: string, present: string): string {
  if (!text.includes("*")) {return text;}
  const { reals } = behind(present);
  return text.replaceAll(TOKEN, (token) => {
    if (!token.includes("*")) {return token;}
    const fits = reals.get(token);
    if (!fits) {
      if (looksHidden(token)) {throw new Error(REFUSED);}
      return token;
    }
    const [only, ...more] = fits;
    if (only === undefined || more.length) {throw new Error(REFUSED);}
    return only;
  });
}

/** The text an edit looks for: the real text behind it when the masked file holds it once. */
function sought(text: string, present: string): string {
  const { masked } = behind(present);
  const at = masked.indexOf(text);
  return text.includes("*") && masked.length === present.length && at !== -1 && at === masked.lastIndexOf(text)
    ? present.slice(at, at + text.length)
    : restore(text, present);
}

const contentOf = (path: string): string => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
};

const HEADER = /^(?=\*\*\* (?:Add|Update|Delete) File: |\*\*\* End Patch)/m;
const FILE_OF = /^\*\*\* (?:Add|Update) File: (.*)/;

/** What the file tools and bash are called with (OpenCode 1.19.6). */
export type ToolArgs = Partial<Record<"filePath" | "content" | "oldString" | "newString" | "patchText" | "command", string>>;

/** Changes the arguments of a tool that writes files. Throws when a masked number has no one real number. */
export function guard(tool: string, args: ToolArgs, directory: string): void {
  const { filePath, content, oldString, newString, patchText, command } = args;
  // A commit message is the model's own text, and it leaves with the branch.
  if (tool === "bash" && typeof command === "string" && /\bgit\b[\s\S]*\bcommit\b/.test(command)) {
    args.command = maskSensitiveNumbers(command);
  }
  if (tool === "apply_patch" && typeof patchText === "string") {
    args.patchText = patchText.split(HEADER).map((part) => {
      const file = FILE_OF.exec(part)?.[1];
      return file === undefined ? part : restore(part, contentOf(resolve(directory, file.trim())));
    }).join("");
    return;
  }
  if ((tool !== "write" && tool !== "edit") || typeof filePath !== "string") {return;}
  const present = contentOf(resolve(directory, filePath));
  if (typeof content === "string") {args.content = restore(content, present);}
  if (typeof oldString === "string") {args.oldString = sought(oldString, present);}
  if (typeof newString === "string") {args.newString = restore(newString, present);}
}
