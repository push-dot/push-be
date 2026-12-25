import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import codes from "../error-codes.json" with { type: "json" };

const TABLE: Record<string, { status: Array<number> }> = codes;
const ROOT = new URL("../../../", import.meta.url).pathname;
const DIRS = ["services/core-api/src", "services/gateway/src", "services/code-api/src", "services/ai/src/app"];
const PATTERNS = [
  /(?:HttpError|errorResponse)\(\s*(\d{3}),\s*"([A-Z_]+)"/g,
  /_error\(send,\s*(\d{3}),\s*"([A-Z_]+)"/g,
  /DomainError\((\d{3}),\s*"?([A-Z_]+)/g,
];
// The ai constant VALIDATION holds the code VALIDATION_ERROR.
// oxlint-disable-next-line quality/no-known-value-widening -- looked up with any string
const ALIAS: Record<string, string> = { VALIDATION: "VALIDATION_ERROR" };

const files = (dir: string): Array<string> => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  if (statSync(path).isDirectory()) {return files(path);}
  return /\.(ts|py)$/.test(name) ? [path] : [];
});

test("every error code a service sends is in error-codes.json with that status", () => {
  const missing = new Set<string>();
  for (const file of DIRS.flatMap((dir) => files(join(ROOT, dir)))) {
    const text = readFileSync(file, "utf8");
    for (const re of PATTERNS) {
      for (const [, status, raw] of text.matchAll(re)) {
        const code = ALIAS[raw] ?? raw;
        if (!TABLE[code]?.status.includes(Number(status))) {missing.add(`${code} ${status} ${file.slice(ROOT.length)}`);}
      }
    }
  }
  assert.deepEqual([...missing].sort(), []);
});