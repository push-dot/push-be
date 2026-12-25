import { isEnglish } from "./run-lost.ts";
import { WORKSPACE, clip } from "./agent-output.ts";

export function branchOf(sessionId: string): string {
  return `push/code-${sessionId.replaceAll("-", "").slice(0, 8).toLowerCase()}`;
}

export function titleOf(prompt: string): string {
  const line = prompt.split("\n").map((part) => part.trim()).find(Boolean) ?? "Code changes";
  return clip(line, 72);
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
