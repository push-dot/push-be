import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";

import { LIMIT_MS } from "../src/outside.ts";
import { revokeAppleGrant } from "../src/routes/apple-auth.ts";
import { ctxWith } from "../test-support/ctx.ts";
import { faulty } from "../test-support/faulty.ts";
import type { Fault } from "../test-support/faulty.ts";

LIMIT_MS.signIn = 200;

const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256", privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const env = { APPLE_BOT_BUNDLE_ID: "test.app", APPLE_TEAM_ID: "T", APPLE_KEY_ID: "K", APPLE_PRIVATE_KEY: privateKey };

for (const fault of ["hang", "429", "503", "cut", "cut-body"] satisfies Array<Fault>) {
  test(`an Apple revoke ends with PROVIDER_ERROR when Apple does this: ${fault}`, { timeout: 5000 }, async (t) => {
    const server = await faulty(fault);
    t.after(server.close);
    await assert.rejects(() => revokeAppleGrant(ctxWith(env, { fetch: server.fetch }), "code"), { status: 502, code: "PROVIDER_ERROR" });
  });
}
