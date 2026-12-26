#!/usr/bin/env bash
# Says whether this run may skip the service tests: develop was fully green with exactly the same content.
# Prints reuse=true or reuse=false, the reason on stderr. Anything unclear is false, and the exit code is 0.
set -u

: "${EVENT_NAME:=}"
: "${REF_NAME:=}"
: "${BASE_REF:=}"
: "${GITHUB_REPOSITORY:=}"
: "${HEAD_REPOSITORY:=}"
: "${GH_TOKEN:=}"
: "${GITHUB_API_URL:=https://api.github.com}"

# The job names of ci.yml that must have succeeded on develop.
required='["test-ai (3.12)","test-ai (3.15)","lint-ai","lint-ts","test-gateway","test-db","test-browser","test-core","test-code-api","test-sms-api","test-vps","test-vps-logs","test-reader","bundle-core","bundle-gateway","bundle-code-api","path-test-staging"]'

answer() {
  echo "green-tree: $2" >&2
  echo "reuse=$1"
  exit 0
}

# The token goes in on stdin, so that it is not in the process list.
api() {
  printf 'Authorization: Bearer %s\n' "$GH_TOKEN" |
    curl --silent --fail --max-time 10 -H @- -H 'Accept: application/vnd.github+json' \
      "$GITHUB_API_URL/repos/$GITHUB_REPOSITORY/actions/$1"
}

all_jobs_green() {
  local page=1 jobs='[]' body total
  while [ "$page" -le 10 ]; do
    body="$(api "runs/$1/jobs?filter=latest&per_page=100&page=$page")" || return 1
    jobs="$(jq -c --argjson seen "$jobs" '$seen + .jobs' <<<"$body")" || return 1
    total="$(jq -er '.total_count' <<<"$body")" || return 1
    if [ "$(jq 'length' <<<"$jobs")" -ge "$total" ]; then
      jq -e --argjson required "$required" \
        '. as $jobs | all($required[]; . as $name | [$jobs[] | select(.name == $name) | .conclusion] | length > 0 and all(. == "success"))' \
        <<<"$jobs" >/dev/null
      return
    fi
    jq -e '.jobs | length > 0' <<<"$body" >/dev/null || return 1
    page=$((page + 1))
  done
  return 1
}

case "$EVENT_NAME" in
  push)
    [ "$REF_NAME" = main ] || answer false "not a push to main"
    ;;
  pull_request)
    [ "$BASE_REF" = main ] || answer false "not a pull request to main"
    { [ -n "$HEAD_REPOSITORY" ] && [ "$HEAD_REPOSITORY" = "$GITHUB_REPOSITORY" ]; } ||
      answer false "a pull request from another repository"
    ;;
  *) answer false "event $EVENT_NAME" ;;
esac

tree="$(git rev-parse --verify 'HEAD^{tree}')" || answer false "no content hash"
commits="$(git log -20 --format='%H %T' origin/develop --)" || answer false "no origin/develop"
matched=false
while read -r commit commit_tree; do
  [ "$commit_tree" = "$tree" ] || continue
  matched=true
  runs="$(api "workflows/ci.yml/runs?head_sha=$commit&branch=develop&event=push&status=success&per_page=20")" ||
    answer false "the GitHub API did not answer"
  ids="$(jq -r --arg sha "$commit" \
    '.workflow_runs[] | select(.head_sha == $sha and .head_branch == "develop" and .event == "push" and .status == "completed" and .conclusion == "success") | .id' \
    <<<"$runs")" || answer false "unreadable answer"
  for id in $ids; do
    all_jobs_green "$id" && answer true "develop run $id was green with this content"
  done
done <<<"$commits"

[ "$matched" = true ] || answer false "no recent develop commit has this content"
answer false "no develop run of this content had every job green"
