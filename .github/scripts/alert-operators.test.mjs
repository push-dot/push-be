import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const script = new URL("../../scripts/alert-operators.sh", import.meta.url).pathname;
const DISCORD = "https://discord.test/api/webhooks/1/token";
const ALL = { DISCORD_ALERT_WEBHOOK_URL: DISCORD, RESEND_API_KEY: "re_key", ALERT_EMAIL_TO: "ops@push.test", ALERT_EMAIL_FROM: "a@push.test" };

// The fake curl records each address and body; FAIL names a part of the address that answers an error.
const run = (env, fail = "") => {
  const dir = mkdtempSync(join(tmpdir(), "alert-"));
  writeFileSync(join(dir, "curl"), `#!/bin/sh
for url; do :; done
printf '%s %s\\n' "$url" "$(cat | tr -d '\\n')" >>"${dir}/calls"
if [ -n "$FAIL" ]; then case "$url" in *"$FAIL"*) echo "secret answer for $url" >&2; exit 22 ;; esac; fi
`);
  chmodSync(join(dir, "curl"), 0o755);
  const result = spawnSync("bash", [script, "provider check"], {
    encoding: "utf8",
    env: { PATH: `${dir}:${process.env.PATH}`, FAIL: fail, GITHUB_SERVER_URL: "https://github.test", GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "7", ...env },
  });
  const calls = existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n") : [];
  return { status: result.status, out: result.stdout + result.stderr, calls };
};
const bodyOf = (call) => JSON.parse(call.slice(call.indexOf(" ") + 1));
const hidden = (out) => assert.doesNotMatch(out, /push\.test|discord\.test|re_key|secret answer/);

await test("both channels get the check and the run, and nothing else", () => {
  const { status, calls, out } = run(ALL);
  assert.equal(status, 0);
  const text = "provider check failed: https://github.test/o/r/actions/runs/7";
  assert.deepEqual(calls.map((call) => call.split(" ")[0]), [DISCORD, "https://api.resend.com/emails"]);
  assert.deepEqual(bodyOf(calls[0]), { content: text });
  assert.deepEqual(bodyOf(calls[1]), { from: "a@push.test", to: ["ops@push.test"], subject: "provider check failed", text });
  hidden(out);
});

await test("each channel is tried when the other fails, and one is enough", () => {
  for (const fail of ["discord", "resend"]) {
    const { status, calls, out } = run(ALL, fail);
    assert.deepEqual([status, calls.length], [0, 2], fail);
    hidden(out);
  }
});

await test("the step is red when no channel took it", () => {
  for (const [env, fail, calls] of [[ALL, "http", 2], [{}, "", 0], [{ RESEND_API_KEY: "re_key" }, "", 0], [{ DISCORD_ALERT_WEBHOOK_URL: DISCORD }, "discord", 1]]) {
    const result = run(env, fail);
    assert.deepEqual([result.status, result.calls.length], [1, calls]);
    hidden(result.out);
  }
});

await test("a missing channel does not stop the other", () => {
  assert.equal(run({ RESEND_API_KEY: "re_key", ALERT_EMAIL_TO: "ops@push.test" }).status, 0);
  assert.equal(run({ DISCORD_ALERT_WEBHOOK_URL: DISCORD }).status, 0);
});
