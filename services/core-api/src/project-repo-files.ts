export const WORKFLOW_PATH = ".github/workflows/push-project.yml";
export const WORKFLOW_FILE = "push-project.yml";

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
  "      - name: Run the coding agent",
  "        uses: anthropics/claude-code-action@v1",
  "        with:",
  "          anthropic_api_key: ${{ inputs.provider == 'push' && secrets.PUSH_AI_KEY || secrets.PUSH_USER_ANTHROPIC_KEY }}",
  "          prompt: |",
  "            Implement docs/tasks.md. Open a pull request when the tasks pass.",
  "          claude_args: \"--max-turns 80\"",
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
  "      - name: Evidence",
  "        run: printf '{\"runId\":\"%s\",\"conclusion\":\"%s\"}\\n' \"${{ inputs.run_id }}\" \"${{ job.status }}\" > push-evidence.json",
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

const GITIGNORE = "node_modules/\n.env\n.DS_Store\npush-evidence.json\n";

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
