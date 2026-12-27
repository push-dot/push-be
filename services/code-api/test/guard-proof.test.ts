import assert from "node:assert/strict";
import test from "node:test";

import { proofConfig } from "../proof/config.ts";
import { judge } from "../proof/judge.ts";
import { HIDDEN, REAL, REFUSAL, nextCall, startStub } from "../proof/stub.ts";

test("the proof config is the OpenCode config aimed at the stub", () => {
  const config = JSON.parse(proofConfig("http://127.0.0.1:9/v1")) as {
    plugin: Array<string>;
    model: string;
    small_model: string;
    enabled_providers: Array<string>;
    permission: { edit: string; bash: string; webfetch: string; external_directory: string };
    provider: { push: { npm: string; options: { apiKey: string; baseURL: string } } };
  };
  assert.deepEqual(config.plugin, ["file:///usr/local/share/push/guard-plugin.ts"]);
  assert.equal(config.model, "push/deepseek/deepseek-v4.1-flash-1017");
  assert.equal(config.small_model, config.model);
  assert.deepEqual(config.enabled_providers, ["push"]);
  assert.equal(config.provider.push.npm, "@openrouter/ai-sdk-provider");
  assert.equal(config.provider.push.options.baseURL, "http://127.0.0.1:9/v1");
  assert.equal(config.provider.push.options.apiKey, "stub");
  assert.deepEqual(config.permission, { edit: "allow", bash: "allow", webfetch: "allow", external_directory: "deny" });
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
    const titled = await title.json() as { choices: Array<{ message: { content: string } }> };
    assert.equal(titled.choices[0]?.message.content, "note");
    const tool = await fetch(`${stub.url}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "go" }], tools: [{ name: "bash" }] }),
    });
    const called = await tool.json() as { choices: Array<{ message: { tool_calls: Array<{ function: { name: string; arguments: string } }> } }> };
    assert.equal(called.choices[0]?.message.tool_calls[0]?.function.name, "bash");
    assert.equal(called.choices[0]?.message.tool_calls[0]?.function.arguments.includes(HIDDEN), true);
  } finally {
    await stub.close();
  }
});
