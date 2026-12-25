import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";

import { createStoreReceipts } from "../src/billing/stores.ts";
import { LIMIT_MS } from "../src/outside.ts";
import { faulty } from "../test-support/faulty.ts";
import type { Fault } from "../test-support/faulty.ts";

LIMIT_MS.store = 200;

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const env = { GOOGLE_PLAY_KEY: JSON.stringify({ client_email: "a@test.invalid", private_key: privateKey }), GOOGLE_PLAY_PACKAGE: "test.app" };

for (const fault of ["hang", "429", "503", "cut", "cut-body"] satisfies Array<Fault>) {
  test(`a Google Play check ends with PROVIDER_ERROR when Google does this: ${fault}`, { timeout: 5000 }, async (t) => {
    const server = await faulty(fault);
    t.after(server.close);
    const stores = createStoreReceipts(env, server.fetch, new Date());
    await assert.rejects(() => stores.verifyGoogle("token", "product", true), { status: 502, code: "PROVIDER_ERROR" });
  });
}
