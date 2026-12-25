import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";

import { putRunSecret } from "../src/github-secrets.ts";
import { LIMIT_MS } from "../src/outside.ts";
import { installationToken } from "../src/routes/github-app.ts";
import { ctxWith } from "../test-support/ctx.ts";
import { faulty } from "../test-support/faulty.ts";
import type { Fault } from "../test-support/faulty.ts";

LIMIT_MS.github = 200;

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });

for (const fault of ["hang", "429", "503", "cut", "cut-body"] satisfies Array<Fault>) {
  test(`GitHub calls end with GITHUB_API_ERROR when GitHub does this: ${fault}`, { timeout: 5000 }, async (t) => {
    const server = await faulty(fault);
    t.after(server.close);
    const ctx = ctxWith({ GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: privateKey }, { fetch: server.fetch });
    for (const call of [() => installationToken(ctx, 1, {}), () => putRunSecret(ctx, "t", "o/r", "v")]) {
      await assert.rejects(call, { status: 502, code: "GITHUB_API_ERROR" });
    }
  });
}
