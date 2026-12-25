import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "../../..");
const read = (path: string): string => readFileSync(resolve(root, path), "utf8");

test("the Google Calendar change notice is enabled for staging and production", () => {
  const wrangler = read("services/core-api/wrangler.jsonc");
  assert.match(wrangler.slice(wrangler.indexOf('"staging"')), /"GOOGLE_CALENDAR_WATCH_ENABLED": "true"/);
  const production = wrangler.slice(0, wrangler.indexOf('"env"'));
  assert.match(production, /"GOOGLE_CALENDAR_WATCH_ENABLED": "true"/);
  assert.match(read("infra/vps/compose.staging.yaml"), /GOOGLE_CALENDAR_WATCH_ENABLED: "true"/);
  assert.match(read("infra/vps/compose.yaml"), /GOOGLE_CALENDAR_WATCH_ENABLED: "true"/);
});
