import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { errorForLog } from "../src/error-log.ts";
import { HttpError } from "../src/http.ts";
import { observabilityConfig, reportError, sentryOptions } from "../src/observability.ts";

const SERVICES = ["core-api", "gateway", "code-api", "browser-worker"];
const VALUES = ["010-1234-5678", "01098765432", "someone@example.com", "900101-1234567", "s3cret-token-value-0001", "저는 결제 서버의 오류율을 낮췄습니다"];
const TEXT = VALUES.join(" / ");

const caught = (run: () => void): Error => {
  try { run(); } catch (error) { if (error instanceof Error) {return error;} }
  throw new Error("nothing was thrown");
};

const ERRORS = {
  database: Object.assign(new Error(`duplicate key value violates "users_phone_key" Key (phone)=(${TEXT})`),
    { code: "23505", constraint: "users_phone_key", table: "users", detail: `Key (phone)=(${TEXT}) already exists.` }),
  json: caught(() => { JSON.parse(`{${TEXT}`); }),
  validation: new HttpError(400, "VALIDATION_ERROR", `must be a number: ${TEXT}`, { got: TEXT }),
  aiCompany: Object.assign(new Error(`400 ${TEXT}`), { name: "APIError", code: TEXT, body: TEXT }),
  caused: new Error(TEXT, { cause: new TypeError(TEXT) }),
  looksLikeFrames: new Error(`no\n    at 01098765432.ts:1:2\n    at x (someone@example.com.ts:3:4)`),
};

const loggedBy = (run: () => void): string => {
  const lines: Array<string> = [];
  const { info, error } = console;
  console.info = (line?: unknown) => { lines.push(String(line)); };
  console.error = (line?: unknown) => { lines.push(String(line)); };
  try { run(); } finally { Object.assign(console, { info, error }); }
  return lines.join("\n");
};

const clean = (text: string, what: string): void => {
  for (const value of [...VALUES, "1234-5678", "someone", "오류율"]) {
    assert.equal(text.includes(value), false, `${what}: ${value}`);
  }
};

test("the four Workers share one error format", () => {
  const [first, ...rest] = SERVICES.map((name) => readFileSync(new URL(`../../${name}/src/error-log.ts`, import.meta.url), "utf8"));
  for (const other of rest) {assert.equal(other, first);}
});

test("no value of an error reaches a log line, Datadog or Sentry, and the type, code and places stay", async (t) => {
  const shipped: Array<string> = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: { body: string }) => { shipped.push(init.body); return new Response(); });
  const config = observabilityConfig({ SENTRY_DSN: "https://key@127.0.0.1/1", DD_API_KEY: "key" }, "test");
  for (const [name, error] of Object.entries(ERRORS)) {
    clean(errorForLog(error), name);
    clean(loggedBy(() => { reportError(error, config, new Request("https://api.example/x"), "rid", { capture: () => undefined }); }), name);
    const event = sentryOptions(config).beforeSend({
      type: undefined,
      exception: { values: [{ type: error.name, value: error.message, stacktrace: { frames: [{ filename: "a.ts", lineno: 3, vars: { text: TEXT } }] } }, { type: "TypeError", value: TEXT }] },
      breadcrumbs: [{ category: "fetch", data: { url: `https://api.example/jobs?q=${TEXT}` } }],
    }, { originalException: error });
    clean(JSON.stringify(event), name);
    assert.equal(event.exception?.values?.[0]?.type, error.name);
    assert.equal(event.exception?.values?.[0]?.stacktrace?.frames?.[0]?.lineno, 3);
  }
  assert.equal(shipped.length, Object.keys(ERRORS).length);
  clean(shipped.join("\n"), "datadog");
  assert.match(errorForLog(ERRORS.database), /^Error 23505 constraint=users_phone_key table=users at error-for-log\.test\.ts:\d+:\d+/);
  assert.match(errorForLog(ERRORS.json), /^SyntaxError at .*error-for-log\.test\.ts:/);
  assert.match(errorForLog(ERRORS.validation), /VALIDATION_ERROR at error-for-log\.test\.ts:/);
  assert.match(errorForLog(ERRORS.aiCompany), /^APIError at /);
});

test("a thrown value that is no Error shows only its kind", () => {
  assert.equal(errorForLog(TEXT), "thrown string");
  const event = sentryOptions(observabilityConfig({}, "test")).beforeSend(
    { type: undefined, message: TEXT, extra: { __serialized__: { phone: TEXT } } }, { originalException: TEXT });
  clean(JSON.stringify(event), "sentry");
  assert.equal(event.message, "a value that is no Error was thrown");
});

test("a frame without a readable place keeps the line", () => {
  assert.equal(errorForLog(Object.assign(new Error("x"), { stack: undefined })), "Error");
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

test("no Worker prints a raw error message", () => {
  const findings: Array<string> = [];
  const files = SERVICES.flatMap((name) => readdirSync(new URL(`../../${name}/src/`, import.meta.url), { recursive: true, encoding: "utf8" })
    .map((file) => `${name}/src/${file}`));
  for (const file of files) {
    // project-repo-files.ts holds the text of a script for the user's own repository; it prints in their run, not here.
    if (!file.endsWith(".ts") || file.includes("/bundles/") || file.endsWith("project-repo-files.ts")) {continue;}
    const text = readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
    for (const { line, block } of consoleBlocks(text)) {
      if (/\.message|String\((error|err|e)\)/.test(block)) {findings.push(`${file}:${line}`);}
    }
  }
  assert.deepEqual(findings, []);
});