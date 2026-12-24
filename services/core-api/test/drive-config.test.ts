import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "../../..");
const read = (path: string): string => readFileSync(resolve(root, path), "utf8");

test("Google Drive is enabled for staging only", () => {
  const wrangler = read("services/core-api/wrangler.jsonc");
  assert.match(wrangler.slice(wrangler.indexOf('"staging"')), /"GOOGLE_DRIVE_ENABLED": "true"/);
  const production = wrangler.slice(0, wrangler.indexOf('"env"'));
  assert.doesNotMatch(production, /GOOGLE_DRIVE_ENABLED/);
  const stagingCompose = read("infra/vps/compose.staging.yaml");
  assert.match(stagingCompose, /GOOGLE_DRIVE_ENABLED: "true"/);
  assert.doesNotMatch(read("infra/vps/compose.yaml"), /GOOGLE_DRIVE_ENABLED/);
});
