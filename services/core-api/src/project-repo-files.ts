export const WORKFLOW_PATH = ".github/workflows/push-project.yml";
export const WORKFLOW_FILE = "push-project.yml";

const USAGE_STEP = [
  "      - name: Record token usage",
  "        run: |",
  "          node -e '",
  "          const fs = require(\"fs\");",
  "          const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };",
  "          try {",
  "            const items = JSON.parse(fs.readFileSync(process.env.EXECUTION_FILE, \"utf8\"));",
  "            for (const item of Array.isArray(items) ? items : []) {",
  "              const u = (item && item.message && item.message.usage) || (item && item.usage) || null;",
  "              if (!u) continue;",
  "              usage.inputTokens += u.input_tokens || 0;",
  "              usage.outputTokens += u.output_tokens || 0;",
  "              usage.cacheReadTokens += u.cache_read_input_tokens || 0;",
  "              usage.cacheWriteTokens += u.cache_creation_input_tokens || 0;",
  "            }",
  "          } catch (error) {",
  "            console.log(\"usage unavailable: \" + (error instanceof Error ? error.name : typeof error));",
  "          }",
  "          fs.writeFileSync(\"push-usage.json\", JSON.stringify({ usage }) + String.fromCharCode(10));",
  "          '",
  "        env:",
  "          EXECUTION_FILE: ${{ inputs.provider == 'push' && steps.agent_push.outputs.execution_file || steps.agent_byok.outputs.execution_file }}",
  "      - uses: actions/upload-artifact@v4",
  "        with:",
  "          name: push-usage",
  "          path: push-usage.json",
];

const WORKFLOW = [
  "name: Push project",
  "on:",
  "  workflow_dispatch:",
  "    inputs:",
  "      run_id:",
  "        required: true",
  "        type: string",
  "      provider:",
  "        required: false",
  "        type: string",
  "        default: push",
  "permissions:",
  "  contents: write",
  "  pull-requests: write",
  "jobs:",
  "  build:",
  "    runs-on: ubuntu-latest",
  "    timeout-minutes: 60",
  "    steps:",
  "      - uses: actions/checkout@v4",
  "      - name: Run the coding agent on Push credits",
  "        if: inputs.provider == 'push'",
  "        id: agent_push",
  "        uses: anthropics/claude-code-action@v1",
  "        with:",
  "          anthropic_api_key: ${{ secrets.PUSH_USER_ANTHROPIC_KEY }}",
  "          prompt: |",
  "            Implement docs/tasks.md. Open a pull request when the tasks pass.",
  "          claude_args: \"--max-turns 80\"",
  "        env:",
  "          ANTHROPIC_BASE_URL: https://openrouter.ai/api/v1",
  "      - name: Run the coding agent with the user's key",
  "        if: inputs.provider == 'anthropic'",
  "        id: agent_byok",
  "        uses: anthropics/claude-code-action@v1",
  "        with:",
  "          anthropic_api_key: ${{ secrets.PUSH_USER_ANTHROPIC_KEY }}",
  "          prompt: |",
  "            Implement docs/tasks.md. Open a pull request when the tasks pass.",
  "          claude_args: \"--max-turns 80\"",
  ...USAGE_STEP,
  "  verify:",
  "    needs: build",
  "    runs-on: ubuntu-latest",
  "    timeout-minutes: 30",
  "    steps:",
  "      - uses: actions/checkout@v4",
  "      - name: Test",
  "        run: bash scripts/test.sh",
  "      - name: Measure",
  "        run: bash scripts/measure.sh",
  "      - uses: actions/download-artifact@v4",
  "        with:",
  "          name: push-usage",
  "      - name: Evidence",
  "        run: |",
  "          node -e '",
  "          const fs = require(\"fs\");",
  "          let usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };",
  "          try { usage = JSON.parse(fs.readFileSync(\"push-usage.json\", \"utf8\")).usage || usage; } catch (error) { console.error(\"usage file not read: \" + error.name); }",
  "          const evidence = { runId: process.env.RUN_ID, conclusion: \"${{ job.status }}\", usage };",
  "          fs.writeFileSync(\"push-evidence.json\", JSON.stringify(evidence) + String.fromCharCode(10));",
  "          '",
  "        env:",
  "          RUN_ID: ${{ inputs.run_id }}",
  "      - uses: actions/upload-artifact@v4",
  "        with:",
  "          name: push-evidence",
  "          path: push-evidence.json",
].join("\n") + "\n";

const TEST_SCRIPT = [
  "#!/usr/bin/env bash",
  "set -euo pipefail",
  "if [ -f package.json ]; then",
  "  npm test --silent",
  "else",
  "  echo \"no test runner configured yet\"",
  "fi",
].join("\n") + "\n";

const MEASURE_SCRIPT = [
  "#!/usr/bin/env bash",
  "set -euo pipefail",
  "echo \"measure: add project metrics here (name, value, unit)\"",
].join("\n") + "\n";

const GITIGNORE = "node_modules/\n.env\n.DS_Store\npush-evidence.json\npush-usage.json\n";

import type { JsonObject } from "./json.ts";

const projectOf = (value: unknown): JsonObject =>
  (value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {});

const text = (value: unknown): string => (typeof value === "string" ? value : "");

const list = (value: unknown): Array<unknown> => (Array.isArray(value) ? value : []);

const taskMarkdown = (task: unknown): string => {
  if (typeof task === "string") {return "- " + task + "\n";}
  const row = projectOf(task);
  const title = text(row.title);
  const description = text(row.description);
  const acceptance = list(row.acceptance).map(text).filter(Boolean);
  return "### " + title + "\n" + description + "\n" + (acceptance.length ? "Acceptance:\n" + acceptance.map((a) => "- " + a + "\n").join("") : "");
};

export const tasksMarkdown = (title: string, content: unknown): string => {
  const project = projectOf(content);
  const lines = ["# " + title + "\n"];
  const problem = text(project.problem);
  const solution = text(project.solution);
  if (problem) {lines.push("## Problem\n" + problem + "\n");}
  if (solution) {lines.push("## Solution\n" + solution + "\n");}
  const tasks = list(project.tasks);
  if (tasks.length) {lines.push("## Tasks\n" + tasks.map(taskMarkdown).join("\n"));}
  const criteria = list(project.completion_criteria ?? project.completionCriteria).map(text).filter(Boolean);
  if (criteria.length) {lines.push("## Completion criteria\n" + criteria.map((c) => "- " + c + "\n").join(""));}
  const metrics = list(project.metrics).map((m) => {
    const metric = projectOf(m);
    const name = text(metric.name);
    if (!name) {return null;}
    return "- " + name + " (" + text(metric.unit) + "): " + text(metric.measurement) + (metric.target === undefined ? "" : " -> " + String(metric.target)) + "\n";
  }).filter((line): line is string => line !== null);
  if (metrics.length) {lines.push("## Metrics\n" + metrics.join(""));}
  return lines.join("\n");
};

export const initialFiles = (title: string, content: unknown): Array<{ path: string; content: string }> => [
  { path: "README.md", content: "# " + title + "\n\n" + text(projectOf(content).problem) + "\n" },
  { path: "docs/tasks.md", content: tasksMarkdown(title, content) },
  { path: ".gitignore", content: GITIGNORE },
  { path: "scripts/test.sh", content: TEST_SCRIPT },
  { path: "scripts/measure.sh", content: MEASURE_SCRIPT },
  { path: WORKFLOW_PATH, content: WORKFLOW },
];
