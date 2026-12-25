import assert from "node:assert/strict";
import { test } from "node:test";

import { disableRunKey, issueRunKey, revokeRunKey, runKeyUsageMicro } from "../src/openrouter-keys.ts";
import { LIMIT_MS } from "../src/outside.ts";
import { ctxWith } from "../test-support/ctx.ts";
import { faulty } from "../test-support/faulty.ts";
import type { Fault } from "../test-support/faulty.ts";

LIMIT_MS.modelKey = 200;

for (const fault of ["hang", "429", "503", "cut", "cut-body"] satisfies Array<Fault>) {
  test(`run key calls end when OpenRouter does this: ${fault}`, { timeout: 5000 }, async (t) => {
    const server = await faulty(fault);
    t.after(server.close);
    const ctx = ctxWith({ OPENROUTER_PROVISIONING_KEY: "p" }, {
      fetch: server.fetch,
      query: async () => ({ rows: [{ reference_data: true }], rowCount: 1 }),
    });
    const refused = { status: 502, code: "MODEL_KEY_ERROR" };
    await assert.rejects(() => issueRunKey(ctx, "run", 1_000_000n, async () => {}), refused);
    assert.equal(await disableRunKey(ctx, "h"), false);
    const lost = fault === "429" || fault === "503";
    if (lost) {
      assert.equal(await revokeRunKey(ctx, "h"), false);
      assert.equal(await runKeyUsageMicro(ctx, "h"), null);
    } else if (fault !== "cut-body") {
      await assert.rejects(() => revokeRunKey(ctx, "h"), refused);
      await assert.rejects(() => runKeyUsageMicro(ctx, "h"), refused);
    }
  });
}
