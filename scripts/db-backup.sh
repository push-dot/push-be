#!/usr/bin/env bash
# Dump the database and encrypt it with age. No plaintext dump touches disk.
# Needs: age, pg_dump. No upload, no schedule.
set -euo pipefail
umask 077

for name in DATABASE_URL AGE_RECIPIENT BACKUP_DIR; do
  if [ -z "${!name:-}" ]; then
    echo "missing required env: $name" >&2
    exit 1
  fi
done

for cmd in age pg_dump; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "required command not found: $cmd" >&2; exit 1; }
done

if [ ! -d "$BACKUP_DIR" ]; then
  echo "backup dir does not exist: $BACKUP_DIR" >&2
  exit 1
fi

out="$BACKUP_DIR/push-$(date -u +%Y%m%d-%H%M%S).dump.age"
pg_dump -Fc --no-owner "$DATABASE_URL" | age -r "$AGE_RECIPIENT" >"$out"
printf '%s %s bytes\n' "$out" "$(wc -c <"$out" | tr -d '[:space:]')"