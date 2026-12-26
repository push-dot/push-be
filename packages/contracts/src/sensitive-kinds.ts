/** What the server does with the kinds the rule found. */
import { SENSITIVE_KINDS } from "./sensitive-numbers.ts";
import type { SensitiveKind } from "./sensitive-numbers.ts";

/** What is stored as the reason an original is gone. No number: it held a file nobody had read. */
export const removalReason = (kinds: ReadonlyArray<SensitiveKind>): "RESIDENT_NUMBER" | "SENSITIVE_NUMBER" | "HOLDS_FILES" => {
  if (!kinds.length) {return "HOLDS_FILES";}
  return kinds.every((kind) => kind === "RESIDENT_NUMBER") ? "RESIDENT_NUMBER" : "SENSITIVE_NUMBER";
};

/** Kinds from several places, each once and in the order above. */
export const joinKinds = (...lists: ReadonlyArray<ReadonlyArray<string>>): Array<SensitiveKind> =>
  SENSITIVE_KINDS.filter((kind) => lists.some((list) => list.includes(kind)));

/** The kinds in the answer of a file check. An AI service from before the key only ever found resident numbers. */
export const checkedKinds = (kinds: unknown, found: boolean): Array<SensitiveKind> => {
  const named = Array.isArray(kinds) ? joinKinds(kinds.map(String)) : [];
  return found && !named.length ? ["RESIDENT_NUMBER"] : named;
};
