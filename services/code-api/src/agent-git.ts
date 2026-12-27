import { maskSensitiveNumbers } from "../../../packages/contracts/src/sensitive-numbers.ts";
import { Checkpointer } from "./checkpoint.ts";
import type { CheckpointTiming } from "./checkpoint.ts";
import { base64Of } from "./http.ts";
import { DiffTally, MAX_BUNDLE, totalsOf } from "./publish.ts";
import type { CheckpointStore, RunInput, RunnerEvent } from "./runner.ts";
import type { Sandbox } from "./sandbox.ts";
import { isEnglish } from "./run-lost.ts";
import { RunError } from "./agent-error.ts";
import { WORKSPACE, PATH, clip, collect, lastLines, valueOf } from "./agent-output.ts";

export function branchOf(sessionId: string): string {
  return `push/code-${sessionId.replaceAll("-", "").slice(0, 8).toLowerCase()}`;
}

export function titleOf(prompt: string): string {
  const line = prompt.split("\n").map((part) => part.trim()).find(Boolean) ?? "Code changes";
  return clip(maskSensitiveNumbers(line), 72);
}

/** The line stored when the agent ended without text: what it left for the user to review. */
export function blankReply(prompt: string, files: number, actions: number): string {
  const english = isEnglish(prompt);
  if (files === 0 && actions > 0) {
    return english ? "I've added an action for you to review." : "확인할 작업을 올려 두었어요.";
  }
  if (files === 0) {return english ? "Please review the changes." : "변경 내용을 확인해 주세요.";}
  return english ? `Please review the ${files} changed files.` : `변경한 파일 ${files}개를 확인해 주세요.`;
}

/** git reads the token from this env value through the credential helper, so no URL or file holds it. */
export function gitAuthEnv(token: string) {
  return {
    PUSH_GIT_TOKEN: token,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "credential.helper",
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "credential.helper",
    GIT_CONFIG_VALUE_1: "!f() { test \"$1\" = get && echo username=x-access-token && echo \"password=$PUSH_GIT_TOKEN\"; }; f",
  };
}

/** Where the session's unapproved commits are unpacked (a git bundle), if it has any. */
export const BUNDLE_FILE = `${WORKSPACE}/.push/pending.bundle`;

/**
 * Puts the session branch where the user left it: the pushed branch (or the base branch), then the
 * unapproved commits from the bundle on top. Commits and edits a discarded publish left are dropped.
 */
export const PREPARE_REPO = `set -euo pipefail
cd ${WORKSPACE}
# A fresh clone is already current: only a kept checkout fetches.
if [ -d repo/.git ]; then
  cd repo
  git fetch --quiet --no-tags origin
else
  git clone --quiet --no-tags "https://github.com/$PUSH_REPO.git" repo
  cd repo
fi
base="$(git symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##')"
git reset --quiet --hard 2>/dev/null || true
git clean -fdq
if git rev-parse --verify --quiet "refs/remotes/origin/$PUSH_BRANCH" >/dev/null; then
  git checkout --quiet -B "$PUSH_BRANCH" "origin/$PUSH_BRANCH"
elif [ -n "$base" ]; then
  git checkout --quiet -B "$PUSH_BRANCH" "origin/$base"
else
  git checkout --quiet -B "$PUSH_BRANCH"
fi
if [ -s "${BUNDLE_FILE}" ]; then
  git fetch --quiet "${BUNDLE_FILE}" HEAD
  git reset --quiet --hard FETCH_HEAD
fi
echo "base=$base"
echo "head=$(git rev-parse --verify --quiet HEAD || true)"`;

/** Writes the bundle (base64 on stdin) to the file, or removes it when stdin is empty. */
export const placeBundleScript = (file: string): string => `const fs = require("fs"), path = require("path");
const file = ${JSON.stringify(file)};
let text = "";
process.stdin.setEncoding("utf8").on("data", (chunk) => { text += chunk; }).on("end", () => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (text) fs.writeFileSync(file, Buffer.from(text, "base64"));
  else fs.rmSync(file, { force: true });
});`;

/** Packs the commits the remote does not have into BUNDLE_FILE.out and prints their head and size. */
export const PACK = `set -euo pipefail
out="${BUNDLE_FILE}.out"
rm -f "$out"
git bundle create --quiet "$out" HEAD --not --remotes=origin
echo "sha=$(git rev-parse HEAD)"
echo "size=$(wc -c < "$out" | tr -d ' ')"`;

/** Where a checkpoint bundle is written (and, on restore, placed). */
export const CHECKPOINT_FILE = `${WORKSPACE}/.push/checkpoint.bundle`;

/**
 * Bundles the working tree as one commit on top of HEAD without touching the agent's branch, index or files:
 * a temporary index, `git add -A` (so .gitignore'd files stay out), and a ref of its own. Prints the tree; with
 * the tree unchanged since PUSH_LAST_TREE it stops there, else it prints the parent, commit and bundle size too.
 */
export const CHECKPOINT = `set -euo pipefail
idx=.git/push-checkpoint.index
if [ -f .git/index ]; then cp .git/index "$idx"; else rm -f "$idx"; fi
export GIT_INDEX_FILE="$idx"
git add -A
tree="$(git write-tree)"
echo "tree=$tree"
if [ "$tree" = "\${PUSH_LAST_TREE:-}" ]; then echo "same=1"; exit 0; fi
parent="$(git rev-parse --verify --quiet HEAD || true)"
if [ -n "$parent" ]; then commit="$(git commit-tree "$tree" -p "$parent" -m checkpoint)"; else commit="$(git commit-tree "$tree" -m checkpoint)"; fi
git update-ref refs/push/checkpoint "$commit"
out="${CHECKPOINT_FILE}"
rm -f "$out"
git bundle create --quiet "$out" refs/push/checkpoint --not --remotes=origin
echo "parent=$parent"
echo "commit=$commit"
echo "size=$(wc -c < "$out" | tr -d ' ')"`;

/**
 * Puts a placed checkpoint back as uncommitted changes on top of PUSH_PARENT, the commit it was taken on. That is
 * the checkout's HEAD (PUSH_HEAD), or a commit the agent made after it (the bundle carries those commits).
 * Any other checkpoint is refused. A failure leaves the clean checkout.
 */
export const RESTORE = `set -euo pipefail
trap 'git reset --quiet --hard "$PUSH_HEAD" || true' ERR
git fetch --quiet "${CHECKPOINT_FILE}" refs/push/checkpoint
if [ "$PUSH_PARENT" != "$PUSH_HEAD" ] && ! git merge-base --is-ancestor "$PUSH_HEAD" "$PUSH_PARENT"; then echo "refused=1"; exit 0; fi
git reset --quiet --hard FETCH_HEAD
git reset --quiet --mixed "$PUSH_PARENT"
echo "restored=1"`;

/** The empty tree: the diff base of a repository without a default branch. */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export const PREPARE_SCRATCH = `set -euo pipefail
mkdir -p ${WORKSPACE}/scratch
cd ${WORKSPACE}/scratch
if [ ! -d .git ]; then git init --quiet; fi
echo "base="`;

/** Commits the run's edits. "ahead" counts the commits the remote does not have, this run's and earlier unapproved ones. */
export const COMMIT = `set -euo pipefail
git add -A
if ! git diff --cached --quiet; then git commit --quiet -m "$PUSH_MESSAGE"; fi
echo "ahead=$(git rev-list --count HEAD --not --remotes=origin 2>/dev/null || echo 0)"`;

export const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: "Push Code",
  GIT_AUTHOR_EMAIL: "code@push.app",
  GIT_COMMITTER_NAME: "Push Code",
  GIT_COMMITTER_EMAIL: "code@push.app",
};

export async function placeBundle(sandbox: Sandbox, bundle: Uint8Array | null, signal: AbortSignal, scrub: (text: string) => string, file = BUNDLE_FILE): Promise<void> {
  const proc = await sandbox.exec(["node", "-e", placeBundleScript(file)], {
    cwd: WORKSPACE, env: { PATH }, signal, stdin: bundle ? base64Of(bundle) : "",
  });
  const lines: Array<string> = [];
  for await (const line of proc.lines) {lines.push(scrub(line));}
  if (await proc.exitCode !== 0) {throw new RunError("REPO_CHECKOUT_FAILED", lastLines(lines));}
}

/** The packed bundle's bytes. Read raw: base64 has nothing a scrub would match. */
export async function readBundle(sandbox: Sandbox, cwd: string, signal: AbortSignal, file = `${BUNDLE_FILE}.out`): Promise<Uint8Array> {
  const proc = await sandbox.exec(["base64", file],{ cwd, env: { PATH }, signal });
  const parts: Array<string> = [];
  for await (const line of proc.lines) {parts.push(line.trim());}
  if (await proc.exitCode !== 0) {throw new RunError("PUBLISH_FAILED", "could not read the bundle");}
  return Uint8Array.from(atob(parts.join("")), (char) => char.codePointAt(0) ?? 0);
}

/**
 * Commits the run's edits and leaves them for approval: a bundle of the commits the remote lacks, and
 * their diff against the base branch. Pushes nothing. Returns the publish id, or null with no new commits.
 */
export async function stage(sandbox: Sandbox, input: RunInput, run: {
  runId: string; repo: string; branch: string; base: string; cwd: string; model: string; summary: string;
  stop: AbortSignal; scrub: (text: string) => string; emit: (event: RunnerEvent) => Promise<void>; saved: () => Promise<void>;
}): Promise<string | null> {
  const title = titleOf(input.prompt);
  const committed = await collect(sandbox, ["bash", "-c", COMMIT], {
    cwd: run.cwd,
    env: { PATH, PUSH_MESSAGE: `${title}\n\nModel: ${run.model}`, ...GIT_IDENTITY },
    signal: run.stop,
  }, run.scrub);
  if (committed.exitCode !== 0) {throw new RunError("COMMIT_FAILED", lastLines(committed.lines));}
  if (Number(valueOf(committed.lines, "ahead")) <= 0) {return null;}
  if (!input.savePublish) {throw new RunError("PUBLISH_UNAVAILABLE", "changes cannot be kept for approval here");}
  const packed = await collect(sandbox, ["bash", "-c", PACK], { cwd: run.cwd, env: { PATH }, signal: run.stop }, run.scrub);
  if (packed.exitCode !== 0) {throw new RunError("PUBLISH_FAILED", lastLines(packed.lines));}
  if (Number(valueOf(packed.lines, "size")) > MAX_BUNDLE) {throw new RunError("PUBLISH_TOO_LARGE", "the changes are larger than 10 MiB");}
  const bundle = await readBundle(sandbox, run.cwd, run.stop);
  const tally = new DiffTally();
  const range = run.base ? [`origin/${run.base}...HEAD`] : [EMPTY_TREE, "HEAD"];
  const diff = await sandbox.exec(["git", "-c", "core.quotepath=off", "diff", "--no-color", "--no-ext-diff", "-M", ...range], {
    cwd: run.cwd, env: { PATH }, signal: run.stop,
  });
  for await (const line of diff.lines) {tally.add(run.scrub(line));}
  if (await diff.exitCode !== 0) {throw new RunError("PUBLISH_FAILED", "could not compute the diff");}
  const saved = await input.savePublish({
    runId: run.runId, repo: run.repo, branch: run.branch, baseBranch: run.base, commitSha: valueOf(packed.lines, "sha"),
    title, summary: run.summary, files: tally.files, diff: tally.diff, diffTruncated: tally.truncated, bundle,
  });
  await run.saved();
  await run.emit({
    kind: "publish_pending",
    payload: { publishId: saved.id, files: saved.files.map((file) => ({ ...file })), totals: { ...totalsOf(saved.files) } },
  });
  return saved.id;
}

/** Takes a checkpoint now and then while the agent works. `scrub` is read at each use: the run's secrets are not all known at the start. */
export function checkpointerOf(sandbox: Sandbox, timing: CheckpointTiming, nowMs: () => number, store: CheckpointStore, cwd: string, stop: AbortSignal, scrub: () => (text: string) => string): Checkpointer {
  let lastTree = "";
  const take = async (signal: AbortSignal): Promise<void> => {
    const taken = await collect(sandbox, ["bash", "-c", CHECKPOINT], { cwd, env: { PATH, PUSH_LAST_TREE: lastTree, ...GIT_IDENTITY }, signal }, scrub());
    if (taken.exitCode !== 0) {throw new RunError("CHECKPOINT_FAILED", lastLines(taken.lines));}
    const tree = valueOf(taken.lines, "tree");
    if (valueOf(taken.lines, "same")) {return;}
    if (Number(valueOf(taken.lines, "size")) > MAX_BUNDLE) {
      lastTree = tree;
      console.error("code checkpoint skipped: CHECKPOINT_TOO_LARGE");
      return;
    }
    const bytes = await readBundle(sandbox, cwd, signal, CHECKPOINT_FILE);
    await store.put(bytes, { parent: valueOf(taken.lines, "parent") });
    lastTree = tree;
  };
  return new Checkpointer(take, timing, nowMs, stop);
}

/**
 * Puts the session's checkpoint back as uncommitted changes when it was taken on the commit the checkout is
 * now on; a checkpoint of another commit (a publish was approved or discarded since) is dropped. A checkpoint
 * that cannot be restored is only logged: the run starts from the clean checkout.
 */
export async function restore(
  sandbox: Sandbox, store: CheckpointStore, head: string, cwd: string, stop: AbortSignal, scrub: (text: string) => string, emit: (event: RunnerEvent) => Promise<void>,
): Promise<void> {
  try {
    const found = await store.get();
    if (!found) {return;}
    if (!head) {
      await store.clear();
      return;
    }
    await placeBundle(sandbox, found.bytes, stop, scrub, CHECKPOINT_FILE);
    const restored = await collect(sandbox, ["bash", "-c", RESTORE], { cwd, env: { PATH, PUSH_HEAD: head, PUSH_PARENT: found.parent }, signal: stop }, scrub);
    if (restored.exitCode !== 0) {throw new RunError("CHECKPOINT_RESTORE_FAILED", lastLines(restored.lines));}
    if (valueOf(restored.lines, "refused")) {
      await store.clear();
      return;
    }
    await emit({ kind: "status", payload: { phase: "restored", at: found.createdAt } });
  } catch (error) {
    if (stop.aborted) {throw error;}
    console.error(`code checkpoint restore failed: ${error instanceof RunError ? error.code : "error"}`);
  }
}
