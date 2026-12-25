import assert from "node:assert/strict";
import { test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { LIMIT_MS } from "../src/outside.ts";
import { deliverPush } from "../src/push/notifier.ts";
import { stopCodeSession } from "../src/routes/code-session.ts";
import { postNts } from "../src/routes/company-business.ts";
import { ctxWith } from "../test-support/ctx.ts";
import { faulty } from "../test-support/faulty.ts";
import type { Fault } from "../test-support/faulty.ts";

LIMIT_MS.nts = 200;
LIMIT_MS.expo = 200;
LIMIT_MS.codeSession = 200;

setFlagsFromString("--expose-gc");
const gc: () => void = runInNewContext("gc");

for (const fault of ["hang", "429", "503", "cut", "cut-body"] satisfies Array<Fault>) {
  test(`the tax service, Expo and code-api end when they do this: ${fault}`, { timeout: 5000 }, async (t) => {
    const server = await faulty(fault);
    t.after(server.close);
    const env = { CODE_HMAC_SECRET: "s".repeat(32), CODE_ORIGIN: "https://code.test" };
    const ctx = ctxWith(env, { fetch: server.fetch, query: async () => ({ rows: [{ token: "t", app: "push" }], rowCount: 1 }) });
    await assert.rejects(() => postNts(ctx, "https://nts.test/validate", {}), { status: 502, code: "PROVIDER_ERROR" });
    // A push that fails does not fail what the person did.
    await deliverPush(ctx, "u", "t", "b", {}, "bot");
    ctx.user.plan = "PRO";
    const stop = () => stopCodeSession(ctx, "00000000-0000-0000-0000-000000000000");
    if (fault === "429" || fault === "503") {
      assert.equal(await stop(), false);
    } else {
      await assert.rejects(stop, { status: 502, code: "PROVIDER_ERROR" });
    }
  });
}

test("the time limit of a call to code-api holds when memory is cleaned up", { timeout: 5000 }, async (t) => {
  const server = await faulty("hang");
  t.after(server.close);
  const ctx = ctxWith({ CODE_HMAC_SECRET: "x".repeat(32), CODE_ORIGIN: "https://code.test" }, { fetch: server.fetch });
  ctx.user.plan = "PRO";
  const stopped = assert.rejects(() => stopCodeSession(ctx, "00000000-0000-0000-0000-000000000000"), { status: 502, code: "PROVIDER_ERROR" });
  for (let i = 0; i < 4; i++) {
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    gc();
  }
  await stopped;
  assert.equal(server.calls.length, 1);
});
