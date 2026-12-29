import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_EVENT_BYTES, MAX_RUN_BYTES, RunOutputCap, capPayload, jsonBytes } from "../src/output-caps.ts";

test("small events are untouched", () => {
  const payload = { text: "hi", n: 1 };
  assert.equal(capPayload(payload), payload);
  assert.deepEqual(new RunOutputCap().admit("token", payload), [{ kind: "token", payload }]);
});

test("a long event is cut under 64 KiB with a marker and valid JSON", () => {
  const payload = { name: "bash", output: "x".repeat(200_000), input: { cmd: "ls" } };
  const out = capPayload(payload);
  assert.ok(jsonBytes(out) <= MAX_EVENT_BYTES);
  assert.equal(out.truncated, true);
  assert.equal(out.name, "bash");
  assert.equal(out.omittedBytes, 200_000 - String(out.output).length);
  assert.deepEqual(structuredClone(out), out);
});

test("multibyte text is cut on a character boundary", () => {
  const out = capPayload({ text: "한😀".repeat(40_000) });
  const text = String(out.text);
  assert.ok(jsonBytes(out) <= MAX_EVENT_BYTES);
  assert.equal(text.includes("�"), false);
  assert.match(text, /^(한😀)*(한)?$/u);
});

test("escaped text that grows in JSON still fits", () => {
  const out = capPayload({ text: '"\n'.repeat(100_000) });
  assert.ok(jsonBytes(out) <= MAX_EVENT_BYTES);
});

test("after the run cap: one note, then tool/diff dropped, tokens kept, control events kept", () => {
  const cap = new RunOutputCap(1000, MAX_EVENT_BYTES);
  const big = { text: "y".repeat(600) };
  assert.equal(cap.admit("tool", big).length, 1);
  const noted = cap.admit("tool", big);
  assert.equal(noted.length, 1);
  assert.deepEqual(noted[0], {
    kind: "status",
    payload: { phase: "output_truncated", limitBytes: 1000, message: "출력이 너무 많아 이후 내용은 저장하지 않았어요. 작업은 계속돼요." },
  });
  for (const kind of ["tool", "diff"] as const) {assert.deepEqual(cap.admit(kind, big), []);}
  assert.equal(cap.admit("token", big).length, 1);
  for (const kind of ["status", "done", "error", "cancelled", "publish_pending", "action_pending"] as const) {
    assert.equal(cap.admit(kind, { a: "z".repeat(700) }).length, 1);
  }
  assert.equal(cap.admit("tool", { a: 1 }).length, 0);
});

test("an English run says the output cap in English", () => {
  const cap = new RunOutputCap(1000, MAX_EVENT_BYTES, true);
  const big = { text: "y".repeat(600) };
  assert.equal(cap.admit("tool", big).length, 1);
  assert.deepEqual(cap.admit("tool", big), [{
    kind: "status",
    payload: { phase: "output_truncated", limitBytes: 1000, message: "There was too much output, so the rest isn't saved. The work goes on." },
  }]);
});

test("run cap default is 4 MiB", () => {
  assert.equal(MAX_RUN_BYTES, 4_194_304);
  assert.equal(new RunOutputCap().admit("token", { text: "a" }).length, 1);
});
