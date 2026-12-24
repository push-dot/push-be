import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { terms14Apply } from "../src/terms-versions.ts";

type Case = { name: string; publishedOn: string | null; appEnv: string | null; now: string; termsVersion: string | null; expected: boolean };

// The AI service reads the same file (services/ai/tests/test_terms_1_4.py).
const cases: Array<Case> = JSON.parse(readFileSync(new URL("../../../db/tests/terms-1-4-cases.json", import.meta.url), "utf8"));

for (const item of cases) {
  test(`terms 1.4: ${item.name}`, () => {
    const env = { APP_ENV: item.appEnv ?? undefined, TERMS_1_4_PUBLISHED_ON: item.publishedOn ?? undefined };
    assert.equal(terms14Apply(item.termsVersion, env, new Date(item.now)), item.expected);
  });
}
