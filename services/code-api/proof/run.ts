/**
 * Started by `.github/workflows/code-guard-proof.yml` inside the code-api image.
 * The stub and OpenCode share this container, so no other machine is called.
 * Not run in this worktree: there is no local Docker.
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

import { proofConfig, PROOF_MODEL } from "./config.ts";
import { judge } from "./judge.ts";
import { REAL, startStub } from "./stub.ts";

const NO_INSTALL = JSON.stringify({ packages: { "": { dependencies: { "@opencode-ai/plugin": "1.19.6" } } } });

const runAgent = (config: string): Promise<{ code: number; output: string }> => new Promise((resolve) => {
  const child = spawn("opencode", [
    "run", "--format", "json", "--model", `push/${PROOF_MODEL}`, "--dangerously-skip-permissions", "--", "Add a memo line under the number in note.txt",
  ], {
    cwd: "/workspace",
    // An open stdin pipe makes `opencode run` wait for its end.
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: "/home/agent",
      CI: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_CONFIG_CONTENT: config,
    },
  });
  let output = "";
  const take = (chunk: Buffer): void => { output += chunk.toString("utf8"); };
  child.stdout.on("data", take);
  child.stderr.on("data", take);
  const timer = setTimeout(() => { child.kill(); }, 90_000);
  child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? 1, output }); });
});

const main = async (): Promise<void> => {
  const stub = await startStub();
  mkdirSync("/home/agent/.config/opencode/node_modules", { recursive: true });
  writeFileSync("/home/agent/.config/opencode/package-lock.json", NO_INSTALL);
  mkdirSync("/workspace", { recursive: true });
  writeFileSync("/workspace/note.txt", `${REAL}\n`);
  const ran = await runAgent(proofConfig(stub.url));
  await stub.close();
  const file = readFileSync("/workspace/note.txt", "utf8");
  const problem = judge(ran.output, file);
  process.stdout.write(ran.output);
  process.stdout.write(`\nexit: ${ran.code}\nfile: ${JSON.stringify(file)}\n`);
  if (problem) {
    process.stderr.write(`${problem}\n`);
    process.exitCode = 1;
  }
};

const invoked = process.argv[1]?.endsWith("run.ts") === true;
if (invoked) {
  try {
    await main();
  } catch (error: unknown) {
    process.stderr.write(`${error instanceof Error ? error.message : "proof failed"}\n`);
    process.exitCode = 1;
  }
}
