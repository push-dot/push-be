#!/usr/bin/env bash
# push-deploy "up" against a fake docker: push-bot, push-agent and dispatcher are exchanged without a gap, and every
# case where that must not happen. test/exchange.sh asks the real docker whether compose does what is faked here.
set -euo pipefail
cd "$(dirname "$0")/.."

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
export FAKE="$work/fake"
sha=abc1234
mkdir -p "$work/bin" "$work/push-be/releases/$sha" "$FAKE/c"
: >"$work/push-be/.env"
printf '#!/bin/sh\ncat >/dev/null\n' >"$work/check"
sed "s|/opt/push-be|$work/push-be|g; s|/usr/local/lib/push/check-compose|$work/check|; s|/proc/meminfo|$work/meminfo|" \
  bin/push-deploy >"$work/push-deploy"

# A container is a file c/<service>.<number> holding "running health hash image".
cat >"$work/bin/docker" <<'FAKE_DOCKER'
#!/usr/bin/env bash
echo "$*" >>"$FAKE/calls"
last="${*: -1}"
want_hash="$(cat "$FAKE/want-hash")"
want_image="$(cat "$FAKE/want-image")"
create() { # <service> <health>
  local n=1
  while [ -e "$FAKE/c/$1.$n" ]; do n=$((n + 1)); done
  echo "true $2 $want_hash $want_image" >"$FAKE/c/$1.$n"
}
field() { cut -d' ' -f"$2" "$FAKE/c/$1"; }
if [ "$1" = compose ]; then
  shift 7
  case "$*" in
    "config --format json") cat "$FAKE/config.json" ;;
    "config --services") jq -r '.services | keys[]' "$FAKE/config.json" ;;
    "config --hash "*) echo "$last $want_hash" ;;
    "ps -a -q "*) for f in "$FAKE/c/$last".*; do [ ! -e "$f" ] || basename "$f"; done ;;
    "up -d --no-deps --no-recreate --scale "*)
      [ ! -e "$FAKE/kill-on-scale" ] || { create "$last" starting; kill -KILL "$PPID"; exit 1; }
      create "$last" "$(cat "$FAKE/new-health-$last" 2>/dev/null || cat "$FAKE/new-health")"
      ;;
    "up -d --build --remove-orphans")
      # Like compose: a service ends with one container of this release.
      for s in push-bot push-agent dispatcher; do
        have=0
        for f in "$FAKE/c/$s".*; do
          [ -e "$f" ] || continue
          if [ "$(cut -d' ' -f3,4 "$f")" = "$want_hash $want_image" ] && [ "$have" = 0 ]; then have=1; else rm "$f"; echo "recreated $s" >>"$FAKE/calls"; fi
        done
        [ "$have" = 1 ] || create "$s" healthy
      done
      ;;
  esac
  exit 0
fi
case "$1 $2" in
  "inspect -f")
    case "$3" in
      *State.Running*) echo "$(field "$last" 1) $(field "$last" 2)" ;;
      *config-hash*) field "$last" 3 ;;
      *Config.Image*) echo "${last%.*}:local" ;;
      *) field "$last" 4 ;;
    esac
    ;;
  "image inspect") echo "$want_image" ;;
  "stop "*) sed 's/^true /false /' "$FAKE/c/$last" >"$FAKE/c/$last.tmp" && mv "$FAKE/c/$last.tmp" "$FAKE/c/$last" ;;
  "rm "*) rm "$FAKE/c/$last" ;;
esac
FAKE_DOCKER
printf '#!/bin/sh\n' >"$work/bin/sleep"
printf '#!/bin/sh\n' >"$work/bin/find"
if ! command -v flock >/dev/null; then
  printf '#!/bin/sh\n' >"$work/bin/flock"
fi
chmod +x "$work/bin/"* "$work/check"
export PATH="$work/bin:$PATH"

fail() { echo "up: $*" >&2; cat "$work/out" "$FAKE/calls" >&2 2>/dev/null || true; exit 1; }
state() { # the containers, one per word
  local f
  for f in "$FAKE/c/"*; do printf '%s=%s ' "$(basename "$f")" "$(cut -d' ' -f3 "$f")"; done
}
calls() { grep -cE -- "$1" "$FAKE/calls" || true; }
# A running stack of release "one", and a release "two" that changes all three services.
reset() {
  rm -rf "$FAKE" "$work/out"
  mkdir -p "$FAKE/c"
  : >"$FAKE/calls"
  echo two >"$FAKE/want-hash"
  echo img2 >"$FAKE/want-image"
  echo healthy >"$FAKE/new-health"
  echo '{"services":{"push-bot":{"mem_limit":"1342177280","environment":{"QUEUE_BACKEND":"redis"}},"push-agent":{"mem_limit":"402653184","environment":{"QUEUE_BACKEND":"redis"}},"dispatcher":{"mem_limit":"268435456","environment":{"QUEUE_BACKEND":"redis"}}}}' >"$FAKE/config.json"
  echo "true healthy one img1" >"$FAKE/c/push-bot.1"
  echo "true healthy one img1" >"$FAKE/c/push-agent.1"
  echo "true healthy one img1" >"$FAKE/c/dispatcher.1"
  echo "MemAvailable: 8000000 kB" >"$work/meminfo"
}
up() { bash "$work/push-deploy" up "$sha" >"$work/out" 2>&1; }
one_new_each() { [ "$(state)" = "dispatcher.$1=two push-agent.$1=two push-bot.$1=two " ] || fail "$2: $(state)"; }
line() { grep -nE -m1 -- "$1" "$FAKE/calls" | cut -d: -f1; }

reset
up || fail "a change failed"
one_new_each 2 "change"
grep -q 'profile reader' "$FAKE/calls" && fail "production up called the staging reader"
[ "$(line ' build$')" -lt "$(line 'scale push-bot=2')" ] || fail "scaled before the build"
[ "$(line 'scale push-bot=2')" -lt "$(line '^stop push-bot.1$')" ] || fail "stopped the old one first"
[ "$(line '^rm push-bot.1$')" -lt "$(line 'up -d --build --remove-orphans')" ] || fail "the last up ran before the old one was gone"
[ "$(line '^stop push-agent.1$')" -lt "$(line 'up -d --build --remove-orphans')" ] || fail "push-agent was not exchanged first"
[ "$(calls '^recreated ')" = 0 ] || fail "the last up recreated a new container"

reset
echo one >"$FAKE/want-hash"
echo img1 >"$FAKE/want-image"
up || fail "no change failed"
[ "$(state)" = "dispatcher.1=one push-agent.1=one push-bot.1=one " ] && [ "$(calls 'scale|^stop|^rm')" = 0 ] || fail "no change restarted something"

# The same settings with a new image is a change.
reset
echo one >"$FAKE/want-hash"
up || fail "a new image failed"
[ "$(calls 'scale ')" = 3 ] && [ -e "$FAKE/c/push-bot.2" ] || fail "a new image was not exchanged"

reset
echo starting >"$FAKE/new-health"
! up || fail "an unhealthy release passed"
grep -q 'did not become healthy; the old one keeps running' "$work/out" || fail "unhealthy: no line"
[ "$(state)" = "dispatcher.1=one push-agent.1=one push-bot.1=one " ] || fail "unhealthy: $(state)"
[ "$(calls '^stop push-bot.1$')" = 0 ] && [ "$(calls 'up -d --build')" = 0 ] || fail "unhealthy touched the old stack"

reset
echo "MemAvailable: 1000000 kB" >"$work/meminfo"
up || fail "too little memory failed"
grep -q 'push-bot is stopped before the new one starts: .* MB free' "$work/out" || fail "memory: no line"
[ "$(calls 'scale push-bot=2')" = 0 ] || fail "memory: started a second push-bot"
# 976 MB is enough for the small push-agent and for the dispatcher.
[ "$(calls 'scale push-agent=2')" = 1 ] || fail "memory: push-agent was not exchanged"
[ "$(state)" = "dispatcher.2=two push-agent.2=two push-bot.1=two " ] || fail "memory: $(state)"

# 683 MB is too little for two of any of them: the dispatcher too is stopped first.
reset
echo "MemAvailable: 700000 kB" >"$work/meminfo"
up || fail "far too little memory failed"
grep -q 'dispatcher is stopped before the new one starts: .* MB free' "$work/out" || fail "memory: no dispatcher line"
[ "$(calls 'scale ')" = 0 ] || fail "memory: started a second container"
one_new_each 1 "memory: all"

# A new dispatcher that does not become healthy is removed and the old one stays.
reset
echo starting >"$FAKE/new-health-dispatcher"
! up || fail "an unhealthy dispatcher passed"
grep -q 'the new dispatcher did not become healthy; the old one keeps running' "$work/out" || fail "dispatcher: no line"
[ "$(state)" = "dispatcher.1=one push-agent.2=two push-bot.2=two " ] || fail "unhealthy dispatcher: $(state)"
[ "$(calls '^stop dispatcher.1$')" = 0 ] && [ "$(calls 'up -d --build')" = 0 ] || fail "the old dispatcher was touched"

reset
sed 's/"redis"/"postgres"/g' "$FAKE/config.json" >"$FAKE/config.tmp" && mv "$FAKE/config.tmp" "$FAKE/config.json"
up || fail "postgres mode failed"
[ "$(calls 'scale ')" = 0 ] && [ "$(grep -c 'QUEUE_BACKEND=postgres cannot run two' "$work/out")" = 3 ] || fail "postgres: started two"

# Killed while the second one starts: the next run ends with one each.
reset
: >"$FAKE/kill-on-scale"
{ ! up; } 2>/dev/null || fail "a killed run passed"
[ -e "$FAKE/c/push-bot.2" ] || fail "kill: no second container was left to clean up"
rm "$FAKE/kill-on-scale"
up || fail "the run after a kill failed"
[ "$(state)" = "dispatcher.2=two push-agent.2=two push-bot.2=two " ] || fail "after a kill: $(state)"
# Killed after the new one was healthy and before the old one was removed.
reset
echo "false unhealthy one img1" >"$FAKE/c/push-bot.1"
echo "true healthy two img2" >"$FAKE/c/push-bot.2"
up || fail "the run after a half stop failed"
[ "$(state)" = "dispatcher.2=two push-agent.2=two push-bot.2=two " ] || fail "after a half stop: $(state)"
[ "$(calls 'scale push-bot=2')" = 0 ] || fail "started another push-bot though the new one ran"

# Nothing runs yet: the plain up starts it.
reset
rm "$FAKE/c/"*
up || fail "a first start failed"
[ "$(calls 'scale ')" = 0 ] || fail "scaled with nothing running"

# One production up with no picture-reader, from push-deploy at 1979f0f0dc with this fake.
# This release adds one line: config --services. A healthy picture-reader adds one ps, then the inspect that reads it.
cat >"$work/calls-1979" <<'EOF'
compose -p push-ai --env-file WORK/push-be/.env -f WORK/push-be/releases/abc1234/infra/vps/compose.yaml config --format json
compose -p push-ai --env-file WORK/push-be/.env -f WORK/push-be/releases/abc1234/infra/vps/compose.yaml build
compose -p push-ai --env-file WORK/push-be/.env -f WORK/push-be/releases/abc1234/infra/vps/compose.yaml ps -a -q push-bot
inspect -f {{.State.Running}} {{if .State.Health}}{{.State.Health.Status}}{{end}} push-bot.1
compose -p push-ai --env-file WORK/push-be/.env -f WORK/push-be/releases/abc1234/infra/vps/compose.yaml config --hash push-bot
inspect -f {{index .Config.Labels "com.docker.compose.config-hash"}} push-bot.1
inspect -f {{.Config.Image}} push-bot.1
compose -p push-ai --env-file WORK/push-be/.env -f WORK/push-be/releases/abc1234/infra/vps/compose.yaml up -d --no-deps --no-recreate --scale push-bot=2 push-bot
compose -p push-ai --env-file WORK/push-be/.env -f WORK/push-be/releases/abc1234/infra/vps/compose.yaml ps -a -q push-bot
inspect -f {{.State.Running}} {{if .State.Health}}{{.State.Health.Status}}{{end}} push-bot.2
inspect -f {{.State.Running}} {{if .State.Health}}{{.State.Health.Status}}{{end}} push-bot.2
stop push-bot.1
rm push-bot.1
compose -p push-ai --env-file WORK/push-be/.env -f WORK/push-be/releases/abc1234/infra/vps/compose.yaml ps -a -q push-agent
inspect -f {{.State.Running}} {{if .State.Health}}{{.State.Health.Status}}{{end}} push-agent.1
compose -p push-ai --env-file WORK/push-be/.env -f WORK/push-be/releases/abc1234/infra/vps/compose.yaml config --hash push-agent
inspect -f {{index .Config.Labels "com.docker.compose.config-hash"}} push-agent.1
inspect -f {{.Config.Image}} push-agent.1
compose -p push-ai --env-file WORK/push-be/.env -f WORK/push-be/releases/abc1234/infra/vps/compose.yaml up -d --no-deps --no-recreate --scale push-agent=2 push-agent
compose -p push-ai --env-file WORK/push-be/.env -f WORK/push-be/releases/abc1234/infra/vps/compose.yaml ps -a -q push-agent
inspect -f {{.State.Running}} {{if .State.Health}}{{.State.Health.Status}}{{end}} push-agent.2
inspect -f {{.State.Running}} {{if .State.Health}}{{.State.Health.Status}}{{end}} push-agent.2
stop push-agent.1
rm push-agent.1
compose -p push-ai --env-file WORK/push-be/.env -f WORK/push-be/releases/abc1234/infra/vps/compose.yaml ps -a -q dispatcher
inspect -f {{.State.Running}} {{if .State.Health}}{{.State.Health.Status}}{{end}} dispatcher.1
compose -p push-ai --env-file WORK/push-be/.env -f WORK/push-be/releases/abc1234/infra/vps/compose.yaml config --hash dispatcher
inspect -f {{index .Config.Labels "com.docker.compose.config-hash"}} dispatcher.1
inspect -f {{.Config.Image}} dispatcher.1
compose -p push-ai --env-file WORK/push-be/.env -f WORK/push-be/releases/abc1234/infra/vps/compose.yaml up -d --no-deps --no-recreate --scale dispatcher=2 dispatcher
compose -p push-ai --env-file WORK/push-be/.env -f WORK/push-be/releases/abc1234/infra/vps/compose.yaml ps -a -q dispatcher
inspect -f {{.State.Running}} {{if .State.Health}}{{.State.Health.Status}}{{end}} dispatcher.2
inspect -f {{.State.Running}} {{if .State.Health}}{{.State.Health.Status}}{{end}} dispatcher.2
stop dispatcher.1
rm dispatcher.1
compose -p push-ai --env-file WORK/push-be/.env -f WORK/push-be/releases/abc1234/infra/vps/compose.yaml up -d --build --remove-orphans
compose -p push-ai --env-file WORK/push-be/.env -f WORK/push-be/releases/abc1234/infra/vps/compose.yaml ps -a -q push-bot
compose -p push-ai --env-file WORK/push-be/.env -f WORK/push-be/releases/abc1234/infra/vps/compose.yaml ps -a -q push-agent
compose -p push-ai --env-file WORK/push-be/.env -f WORK/push-be/releases/abc1234/infra/vps/compose.yaml ps -a -q dispatcher
image prune -f
EOF
added_services='compose -p push-ai --env-file WORK/push-be/.env -f WORK/push-be/releases/abc1234/infra/vps/compose.yaml config --services'
added_ps='compose -p push-ai --env-file WORK/push-be/.env -f WORK/push-be/releases/abc1234/infra/vps/compose.yaml ps -a -q picture-reader'
added_inspect='inspect -f {{.State.Running}} {{if .State.Health}}{{.State.Health.Status}}{{end}} picture-reader.1'
match_calls() {
  python3 -c '
import pathlib, sys
before = pathlib.Path(sys.argv[1]).read_text().splitlines()
got = pathlib.Path(sys.argv[2]).read_text().splitlines()
expect = before[:-1] + sys.argv[3:] + before[-1:]
if got != expect:
    import difflib
    print("\n".join(difflib.unified_diff(expect, got, lineterm="")), file=sys.stderr)
    sys.exit(1)
' "$work/calls-1979" "$work/got" "$@" || fail "production up calls changed"
}
save_calls() { sed "s|$work|WORK|g" "$FAKE/calls" >"$work/got"; }
add_reader() {
  jq '.services["picture-reader"] = {}' "$FAKE/config.json" >"$FAKE/config.tmp" && mv "$FAKE/config.tmp" "$FAKE/config.json"
}

reset
up || fail "the listed up failed"
save_calls
match_calls "$added_services"

reset
add_reader
echo "true healthy two img2" >"$FAKE/c/picture-reader.1"
up || fail "a healthy reader failed the up"
save_calls
match_calls "$added_services" "$added_ps" "$added_inspect"

reset
add_reader
echo "true starting two img2" >"$FAKE/c/picture-reader.1"
up || fail "an unhealthy reader failed the up"
[ "$(readlink "$work/push-be/current")" = "$work/push-be/releases/$sha" ] || fail "current does not point at the release"
grep -q 'picture-reader is not healthy' "$work/out" || fail "unhealthy reader: no line"

# The staging services have their own names.
grep -q 'prefix=staging-' bin/push-deploy || fail "no staging prefix"

echo "push-deploy up checks passed"
