import assert from "node:assert/strict";
import test from "node:test";

import { AnswerMask } from "../src/answer-mask.ts";

/** One made-up number of each kind, and the digits a leak would still show once signs are gone. */
const SAMPLES: Array<[string, string]> = [
  ["주민번호 900101-1234567", "9001011234567"],
  ["여권 M12345678", "M12345678"],
  ["운전면허 11-12-123456-12", "111212345612"],
  ["카드 4111111111111111", "4111111111111111"],
  ["cvc 123", "123"],
  ["계좌 110123456789", "110123456789"],
  ["건강보험 1-2345678901", "12345678901"],
  ["110-123-456789 계좌", "110123456789"],
  ["１１０-１２３-４５６７８９ 계좌", "１１０１２３４５６７８９"],
  ["계좌 110 123 456789", "110123456789"],
  ["계좌번호\n110-123-\n456789", "110123456789"],
];

const deliver = (parts: Array<string>) => {
  const mask = new AnswerMask();
  const tokens: Array<string> = [];
  for (const part of parts) {tokens.push(...mask.push(part));}
  tokens.push(...mask.end());
  return { tokens, summary: tokens.join("\n\n").trim() };
};

const leaked = (parts: Array<string>, text: string, digits: string): string | null => {
  const { tokens, summary } = deliver(parts);
  const done = { summary };
  const blob = JSON.stringify({ tokens, summary, done });
  const flat = blob.replaceAll(/[\s\-+./_|*'"]/g, "");
  if (blob.includes(text) || flat.includes(digits)) {return blob;}
  if (tokens.join("") !== tokens.join("").replace(text, "")) {return blob;}
  return null;
};

test("every cut of every kind is masked in the tokens, the summary and done", () => {
  for (const [text, digits] of SAMPLES) {
    for (let cut = 1; cut < text.length; cut += 1) {
      const found = leaked([text.slice(0, cut), text.slice(cut)], text, digits);
      assert.equal(found, null, `${text} at ${cut}`);
    }
  }
});

test("every pair of cuts of a resident number is masked", () => {
  const [text, digits] = SAMPLES[0] ?? ["", ""];
  for (let first = 1; first < text.length - 1; first += 1) {
    for (let second = first + 1; second < text.length; second += 1) {
      const found = leaked([text.slice(0, first), text.slice(first, second), text.slice(second)], text, digits);
      assert.equal(found, null, `${first},${second}`);
    }
  }
});

test("with no number the joined tokens are the text the model wrote", () => {
  const parts = ["hello", " ", "world"];
  assert.equal(deliver(parts).tokens.join(""), "hello world");
  assert.equal(deliver(["alpha", "beta"]).tokens.join(""), "alphabeta");
});

test("a tail that ends in a year leaves at the end of the run", () => {
  const mask = new AnswerMask();
  assert.deepEqual(mask.push("year 2026"), []);
  assert.deepEqual(mask.end(), ["year 2026"]);
});

test("a year leaves once later text pushes it out of the tail", () => {
  const mask = new AnswerMask();
  assert.deepEqual(mask.push("year 2026"), []);
  const rest = " ok".padEnd(201, ".");
  assert.deepEqual(mask.push(rest), ["year 2026", rest]);
  assert.deepEqual(mask.end(), []);
});

test("a sentence with one digit leaves at once", () => {
  const mask = new AnswerMask();
  assert.deepEqual(mask.push("I will read 3 files."), ["I will read 3 files."]);
});

test("two thousand parts are masked in under a second", () => {
  const mask = new AnswerMask();
  const part = "a".repeat(200);
  const started = Date.now();
  for (let index = 0; index < 2000; index += 1) {mask.push(part);}
  mask.end();
  assert.ok(Date.now() - started < 1000, String(Date.now() - started));
});

test("a star the part already has is not put back", () => {
  const part = "password ********";
  assert.deepEqual(deliver([part]).tokens, [part]);
  assert.equal(deliver(["주민번호 900101-1******"]).tokens.join(""), "주민번호 900101-1******");
});
