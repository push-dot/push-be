/**
 * A masked line never overwrites the real one. The model reads files with their numbers masked (egress.ts, own-key.ts)
 * and may write what it read back: before a write, an edit or a patch reaches the disk, each masked number in the new
 * text becomes the one of the same file again, or the change is refused. A bash command is the text that would write
 * the number, so a command that already holds a masked number is refused before it runs.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { maskSensitiveNumbers } from "./sensitive-numbers.ts";

export const REFUSED = "this line holds a hidden number; leave it unchanged";

export const BASH_REFUSED = "this command holds a hidden number; change the file with the edit tool, which keeps the real one";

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

/** How far around a token the mask still looks: `before` reads 60 characters, `AROUND` reads 200. */
const REACH = 240;

const FIRST_DIGITS = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"];

/** A passport can hide a letter. Digits are tried first. */
const FIRST_LETTERS = ["M", "A"];

const fill = (token: string, first: string): string => {
  const at = token.indexOf("*");
  return at < 0 ? token : token.slice(0, at) + first + token.slice(at + 1).replaceAll("*", "1");
};

/** The filled token, masked inside the command's reach, is the token the model sent. */
const sameSlice = (command: string, start: number, token: string, filled: string): boolean => {
  const from = Math.max(0, start - REACH);
  const to = Math.min(command.length, start + token.length + REACH);
  const lead = command.slice(from, start);
  const window = lead + filled + command.slice(start + token.length, to);
  const masked = maskSensitiveNumbers(window);
  return masked.length === window.length && masked.startsWith(token, lead.length);
};

const hiddenToken = (command: string, start: number, token: string): boolean => {
  if (!token.includes("*")) {return false;}
  for (const digit of FIRST_DIGITS) {
    if (sameSlice(command, start, token, fill(token, digit))) {return true;}
  }
  for (const letter of FIRST_LETTERS) {
    if (sameSlice(command, start, token, fill(token, letter))) {return true;}
  }
  return false;
};

const scan = (command: string): boolean => {
  if (!command.includes("*")) {return false;}
  for (const found of command.matchAll(TOKEN)) {
    if (hiddenToken(command, found.index, found[0])) {return true;}
  }
  return false;
};

/** Quotes and backslashes can split one masked number (`'900101-1''******'`, `900101-1\*\*`). */
const bareCommand = (command: string): string => command.replaceAll(/['"\\]/g, "");

/** A masked number our own rule would write, in the command or in the same command with quotes and slashes taken out. */
const holdsHidden = (command: string): boolean => {
  if (!command.includes("*")) {return false;}
  if (scan(command)) {return true;}
  const bare = bareCommand(command);
  return bare !== command && scan(bare);
};

/**
 * A plain `git commit -m` writes no file. Flags and the message value are allowed; another program, a path,
 * or a shell operator is not.
 */
const plainCommit = (command: string): boolean => {
  if (!/\bgit\b[\s\S]*\bcommit\b/.test(command)) {return false;}
  let bare = "";
  let quote: "'" | "\"" | null = null;
  for (let index = 0; index < command.length; index += 1) {
    const char = command.charAt(index);
    if (quote) {
      if (char === "\\" && quote === "\"") {index += 1; continue;}
      if (char === quote) {quote = null; bare += " MSG ";}
      continue;
    }
    if (char === "'" || char === "\"") {quote = char; continue;}
    bare += char;
  }
  if (/[|&;<>`$()\n\\]/.test(bare)) {return false;}
  let git = false;
  let commit = false;
  let message = false;
  let value = false;
  for (const word of bare.trim().split(/\s+/)) {
    if (!word) {continue;}
    if (value) {value = false; continue;}
    if (word === "git") {git = true; continue;}
    if (word === "commit") {commit = true; continue;}
    if (word === "--message" || word === "-m" || /^-[A-Za-z]*m$/.test(word)) {message = true; value = true; continue;}
    if (word.startsWith("-") && !word.startsWith("--")) {continue;}
    return false;
  }
  return git && commit && message && !value;
};

/** Changes the arguments of a tool that writes files. Throws when a masked number has no one real number. */
export function guard(tool: string, args: ToolArgs, directory: string): void {
  const { filePath, content, oldString, newString, patchText, command } = args;
  if (tool === "bash") {
    const sent: Array<string> = [];
    for (const value of Object.values(args)) {
      if (typeof value === "string") {sent.push(value);}
    }
    // A commit message is the model's own text, and it leaves with the branch. Decide from the command as it arrived.
    if (typeof command === "string" && /\bgit\b[\s\S]*\bcommit\b/.test(command)) {
      args.command = maskSensitiveNumbers(command);
    }
    for (const text of sent) {
      if (holdsHidden(text) && !(text === command && plainCommit(text))) {throw new Error(BASH_REFUSED);}
    }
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
