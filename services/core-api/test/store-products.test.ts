import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import { DISPLAY_MICRO, TOPUP_CREDITS, grantMicro, topupMicro } from "../src/billing/credits.ts";
import { observabilityConfig, sentryOptions } from "../src/observability.ts";

// What the store pages, the apps and the privacy policy promise for each product.
const PROMISED = new Map([
  ["push.pro.monthly", 4500],
  ["push.ultra.monthly", 18_000],
  ["push.credits.topup", 1500],
  ["push.bot.pro.monthly", 4500],
  ["push.bot.ultra.monthly", 18_000],
  ["push.bot.credits.topup", 1500],
]);

const creditsOf = (name: string, productId: string): number => {
  if (name.endsWith("_TOPUP")) {return topupMicro(productId) / DISPLAY_MICRO;}
  return grantMicro("PERSONAL", name.endsWith("_ULTRA") ? "ULTRA" : "PRO") / DISPLAY_MICRO;
};

test("every store product on production and staging gives exactly the promised credits", async () => {
  const config = await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  const products = [...config.matchAll(/"(IAP_(?:BOT_)?PRODUCT_[A-Z]+)": "([^"]+)"/g)];
  assert.equal(products.length, 12);
  for (const [, name = "", productId = ""] of products) {
    assert.equal(creditsOf(name, productId), PROMISED.get(productId), productId);
  }
  assert.deepEqual(new Set(TOPUP_CREDITS.keys()), new Set([...PROMISED.keys()].filter((id) => id.endsWith(".topup"))));
});

test("a credit pack without an amount fails instead of granting a guess", () => {
  for (const productId of ["push.credits.topup.v2", "push.pro.monthly", ""]) {
    assert.throws(() => topupMicro(productId), /no credit amount/);
  }
});

test("the core Worker reports errors to Sentry and no spans", () => {
  const options = sentryOptions(observabilityConfig({ SENTRY_DSN: "https://key@127.0.0.1/1" }, "core-api"));
  assert.equal("tracesSampleRate" in options, false);
  assert.equal(typeof options.beforeSend, "function");
});
