import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "../../..");
const read = (path: string): string => readFileSync(resolve(root, path), "utf8");

test("Notion is enabled for staging and production", () => {
  const wrangler = read("services/core-api/wrangler.jsonc");
  assert.match(wrangler.slice(wrangler.indexOf('"staging"')), /"NOTION_ENABLED": "true"/);
  const production = wrangler.slice(0, wrangler.indexOf('"env"'));
  assert.match(production, /"NOTION_ENABLED": "true"/);
  const stagingCompose = read("infra/vps/compose.staging.yaml");
  assert.match(stagingCompose, /NOTION_ENABLED: "true"/);
  assert.match(read("infra/vps/compose.yaml"), /NOTION_ENABLED: "true"/);
});

test("the core secrets step passes the Notion OAuth client without requiring it", () => {
  const ci = read(".github/workflows/ci.yml");
  assert.match(ci, /NOTION_CLIENT_SECRET: \$\{\{ secrets\.NOTION_CLIENT_SECRET \}\}/);
  assert.match(ci, /NOTION_CLIENT_ID: \$\{\{ vars\.NOTION_CLIENT_ID \}\}/);
  assert.match(ci, /NOTION_CLIENT_SECRET, NOTION_CLIENT_ID/);
  const required = ci.slice(ci.indexOf("Fails before anything ships"), ci.indexOf("All required deploy secrets"));
  assert.doesNotMatch(required, /NOTION/);
});
