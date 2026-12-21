import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { errorForLog } from "../src/observability.ts";

const SRC = new URL("../src/", import.meta.url);

test("a database error keeps only its SQLSTATE, constraint and table", () => {
  const error = Object.assign(
    new Error('duplicate key value violates unique constraint "users_email_key" Key (email)=(someone@example.com)'),
    { code: "23505", constraint: "users_email_key", table: "users" },
  );
  assert.equal(errorForLog(error), "database error 23505 constraint=users_email_key table=users");
  assert.equal(errorForLog(error).includes("someone@example.com"), false);
});

test("a plain error is redacted", () => {
  assert.equal(errorForLog(new Error("token=abc123secret")), "token=***");
});

test("a non-error value is logged as text", () => {
  assert.equal(errorForLog("boom"), "boom");
});

const consoleBlocks = (text: string): Array<{ line: number; block: string }> => {
  const lines = text.split("\n");
  const blocks: Array<{ line: number; block: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].includes("console.")) {continue;}
    const block: Array<string> = [];
    for (let j = i; j < Math.min(i + 7, lines.length); j++) {
      block.push(lines[j]);
      if (lines[j].includes(");")) {break;}
    }
    blocks.push({ line: i + 1, block: block.join("\n") });
  }
  return blocks;
};

test("core-api console logs never print a raw error message", () => {
  const findings: Array<string> = [];
  const files = readdirSync(SRC, { recursive: true, encoding: "utf8" });
  for (const file of files) {
    if (!file.endsWith(".ts") || file === "observability.ts") {continue;}
    const text = readFileSync(new URL(file, SRC), "utf8");
    for (const { line, block } of consoleBlocks(text)) {
      if (/\.message|String\((error|err|e)\)/.test(block)) {findings.push(`${file}:${line}`);}
    }
  }
  assert.deepEqual(findings, []);
});