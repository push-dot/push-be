import { HIDDEN, REAL, REFUSAL } from "./stub.ts";

/** What the proof prints must show: both bash calls refused, the edit kept the real number and added the memo. */
export function judge(output: string, file: string): string | null {
  const hits = output.split(REFUSAL).length - 1;
  if (hits < 2) {return `the bash refusal was seen ${hits} times`;}
  if (file.includes(HIDDEN)) {return "a masked number was written";}
  if (!file.includes(REAL) || !file.includes("memo")) {return "the edit did not keep the real number";}
  return null;
}
