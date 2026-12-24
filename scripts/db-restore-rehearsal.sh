#!/usr/bin/env bash
# Rehearse a Neon point-in-time restore on a new branch. The branch is kept.
# Needs: curl, jq, psql. The connection URI is never printed.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

for name in NEON_API_KEY NEON_PROJECT_ID NEON_PARENT_BRANCH_ID; do
  if [ -z "${!name:-}" ]; then
    echo "missing required env: $name" >&2
    exit 1
  fi
done

NEON_DATABASE="${NEON_DATABASE:-neondb}"
NEON_ROLE="${NEON_ROLE:-neondb_owner}"
if [ -z "${REHEARSAL_AT:-}" ]; then
  REHEARSAL_AT="$(date -u -d '-1 hour' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -v-1H +%Y-%m-%dT%H:%M:%SZ)"
fi

for cmd in curl jq psql; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "required command not found: $cmd" >&2; exit 1; }
done

api="https://console.neon.tech/api/v2"
branch_name="rehearsal-$(date -u +%Y%m%d-%H%M)"
body="$(jq -n \
  --arg name "$branch_name" \
  --arg parent_id "$NEON_PARENT_BRANCH_ID" \
  --arg parent_timestamp "$REHEARSAL_AT" \
  '{branch: {name: $name, parent_id: $parent_id, parent_timestamp: $parent_timestamp}, endpoints: [{type: "read_write"}]}')"

branch_id="$(curl -fsS -X POST \
  -H "Authorization: Bearer $NEON_API_KEY" \
  -H "Content-Type: application/json" \
  -d "$body" \
  "$api/projects/$NEON_PROJECT_ID/branches" | jq -er '.branch.id')"

ready=
for ((i = 0; i < 60; i++)); do
  ops="$(curl -fsS -H "Authorization: Bearer $NEON_API_KEY" \
    "$api/projects/$NEON_PROJECT_ID/operations?branch_id=$branch_id")"
  if jq -e '(.operations // []) | any(.[]; .status == "failed")' <<<"$ops" >/dev/null; then
    echo "neon branch operation failed" >&2
    exit 1
  fi
  if jq -e '(.operations // []) as $o | (($o | length) > 0 and ($o | all(.[]; .status == "finished")))' <<<"$ops" >/dev/null; then
    ready=1
    break
  fi
  sleep 5
done
if [ -z "$ready" ]; then
  echo "timed out waiting for neon branch operations" >&2
  exit 1
fi

uri="$(curl -fsS -H "Authorization: Bearer $NEON_API_KEY" \
  "$api/projects/$NEON_PROJECT_ID/connection_uri?branch_id=$branch_id&database_name=$NEON_DATABASE&role_name=$NEON_ROLE" |
  jq -er '.uri')"
if [ -z "$uri" ]; then
  echo "empty connection uri" >&2
  exit 1
fi

psql "$uri" -v ON_ERROR_STOP=1 -q -f db/tests/schema_checks.sql
migration="$(psql "$uri" -v ON_ERROR_STOP=1 -At -c "SELECT max(name) FROM schema_migrations")"
users="$(psql "$uri" -v ON_ERROR_STOP=1 -At -c "SELECT count(*) FROM users")"
printf 'latest schema migration: %s\n' "$migration"
printf 'users count: %s\n' "$users"
printf 'rehearsal branch %s (%s) from %s: schema checks passed\n' "$branch_name" "$branch_id" "$REHEARSAL_AT"
echo 'The branch is kept. Delete it only by hand after approval.'