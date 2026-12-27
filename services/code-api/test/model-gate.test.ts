import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { guard, BASH_REFUSED, COMMIT_ALONE, REFUSED } from "../container/guard.ts";
import type { ToolArgs } from "../container/guard.ts";
import { maskSensitiveNumbers } from "../container/sensitive-numbers.ts";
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

const NOW = new Date("2026-12-23T00:00:00.000Z");

const hiddenPhrase = (text: string): string => {
  const masked = maskSensitiveNumbers(text, NOW);
  assert.notEqual(masked, text, text);
  assert.ok(masked.includes("*"), text);
  return masked;
};

const shellWrites = (hidden: string): Array<string> => [
  `sed -i 's/old/${hidden}/' a.txt`,
  `printf '%s\\n' '${hidden}' > a.txt`,
  `cat > a.txt <<'END'\n${hidden}\nEND`,
  `python -c "open('a.txt','w').write('${hidden}')"`,
  `printf '%s\\n' '${hidden}' | tee a.txt`,
  `git apply <<'END'\n*** Update File: a.txt\n-${hidden}\nEND`,
];

test("bash that would write a masked number is refused, for every kind and every way of writing", async () => {
  const phrases = [
    "주민번호 900101-1234567",
    "여권 M12345678",
    "passport M123A4567",
    "운전면허 11-12-123456-12",
    "카드 4111111111111111",
    "cvc 123",
    "계좌 110123456789",
    "건강보험 1-2345678901",
  ].map(hiddenPhrase);
  const directory = folder("");
  const hooks = await PushGuard({ directory });
  for (const hidden of phrases) {
    for (const command of shellWrites(hidden)) {
      assert.throws(() => run("bash", { command }, ""), new RegExp(BASH_REFUSED), command);
      const args: ToolArgs = { command };
      await assert.rejects(hooks["tool.execute.before"]({ tool: "bash" }, { args }), new RegExp(BASH_REFUSED));
    }
  }
  const split = `sed -i 's/old/${HIDDEN.slice(0, 9)}''${HIDDEN.slice(9)}/' a.txt`;
  const slashed = `printf '%s' ${HIDDEN.slice(0, 9)}\\${HIDDEN.slice(9).split("").join("\\")}`;
  assert.throws(() => run("bash", { command: split }, ""), new RegExp(BASH_REFUSED));
  assert.throws(() => run("bash", { command: slashed }, ""), new RegExp(BASH_REFUSED));
});

test("bash leaves a real number, a plain commit, and text that is only stars", () => {
  const real = `sed -i 's/old/${RRN}/' a.txt`;
  assert.equal(run("bash", { command: real }, "").command, real);
  const commit = `git commit -m "${HIDDEN}"`;
  assert.equal(run("bash", { command: commit }, "").command, commit);
  assert.throws(() => run("bash", { command: `${commit} && sed -i 's/a/b/' a.txt` }, ""), new RegExp(BASH_REFUSED));
  for (const command of ["ls **/*.ts", "node -p 2**10", "echo '/**** 1 ****/'", String.raw`printf '%s\n' 'SELECT * FROM t'`, "echo 'password ********'"]) {
    assert.equal(run("bash", { command }, "").command, command, command);
  }
});

test("each run of stars is judged on its own", () => {
  const card = hiddenPhrase("카드 4111111111111111");
  const licence = hiddenPhrase("운전면허 11-12-123456-12");
  const refused = [
    `sed -i 's/900101-1234567/${HIDDEN}/' a.txt`,
    `sed -i 's/010-1234-5678/${HIDDEN}/' a.txt`,
    `echo ${card} ${card}`,
    `echo ${HIDDEN} ${HIDDEN}`,
    `echo ${licence}`,
  ];
  for (const command of refused) {
    assert.throws(() => run("bash", { command }, ""), new RegExp(BASH_REFUSED), command);
  }
});

test("a commit that shares its command does not write stars over a real number", () => {
  const mixed = `sed -i 's/x/${RRN}/' a.txt && git commit -m x`;
  assert.throws(() => run("bash", { command: mixed }, ""), new RegExp(COMMIT_ALONE));
  assert.throws(() => run("bash", { command: `git commit -m "${RRN} $(date)"` }, ""), new RegExp(COMMIT_ALONE));
  assert.throws(() => run("bash", { command: `git commit -m "${RRN} \`date\`"` }, ""), new RegExp(COMMIT_ALONE));
  assert.equal(run("bash", { command: `git commit -m '${RRN} $(date)'` }, "").command, `git commit -m '${HIDDEN} $(date)'`);
});

test("a long command with hundreds of stars is judged in under a second", () => {
  const stars = Array.from({ length: 400 }, () => "a*").join("") + "b".repeat(100_000);
  const plain = `echo ${stars}`;
  const started = Date.now();
  assert.equal(run("bash", { command: plain }, "").command, plain);
  assert.ok(Date.now() - started < 1000, String(Date.now() - started));
  const hidden = `echo ${"c".repeat(100_000)}주민번호 ${HIDDEN}`;
  const again = Date.now();
  assert.throws(() => run("bash", { command: hidden }, ""), new RegExp(BASH_REFUSED));
  assert.ok(Date.now() - again < 1000, String(Date.now() - again));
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
