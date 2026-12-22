import assert from "node:assert/strict";
import { test } from "node:test";

import { parityGroup } from "./parity/harness.ts";

test("project routes answer like the python routes", async (t) => {
  const out = await parityGroup("projects", { APP_ENV: "production", PROJECT_RUNS_ENABLED: "true" }, [
    "runner", "repoFullName", "workflowRunId", "runUrl", "prUrl",
    "inputTokens", "outputTokens", "creditUsed", "artifactId", "artifactSha256",
  ]);
  if (!out.ran) {return t.skip("no recorded queries; run with PARITY_PG_URL");}
  assert.deepEqual(out.mismatches, []);
});
