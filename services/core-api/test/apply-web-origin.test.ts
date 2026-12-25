// The posting link in the apply refusal follows PERSONAL_WEB_ORIGIN.
import assert from "node:assert/strict";
import { test } from "node:test";

import { applyConsentOf, refuseAgentApply } from "../src/apply-consent.ts";
import type { CoreEnv } from "../src/types.ts";

const OTHER: CoreEnv = { APPLY_CONSENT_REQUIRED: "true", APPLY_ON_WEB_ONLY: "true", PERSONAL_WEB_ORIGIN: "https://personal.push.devcyjoon.tech/" };
const LINK = "https://personal.push.devcyjoon.tech/postings/p1";

test("both refusals name the posting page of the configured origin", async () => {
  assert.throws(() => applyConsentOf(undefined, OTHER, "p1", "ko"), { message: `웹에서 지원해 주세요. ${LINK}` });
  assert.throws(() => applyConsentOf(undefined, OTHER, "p1", "en"), { message: `Please apply on the web. ${LINK}` });
  const path = "/api/v1/postings/p1/apply";
  await assert.rejects(refuseAgentApply(new Request(`https://core.example${path}`, { method: "POST" }), path, OTHER), { message: `웹에서 지원해 주세요. ${LINK}` });
});
