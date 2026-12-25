import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("an application needs consent in staging and production", () => {
  const wrangler = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  const env = wrangler.indexOf('"env"');
  assert.match(wrangler.slice(0, env), /"APPLY_CONSENT_REQUIRED": "true"/);
  assert.match(wrangler.slice(wrangler.indexOf('"staging"', env)), /"APPLY_CONSENT_REQUIRED": "true"/);
});
