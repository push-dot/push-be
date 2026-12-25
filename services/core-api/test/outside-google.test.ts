import assert from "node:assert/strict";
import { test } from "node:test";

import { tokenRequest } from "../src/google-oauth.ts";
import { LIMIT_MS } from "../src/outside.ts";
import { ctxWith } from "../test-support/ctx.ts";
import { faulty } from "../test-support/faulty.ts";
import type { Fault } from "../test-support/faulty.ts";

LIMIT_MS.google = 200;

for (const fault of ["hang", "429", "503", "cut", "cut-body"] satisfies Array<Fault>) {
  test(`a Google token call ends with PROVIDER_ERROR when Google does this: ${fault}`, { timeout: 5000 }, async (t) => {
    const server = await faulty(fault);
    t.after(server.close);
    const ctx = ctxWith({}, { fetch: server.fetch });
    await assert.rejects(() => tokenRequest(ctx, { grant_type: "refresh_token" }), { status: 502, code: "PROVIDER_ERROR" });
  });
}
