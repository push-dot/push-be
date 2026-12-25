import { test } from "node:test";
import assert from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const script = path.join(import.meta.dirname, "green-tree.sh");
const workflow = readFileSync(path.join(import.meta.dirname, "../workflows/ci.yml"), "utf8");
const names = JSON.parse(readFileSync(script, "utf8").match(/^required='(.*)'$/m)[1]);

const root = mkdtempSync(path.join(tmpdir(), "green-tree-"));
const repo = path.join(root, "repo");
const bin = path.join(root, "bin");
mkdirSync(repo);
mkdirSync(bin);

// Stands in for curl: answers from files in $FAKE, and fails like --fail when there is none.
writeFileSync(path.join(bin, "curl"), `#!/usr/bin/env bash
url="\${!#}"
case "$url" in
  */workflows/ci.yml/runs?*) file=runs.json ;;
  */jobs?*) file="jobs-\${url##*&page=}.json" ;;
esac
cat "$FAKE/$file" 2>/dev/null || exit 22
`);
chmodSync(path.join(bin, "curl"), 0o755);

const git = (...args) => execFileSync("git", args, {
  cwd: repo,
  encoding: "utf8",
  env: {
    ...process.env, GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
  },
}).trim();

git("init", "-q", "-b", "main");
writeFileSync(path.join(repo, "a.txt"), "one");
git("add", "a.txt");
git("commit", "-q", "-m", "develop");
const developed = git("rev-parse", "HEAD");
git("update-ref", "refs/remotes/origin/develop", developed);
// The same content under another commit, as a merge to main makes it.
git("commit", "-q", "--allow-empty", "-m", "main");
const same = git("rev-parse", "HEAD");
writeFileSync(path.join(repo, "a.txt"), "two");
git("commit", "-q", "-am", "changed");
const changed = git("rev-parse", "HEAD");

const green = names.map((name) => ({ name, conclusion: "success" }));
const goodRun = { id: 7, head_sha: developed, head_branch: "develop", event: "push", status: "completed", conclusion: "success" };

function reuse({ env = {}, head = same, run = goodRun, pages = [green], total = pages.flat().length } = {}) {
  const fake = mkdtempSync(path.join(root, "fake-"));
  if (run) {writeFileSync(path.join(fake, "runs.json"), JSON.stringify({ workflow_runs: [run] }));}
  pages.forEach((jobs, index) =>
    writeFileSync(path.join(fake, `jobs-${index + 1}.json`), JSON.stringify({ total_count: total, jobs })));
  git("checkout", "-q", head);
  const result = spawnSync("bash", [script], {
    cwd: repo,
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`, FAKE: fake, EVENT_NAME: "push", REF_NAME: "main",
      GITHUB_REPOSITORY: "owner/repo", GH_TOKEN: "made-up", ...env,
    },
  });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stdout, /^reuse=(true|false)\n$/);
  assert.match(result.stderr, /green-tree: /);
  return result.stdout.trim() === "reuse=true";
}

const pull = { EVENT_NAME: "pull_request", REF_NAME: "5/merge", BASE_REF: "main", HEAD_REPOSITORY: "owner/repo" };

void test("the same content with every job green is reused", () => {
  assert.strictEqual(reuse(), true);
  assert.strictEqual(reuse({ env: pull }), true);
});

void test("the jobs of every page count", () => {
  assert.strictEqual(reuse({ pages: [green.slice(0, 5), green.slice(5)] }), true);
  assert.strictEqual(reuse({ pages: [green.slice(0, 5)], total: green.length }), false);
});

void test("other content is not reused", () => {
  assert.strictEqual(reuse({ head: changed }), false);
});

void test("a run that is not green is not reused", () => {
  assert.strictEqual(reuse({ run: { ...goodRun, conclusion: "failure" } }), false);
});

void test("a skipped job is not reused", () => {
  const jobs = green.map((job) => (job.name === "test-vps-logs" ? { ...job, conclusion: "skipped" } : job));
  assert.strictEqual(reuse({ pages: [jobs] }), false);
});

void test("a missing job is not reused", () => {
  assert.strictEqual(reuse({ pages: [green.filter((job) => job.name !== "path-test-staging")] }), false);
});

void test("an API error is not reused", () => {
  assert.strictEqual(reuse({ run: null }), false);
  assert.strictEqual(reuse({ pages: [], total: green.length }), false);
});

void test("a pull request from a fork or an unknown repository is not reused", () => {
  assert.strictEqual(reuse({ env: { ...pull, HEAD_REPOSITORY: "someone/repo" } }), false);
  assert.strictEqual(reuse({ env: { ...pull, HEAD_REPOSITORY: "" } }), false);
  assert.strictEqual(reuse({ env: { ...pull, BASE_REF: "develop" } }), false);
});

void test("a push to another branch is not reused", () => {
  assert.strictEqual(reuse({ env: { REF_NAME: "develop" } }), false);
});

void test("every required job is a job of ci.yml", () => {
  for (const name of names) {
    const [job, version] = name.split(/ \(|\)/);
    assert.match(workflow, new RegExp(`^  ${job}:$`, "m"));
    if (version) {assert.ok(workflow.includes(`"${version}"`), name);}
  }
});

void test("only a pull request to main compares the content with staging, without a secret", () => {
  const job = /^ {2}release-content:\n((?: {4}.*\n|\n)+)/m.exec(workflow)?.[1] ?? "";
  assert.match(job, /if: github\.event_name == 'pull_request' && github\.base_ref == 'main'\n/);
  assert.match(job, /fetch-depth: 0/);
  assert.match(job, /--only-content --expect-tree "\$\(git rev-parse 'HEAD\^\{tree\}'\)"/);
  assert.doesNotMatch(job, /secrets\.|environment:|needs:/);
  // No environment here: a repository variable would be the production address.
  assert.match(job, /STAGING_GATEWAY_ORIGIN: https:\/\/push-be-staging\.youngjoon568\.workers\.dev\n/);
  assert.doesNotMatch(job, /vars\./);
});
