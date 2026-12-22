#!/usr/bin/env bash
# Create a Neon backup branch that Neon deletes by itself after 7 days.
# Stops when the project has no free branch place. Never deletes a branch, never changes the plan.
# Needs: curl, jq. The API key and the connection URI are never printed.
set -euo pipefail

for name in NEON_API_KEY NEON_PROJECT_ID; do
  if [ -z "${!name:-}" ]; then
    echo "missing required env: $name" >&2
    exit 1
  fi
done

# Branches included in the plan. More than this can cost money.
max_branches=10
api="${NEON_API_URL:-https://console.neon.tech/api/v2}/projects/$NEON_PROJECT_ID/branches"
auth="Authorization: Bearer $NEON_API_KEY"

count="$(curl -fsS -H "$auth" "$api?limit=100" | jq -er '.branches | length')"
if [ "$count" -ge "$max_branches" ]; then
  echo "no free branch place: $count of $max_branches used. Nothing was created." >&2
  exit 1
fi

expires_at="$(date -u -d '+7 days' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -v+7d +%Y-%m-%dT%H:%M:%SZ)"
name="backup-$(date -u +%Y%m%d-%H%M%S)"
body="$(jq -n --arg name "$name" --arg expires_at "$expires_at" '{branch: {name: $name, expires_at: $expires_at}}')"
id="$(curl -fsS -X POST -H "$auth" -H 'Content-Type: application/json' -d "$body" "$api" | jq -er '.branch.id')"

# Read it back: a copy without an expiry would stay forever.
shown="$(curl -fsS -H "$auth" "$api/$id" | jq -r '.branch.expires_at // ""')"
if ! jq -en --arg a "$shown" --arg b "$expires_at" '($a | sub("\\.[0-9]+Z$"; "Z") | fromdate) == ($b | fromdate)' >/dev/null 2>&1; then
  echo "branch $name ($id) was created, but Neon does not show the expiry $expires_at. Set it by hand." >&2
  exit 1
fi
printf 'backup branch %s (%s) expires at %s\n' "$name" "$id" "$expires_at"
