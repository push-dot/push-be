import assert from "node:assert/strict";
import { test } from "node:test";

import { createStoreReceipts } from "../src/billing/stores.ts";
import { HttpError } from "../src/http.ts";
import { appleChain, jws } from "../test-support/apple-chain.ts";

test("an App Store certificate whose extensions cannot be walked is refused, not an error of the server", async () => {
  const chain = await appleChain({ leafBer: true });
  const notice = await jws({ notificationType: "REFUND" }, chain.privateKey, { x5c: chain.x5c });
  const receipts = createStoreReceipts({ APPLE_ROOT_PEM: chain.rootPem, APPLE_BUNDLE_ID: "com.push.app" }, fetch, new Date("2026-12-26T00:00:00Z"));
  await assert.rejects(receipts.decodeAppleNotification(JSON.stringify({ signedPayload: notice })),
    (error: unknown) => error instanceof HttpError && error.status === 400 && error.message === "invalid webhook signature");
});
