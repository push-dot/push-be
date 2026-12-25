#!/usr/bin/env bash
# A deploy unpacks the repo into releases/<sha>. These checks prove that a new folder alone replaces
# no container: part one compares compose's settings hashes, part two creates real containers.
# Part two needs a running Docker daemon and tags stub images with the names in the compose files.
set -euo pipefail
cd "$(dirname "$0")/../../.."
repo="$PWD"

# The shell's environment wins over --env-file.
unset OPENROUTER_API_KEY SENTRY_RELEASE

busybox_image="$(grep -oE 'busybox:[^[:space:]]+@sha256:[0-9a-f]{64}' infra/vps/compose.yaml | head -1)"
[ -n "$busybox_image" ] || { echo "keep-containers: busybox image not found in compose.yaml" >&2; exit 1; }

work="$(mktemp -d)"
project="keep-test-$$"
env_file="$work/env"
made_networks=""
running=""
failed=0

compose() { # <folder> <compose file> <args...>
  docker compose -p "$project" --env-file "$env_file" -f "$work/$1/infra/vps/$2" "${@:3}"
}
cleanup() {
  [ -z "$running" ] || compose one "$running" down -v --remove-orphans >/dev/null 2>&1 || true
  local n
  for n in $made_networks; do docker network rm "$n" >/dev/null 2>&1 || true; done
  rm -rf "$work"
}
trap cleanup EXIT
fail() {
  echo "keep-containers: $*" >&2
  failed=1
}

for dir in one two; do
  mkdir -p "$work/$dir/infra" "$work/$dir/services/ai/src"
  cp -R infra/vps "$work/$dir/infra/vps"
  cp -R "$repo/services/sms-api" "$work/$dir/services/sms-api"
  printf 'FROM %s AS push-bot\nCOPY src /src\n\nFROM %s AS push-agent\nCOPY src /src\n' \
    "$busybox_image" "$busybox_image" >"$work/$dir/services/ai/Dockerfile"
  echo a >"$work/$dir/services/ai/src/a.txt"
done
find "$work/two" -type f -exec touch -t 202001010000 {} +

for k in DATABASE_URL REDIS_PASSWORD AI_SHARED_SECRET DISPATCH_SECRET ADMIN_TOKEN INTERNAL_API_SECRET INTERNAL_JOB_TOKEN OPENROUTER_API_KEY; do
  echo "$k=placeholder" >>"$env_file"
done
printf 'AI_HOST=ai.example.com\nDISPATCH_HOST=dispatch.example.com\nCORE_ORIGIN=https://core.example.com\nSENTRY_RELEASE=aaa\n' >>"$env_file"

# The services that run the AI code, the proxy, and sms-api, per compose file.
names() { # <compose file>
  local p=""
  proxy=proxy
  if [ "$1" = compose.staging.yaml ]; then
    p=staging-
    proxy=staging-front
  fi
  ai="${p}dispatcher ${p}push-bot ${p}push-agent ${p}ingest-worker ${p}notify-worker"
  bot="${p}push-bot"
  agent="${p}push-agent"
  sms="${p}sms-api"
}

# Part one: settings hashes.
hashes() { # <folder> <compose file> <name>
  compose "$1" "$2" config --hash '*' | sort >"$work/$3"
}
hash_of() { # <name> <service>
  awk -v s="$2" '$1 == s { print $2 }' "$work/$1"
}
changed() { # <before> <after> <service>
  [ "$(hash_of "$1" "$3")" != "$(hash_of "$2" "$3")" ]
}
cp "$env_file" "$env_file.base"
for file in compose.yaml compose.staging.yaml; do
  names "$file"
  cp "$env_file.base" "$env_file"
  hashes one "$file" base
  hashes two "$file" moved
  for s in $ai $proxy $sms; do
    [ -n "$(hash_of base "$s")" ] || fail "$file: no settings hash for $s"
    ! changed base moved "$s" || fail "$file: $s settings differ between two release folders"
  done
  cmp -s "$work/base" "$work/moved" || fail "$file: settings hashes differ between two release folders"

  sed 's/^OPENROUTER_API_KEY=.*/OPENROUTER_API_KEY=other/' "$env_file.base" >"$env_file"
  hashes one "$file" key
  for s in $bot $agent; do
    changed base key "$s" || fail "$file: $s kept its hash after OPENROUTER_API_KEY changed"
  done
  ! changed base key "$proxy" || fail "$file: $proxy changed its hash with OPENROUTER_API_KEY"

  sed 's/^SENTRY_RELEASE=.*/SENTRY_RELEASE=bbb/' "$env_file.base" >"$env_file"
  hashes one "$file" release
  for s in $ai; do
    changed base release "$s" || fail "$file: $s kept its hash after SENTRY_RELEASE changed"
  done
  for s in $proxy $sms; do
    ! changed base release "$s" || fail "$file: $s changed its hash with SENTRY_RELEASE"
  done
done
cp "$env_file.base" "$env_file"
[ "$failed" = 0 ] || exit 1
echo "keep-containers: part one (settings hashes) passed"

# Part two: real containers, created and never started.
if ! docker info >/dev/null 2>&1; then
  if [ -n "${CI:-}" ]; then
    echo "keep-containers: part two needs a running Docker daemon" >&2
    exit 1
  fi
  echo "keep-containers: Docker is not running; part two (containers) skipped" >&2
  exit 0
fi

# compose.staging.yaml joins these, which the production project creates.
for n in push-ai_staging-edge push-ai_embed-shared; do
  if ! docker network inspect "$n" >/dev/null 2>&1; then
    docker network create "$n" >/dev/null
    made_networks="$made_networks $n"
  fi
done

create() { # <folder> <compose file> <name>: writes "service container image" lines
  # shellcheck disable=SC2086
  compose "$1" "$2" up --no-start --no-deps --build $ai $proxy $sms \
    || { echo "keep-containers: $2: create from $1/ failed" >&2; exit 1; }
  local s id image
  : >"$work/$3"
  for s in $ai $proxy $sms; do
    id="$(compose "$1" "$2" ps -a -q "$s")"
    [ -n "$id" ] || { echo "keep-containers: $2: no container for $s" >&2; exit 1; }
    image="$(docker inspect --format '{{.Image}}' "$id")"
    echo "$s $id $image" >>"$work/$3"
  done
}
container() { awk -v s="$2" '$1 == s { print $2 }' "$work/$1"; }
image() { awk -v s="$2" '$1 == s { print $3 }' "$work/$1"; }
kept() { # <before> <after> <what happened> <services...>
  local s
  for s in "${@:4}"; do
    [ "$(container "$1" "$s")" = "$(container "$2" "$s")" ] || fail "$file: $s was replaced $3"
  done
}
replaced() { # <before> <after> <what happened> <services...>
  local s
  for s in "${@:4}"; do
    [ "$(container "$1" "$s")" != "$(container "$2" "$s")" ] || fail "$file: $s was kept $3"
  done
}

for file in compose.yaml compose.staging.yaml; do
  names "$file"
  running="$file"
  if [ "$file" = compose.yaml ]; then
    configs="traefik.yml dynamic.yml"
    routes=dynamic.yml
  else
    configs="staging-front.yml staging-front-routes.yml"
    routes=staging-front-routes.yml
  fi

  create one "$file" first
  # Creating a container does not show whether the proxy's user can read its config.
  paths=""
  : >"$work/want"
  for c in $configs; do
    paths="$paths /etc/traefik/$c"
    cat "infra/vps/traefik/$c" >>"$work/want"
  done
  # shellcheck disable=SC2086
  docker run --rm --user 65532:65532 --read-only --cap-drop ALL --network none --entrypoint cat \
    "$(image first "$proxy")" $paths >"$work/got" || fail "$file: user 65532 cannot read the $proxy config"
  cmp -s "$work/want" "$work/got" || fail "$file: the $proxy image does not hold infra/vps/traefik"

  create two "$file" moved
  # shellcheck disable=SC2086
  kept first moved "by a new release folder" $ai $proxy $sms

  echo b >"$work/two/services/ai/src/a.txt"
  create two "$file" code
  # shellcheck disable=SC2086
  replaced moved code "although the AI code changed" $ai
  kept moved code "by an AI code change" "$proxy" "$sms"

  echo "# changed by keep-containers.sh" >>"$work/two/infra/vps/traefik/$routes"
  create two "$file" route
  replaced code route "although its config changed" "$proxy"
  # shellcheck disable=SC2086
  kept code route "by a proxy config change" $ai "$sms"

  create one "$file" back
  # shellcheck disable=SC2086
  replaced route back "by a rollback that changes it" $ai $proxy
  for s in $ai $proxy; do
    [ "$(image first "$s")" = "$(image back "$s")" ] || fail "$file: $s has another image after the rollback"
  done

  compose one "$file" down -v --remove-orphans >/dev/null 2>&1 || fail "$file: could not remove the test project"
  running=""
  echo a >"$work/two/services/ai/src/a.txt"
done

[ "$failed" = 0 ] || exit 1
echo "keep-containers: part two (containers) passed"
