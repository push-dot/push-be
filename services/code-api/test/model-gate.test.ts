import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { guard, REFUSED } from "../container/guard.ts";
import type { ToolArgs } from "../container/guard.ts";
import { PushGuard } from "../container/guard-plugin.ts";
import { opencodeConfig, ownKeyConfig } from "../src/agent-config.ts";
import { titleOf } from "../src/agent-git.ts";
import { parseAgentLine } from "../src/agent-output.ts";
import { forwardToOpenRouter } from "../src/egress.ts";
import type { JsonObject } from "../src/http.ts";
import { maskedBody } from "../src/model-mask.ts";

const RRN = "900101-1234567";
const HIDDEN = "900101-1******";
const CARD = "4111-1111-1111-1111";

const read = (file: string): string => readFileSync(new URL(file, import.meta.url), "utf8");

const folder = (content: string): string => {
  const directory = mkdtempSync(path.join(tmpdir(), "guard-"));
  writeFileSync(path.join(directory, "a.txt"), content);
  return directory;
};

const run = (tool: string, args: ToolArgs, content: string): ToolArgs => {
  guard(tool, args, folder(content));
  return args;
};

test("the copy of the rule in the image is the rule", () => {
  assert.equal(read("../container/sensitive-numbers.ts"), read("../../../packages/contracts/src/sensitive-numbers.ts"));
  assert.equal(read("../container/sensitive-fold.ts"), read("../../../packages/contracts/src/sensitive-fold.ts"));
});

test("every run loads the guard", () => {
  for (const config of [opencodeConfig("m"), ownKeyConfig("ANTHROPIC", "anthropic/claude-sonnet-5-5")]) {
    assert.ok(config.includes('"plugin":["file:///usr/local/share/push/guard-plugin.ts"]'));
  }
});

test("write puts the real number back", async () => {
  const directory = folder(`주민번호 ${RRN}\n`);
  const args: ToolArgs = { filePath: "a.txt", content: `# 메모\n주민번호 ${HIDDEN}\n` };
  const hooks = await PushGuard({ directory });
  await hooks["tool.execute.before"]({ tool: "write" }, { args });
  assert.equal(args.content, `# 메모\n주민번호 ${RRN}\n`);
});

test("write is refused when no number or two numbers fit", () => {
  for (const present of ["", "900101-1234567 그리고 900101-1765432\n"]) {
    assert.throws(() => run("write", { filePath: "a.txt", content: HIDDEN }, present), new RegExp(REFUSED));
  }
});

test("write leaves what is not a hidden number", () => {
  const content = "2**10, **굵게 2024**, password: ********, ***\n";
  assert.equal(run("write", { filePath: "a.txt", content }, "").content, content);
});

test("edit finds its place and keeps the real number", () => {
  const args = run("edit", { filePath: "a.txt", oldString: `rrn = "${HIDDEN}" // 옛`, newString: `rrn = "${HIDDEN}" // 새` }, `x\nrrn = "${RRN}" // 옛\n`);
  assert.deepEqual([args.oldString, args.newString], [`rrn = "${RRN}" // 옛`, `rrn = "${RRN}" // 새`]);
});

test("apply_patch puts the real numbers back", () => {
  const patchText = `*** Begin Patch\n*** Update File: a.txt\n@@\n-card ************1111\n+card: ************1111\n*** End Patch`;
  const expected = `*** Begin Patch\n*** Update File: a.txt\n@@\n-card ${CARD}\n+card: ${CARD}\n*** End Patch`;
  const masked = String(maskedBody({ text: `card ${CARD}` }).text);
  const args = run("apply_patch", { patchText: patchText.replaceAll("************1111", masked.slice(5)) }, `card ${CARD}\n`);
  assert.equal(args.patchText, expected);
  assert.throws(() => run("apply_patch", { patchText: `*** Begin Patch\n*** Add File: b.txt\n+${HIDDEN}\n*** End Patch` }, ""), new RegExp(REFUSED));
});

test("a commit message is masked", () => {
  assert.equal(run("bash", { command: `git commit -m "${RRN}"` }, "").command, `git commit -m "${HIDDEN}"`);
  assert.equal(run("bash", { command: `echo ${RRN}` }, "").command, `echo ${RRN}`);
});

test("the model's reply and the commit title are masked", () => {
  const line = JSON.stringify({ type: "text", part: { text: `번호 ${RRN}` } });
  assert.equal(parseAgentLine(line, (text) => text).text, `번호 ${HIDDEN}`);
  assert.equal(titleOf(`번호 ${RRN}`), `번호 ${HIDDEN}`);
});

test("a body to a model is masked but for ids, pictures and signed blocks", () => {
  const signed = { type: "thinking", thinking: RRN, signature: "s" };
  const body: JsonObject = {
    messages: [
      { role: "user", content: [{ type: "text", text: RRN }, { type: "image", source: { type: "base64", data: "9001011234567" } }] },
      { role: "assistant", content: [signed, { type: "tool_use", id: "9001011234567", name: "write", input: { data: RRN } }] },
      { role: "assistant", tool_calls: [{ id: "c", function: { name: "write", arguments: JSON.stringify({ text: RRN }) } }] },
    ],
    input: [{ type: "function_call_output", call_id: "9001011234567", output: RRN }],
  };
  const before = structuredClone(body);
  const sent = JSON.stringify(maskedBody(body));
  assert.equal(sent.split(RRN).length - 1, 1, "only the signed block keeps it");
  assert.equal(sent.split("9001011234567").length - 1, 3);
  assert.deepEqual(body, before);
});

test("both egress paths of OpenRouter send masked bodies", async () => {
  for (const url of ["https://openrouter.ai/api/v1/chat/completions", "https://openrouter.ai/api/v1/other"]) {
    let sent = "";
    await forwardToOpenRouter(
      new Request(url, { method: "POST", body: JSON.stringify({ model: "deepseek/deepseek-v4.1-flash-1017", messages: [{ role: "user", content: RRN }] }) }),
      "k", async (request) => { sent = await request.text(); return new Response("{}"); },
    );
    assert.ok(sent.includes(HIDDEN) && !sent.includes(RRN), url);
  }
});
