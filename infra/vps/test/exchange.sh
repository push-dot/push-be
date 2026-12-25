#!/usr/bin/env bash
# push-deploy "up" against the real docker compose, on small stand-in services: the second container of a
# --scale gets the new image and the new settings, the last up keeps it, and an unhealthy one leaves the old
# one running. Needs a running Docker daemon.
set -euo pipefail
cd "$(dirname "$0")/.."

busybox_image="$(grep -oE 'busybox:[^[:space:]]+@sha256:[0-9a-f]{64}' compose.yaml | head -1)"
[ -n "$busybox_image" ] || { echo "exchange: busybox image not found in compose.yaml" >&2; exit 1; }
work="$(mktemp -d)"
project="exchange-test-$$"
cleanup() {
  docker compose -p "$project" --env-file "$work/push-be/.env" -f "$work/push-be/releases/aaaaaaa/infra/vps/compose.yaml" \
    down -v --remove-orphans --rmi local >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
fail() { echo "exchange: $*" >&2; cat "$work/out" >&2; exit 1; }

printf '#!/bin/sh\ncat >/dev/null\n' >"$work/check"
chmod +x "$work/check"
mkdir -p "$work/push-be"
: >"$work/push-be/.env"
sed "s|/opt/push-be|$work/push-be|g; s|/usr/local/lib/push/check-compose|$work/check|; s|^PROJECT=push-ai\$|PROJECT=$project|; s|\"\$PROJECT\" = push-ai \]|\"\$PROJECT\" = $project ]|" \
  bin/push-deploy | sed 's/^    docker image prune -f >\/dev\/null$/    :/' >"$work/push-deploy"
# A developer's own dangling images stay.
! grep -q 'image prune' "$work/push-deploy" || { echo "exchange: the copy still prunes images" >&2; exit 1; }
grep -q "\"\$PROJECT\" = $project \]" "$work/push-deploy" || { echo "exchange: the copy still names the real project" >&2; exit 1; }

release() { # <sha> <image word> <setting> <health command>
  local dir="$work/push-be/releases/$1/infra/vps" s
  mkdir -p "$dir"
  printf 'FROM %s\nRUN echo %s >/word\nCMD ["sleep", "600"]\n' "$busybox_image" "$2" >"$dir/Dockerfile"
  {
    echo "services:"
    for s in push-bot push-agent dispatcher; do
      printf '  %s:\n    build: {context: ., provenance: "disabled=true", sbom: false}\n    image: %s-%s:local\n' "$s" "$project" "$s"
      printf '    init: true\n    stop_grace_period: 2s\n    mem_limit: 32m\n    environment: {SETTING: "%s"}\n' "$3"
      printf '    healthcheck: {test: ["CMD-SHELL", "%s"], interval: 1s, retries: 3}\n' "$4"
    done
  } >"$dir/compose.yaml"
}
up() { bash "$work/push-deploy" up "$1" >"$work/out" 2>&1; }
ids() { docker ps -a -q --no-trunc --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$1"; }
holds() { # <service> <word> <setting>
  local id
  id="$(ids "$1")"
  [ "$(wc -w <<<"$id")" -eq 1 ] || fail "$1 has not exactly one container: $id"
  [ "$(docker exec "$id" cat /word)" = "$2" ] || fail "$1 runs the wrong image"
  [ "$(docker exec "$id" printenv SETTING)" = "$3" ] || fail "$1 runs the wrong settings"
}

release aaaaaaa first one true
release bbbbbbb second two true
release ccccccc third three false
up aaaaaaa || fail "the first start failed"
first="$(ids push-bot)"
up aaaaaaa || fail "the same release failed"
[ "$(ids push-bot)" = "$first" ] || fail "the same release replaced a container"
up bbbbbbb || fail "the new release failed"
for s in push-bot push-agent dispatcher; do grep -q "$s exchanged" "$work/out" || fail "$s not exchanged"; done
for s in push-bot push-agent dispatcher; do holds "$s" second two; done
second="$(ids push-bot)"
# The unhealthy release never turns healthy: two seconds of waiting are enough here.
sed -i.bak 's/^HEALTHY_CHECKS=45$/HEALTHY_CHECKS=2/' "$work/push-deploy"
! up ccccccc || fail "an unhealthy release passed"
[ "$(ids push-bot)" = "$second" ] || fail "the unhealthy release touched the old container"
holds push-bot second two
[ "$(docker inspect -f '{{.State.Running}}' "$second")" = true ] || fail "the old container stopped"

echo "push-deploy exchange checks passed"
