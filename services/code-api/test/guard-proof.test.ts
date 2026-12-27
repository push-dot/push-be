import assert from "node:assert/strict";
import test from "node:test";

import { proofConfig } from "../proof/config.ts";
import { judge } from "../proof/judge.ts";
import { HIDDEN, REAL, REFUSAL, nextCall, startStub } from "../proof/stub.ts";
import { isJsonObject } from "../src/http.ts";

test("the proof config is the OpenCode config aimed at the stub", () => {
  const raw: unknown = JSON.parse(proofConfig("http://127.0.0.1:9/v1"));
  if (!isJsonObject(raw) || !isJsonObject(raw.provider) || !isJsonObject(raw.provider.push) || !isJsonObject(raw.provider.push.options) || !isJsonObject(raw.permission)) {
    assert.fail("proof config shape");
  }
  const options = raw.provider.push.options;
  assert.deepEqual(raw.plugin, ["file:///usr/local/share/push/guard-plugin.ts"]);
  assert.equal(raw.model, "push/deepseek/deepseek-v4.1-flash-1017");
  assert.equal(raw.small_model, raw.model);
  assert.deepEqual(raw.enabled_providers, ["push"]);
  assert.equal(raw.provider.push.npm, "@openrouter/ai-sdk-provider");
  assert.equal(options.baseURL, "http://127.0.0.1:9/v1");
  assert.equal(options.apiKey, "stub");
  assert.deepEqual(raw.permission, { edit: "allow", bash: "allow", webfetch: "allow", external_directory: "deny" });
});

test("the stub answers sed, a here document, then edit, and a request with no tools is a title", () => {
  assert.deepEqual(nextCall([], undefined), { content: "note" });
  const tools = [{ name: "bash" }];
  const sed = nextCall([{ role: "user" }], tools);
  const heredoc = nextCall([{ role: "user" }, { role: "tool" }], tools);
  const edit = nextCall([{ role: "user" }, { role: "tool" }, { role: "tool" }], tools);
  assert.equal("name" in sed && sed.name, "bash");
  assert.equal("arguments" in sed && sed.arguments.includes("sed -i") && sed.arguments.includes(HIDDEN), true);
  assert.equal("arguments" in heredoc && heredoc.arguments.includes("<<") && heredoc.arguments.includes(HIDDEN), true);
  assert.equal("name" in edit && edit.name, "edit");
  assert.equal("arguments" in edit && edit.arguments.includes(HIDDEN) && edit.arguments.includes("memo"), true);
  assert.deepEqual(nextCall([{ role: "tool" }, { role: "tool" }, { role: "tool" }], tools), { content: "done" });
});

test("the proof judge wants both refusals and the real number kept", () => {
  const output = `${REFUSAL}\n${REFUSAL}\n`;
  const file = `${REAL}\nmemo\n`;
  assert.equal(judge(output, file), null);
  assert.equal(judge(REFUSAL, file), "the bash refusal was seen 1 times");
  assert.equal(judge(output, `${HIDDEN}\n`), "a masked number was written");
  assert.equal(judge(output, REAL), "the edit did not keep the real number");
});

test("the stub speaks chat completions on this machine", async () => {
  const stub = await startStub();
  try {
    const title = await fetch(`${stub.url}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "title" }] }),
    });
    const titled: unknown = await title.json();
    const titleChoice = isJsonObject(titled) && Array.isArray(titled.choices) ? titled.choices[0] : undefined;
    const titleContent = isJsonObject(titleChoice) && isJsonObject(titleChoice.message) ? titleChoice.message.content : undefined;
    assert.equal(titleContent, "note");
    const tool = await fetch(`${stub.url}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "go" }], tools: [{ name: "bash" }] }),
    });
    const called: unknown = await tool.json();
    const toolChoice = isJsonObject(called) && Array.isArray(called.choices) ? called.choices[0] : undefined;
    const toolMessage = isJsonObject(toolChoice) && isJsonObject(toolChoice.message) ? toolChoice.message : undefined;
    const toolCall = isJsonObject(toolMessage) && Array.isArray(toolMessage.tool_calls) ? toolMessage.tool_calls[0] : undefined;
    const toolFunction = isJsonObject(toolCall) && isJsonObject(toolCall.function) ? toolCall.function : undefined;
    assert.equal(toolFunction?.name, "bash");
    assert.equal(typeof toolFunction?.arguments === "string" && toolFunction.arguments.includes(HIDDEN), true);
    assert.equal(isJsonObject(toolCall) ? toolCall.id : undefined, "call_1");
    const streamed = await fetch(`${stub.url}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        stream: true,
        messages: [{ role: "user" }, { role: "tool" }],
        tools: [{ name: "bash" }],
      }),
    });
    const events: Array<unknown> = [];
    for (const block of (await streamed.text()).split("\n\n")) {
      const data = block.startsWith("data: ") ? block.slice(6) : "";
      if (data.length === 0 || data === "[DONE]") {continue;}
      const value: unknown = JSON.parse(data);
      events.push(value);
    }
    const opening = events[0];
    const closing = events[1];
    const openChoice = isJsonObject(opening) && Array.isArray(opening.choices) ? opening.choices[0] : undefined;
    const openDelta = isJsonObject(openChoice) ? openChoice.delta : undefined;
    const streamedCall = isJsonObject(openDelta) && Array.isArray(openDelta.tool_calls) ? openDelta.tool_calls[0] : undefined;
    const closeChoice = isJsonObject(closing) && Array.isArray(closing.choices) ? closing.choices[0] : undefined;
    assert.equal(isJsonObject(streamedCall) ? streamedCall.index : undefined, 0);
    assert.equal(isJsonObject(streamedCall) ? streamedCall.id : undefined, "call_2");
    assert.equal(isJsonObject(closeChoice) ? closeChoice.finish_reason : undefined, "tool_calls");
  } finally {
    await stub.close();
  }
});
