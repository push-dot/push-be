// The script the generated workflow runs in the user's repository, run here as the workflow runs it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { initialFiles, WORKFLOW_PATH } from "../src/project-repo-files.ts";

test("a usage file that cannot be read is named in the log, and the evidence is still written", () => {
  const lines = (initialFiles("t", {}).find((file) => file.path === WORKFLOW_PATH)?.content ?? "").split("\n");
  // The last script of the file: the one that writes the evidence.
  const from = lines.lastIndexOf("          node -e '");
  const script = lines.slice(from + 1, lines.indexOf("          '", from + 1)).join("\n");
  const folder = mkdtempSync(join(tmpdir(), "workflow-"));
  try {
    const run = spawnSync(process.execPath, ["-e", script], { cwd: folder, encoding: "utf8", env: { RUN_ID: "r1" } });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr, "usage file not read: Error\n");
    assert.match(readFileSync(join(folder, "push-evidence.json"), "utf8"), /"runId":"r1"/);
  } finally {
    rmSync(folder, { recursive: true });
  }
});
