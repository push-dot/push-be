#!/usr/bin/env bash
# push-deploy "reader" against a fake docker: refused on production, bad minutes, low memory,
# a deploy that holds the lock, an image that is missing or old, a reader that does not become
# healthy, stop when it is absent, and a production up that does not call the reader.
set -euo pipefail
cd "$(dirname "$0")/.."

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
export FAKE="$work/fake"
sha=abc1234
mkdir -p "$work/bin" "$work/push-be/releases/$sha" "$work/push-be-staging/releases/$sha" \
  "$work/push-be/current" "$work/push-be-staging/current" "$FAKE/c"
: >"$work/push-be/.env"
: >"$work/push-be-staging/.env"
sed "s|/opt/push-be|$work/push-be|g; s|/proc/meminfo|$work/meminfo|" bin/push-deploy >"$work/push-deploy"
echo '{"services":{"staging-picture-reader":{"mem_limit":"1258291200","image":"picture-reader:staging"}}}' >"$FAKE/config.json"

cat >"$work/bin/docker" <<'FAKE_DOCKER'
#!/usr/bin/env bash
echo "$*" >>"$FAKE/calls"
if [ "$1" = image ] && [ "$2" = inspect ]; then
  [ -f "$FAKE/image-created" ] || exit 1
  [ "$3" = -f ] && cat "$FAKE/image-created"
  exit 0
fi
if [ "$1" = inspect ]; then
  cat "$FAKE/health"
  exit 0
fi
case "$*" in
  *"config --format json"*) cat "$FAKE/config.json" ;;
  *"rm -sf"*) rm -f "$FAKE/c/id" ;;
  *" build "*) echo '2099-01-01T00:00:00Z' >"$FAKE/image-created" ;;
  *" up -d "*)
    echo "minutes=${READER_MINUTES-}" >>"$FAKE/calls"
    echo c1 >"$FAKE/c/id"
    ;;
  *"ps -a -q"*) [ -f "$FAKE/c/id" ] && cat "$FAKE/c/id" ;;
esac
exit 0
FAKE_DOCKER
printf '#!/bin/sh\nexit 0\n' >"$work/bin/sleep"
cat >"$work/bin/flock" <<'FAKE_FLOCK'
#!/usr/bin/env python3
import fcntl, sys
fd = int(sys.argv[-1])
flags = fcntl.LOCK_EX
if "-n" in sys.argv[1:-1]:
    flags |= fcntl.LOCK_NB
try:
    fcntl.flock(fd, flags)
except OSError:
    sys.exit(1)
FAKE_FLOCK
chmod +x "$work/bin/"* "$work/push-deploy"
export PATH="$work/bin:$PATH"

fail() { echo "reader: $*" >&2; cat "$FAKE/calls" >&2 2>/dev/null || true; exit 1; }
last() { tail -n 1 <<<"$1"; }
run() { bash "$work/push-deploy" "$@" 2>&1; }
reset() {
  : >"$FAKE/calls"
  rm -f "$FAKE/c/id" "$FAKE/image-created"
  echo 'true healthy' >"$FAKE/health"
  echo "MemAvailable: 8000000 kB" >"$work/meminfo"
}

refused() {
  reset
  out="$(run "$@")" && fail "$* was allowed: $out"
  [ ! -s "$FAKE/calls" ] || fail "$* touched docker"
}

refused reader start 30
refused reader stop
refused staging reader
refused staging reader start
refused staging reader start 0
refused staging reader start 181
refused staging reader start 015
refused staging reader start 30 extra
refused staging reader stop extra
refused staging reader restart 30

reset
python3 -c 'import fcntl, time, sys
f = open(sys.argv[1], "a+")
fcntl.flock(f.fileno(), fcntl.LOCK_EX)
time.sleep(30)
' "$work/push-be-staging/.deploy.lock" &
holder=$!
/bin/sleep 0.3
out="$(run staging reader start 30)" || fail "a held lock failed the start: $out"
kill "$holder" 2>/dev/null || true
wait "$holder" 2>/dev/null || true
[ "$(last "$out")" = "reader: skipped (deploy)" ] || fail "held lock: $out"
[ ! -s "$FAKE/calls" ] || fail "a held lock touched docker"

reset
echo "MemAvailable: 1000 kB" >"$work/meminfo"
out="$(run staging reader start 30)" || fail "low memory failed: $out"
[ "$(last "$out")" = "reader: skipped (memory)" ] || fail "low memory: $out"
grep -q 'up -d' "$FAKE/calls" && fail "low memory started the reader"

reset
echo '2099-01-01T00:00:00Z' >"$FAKE/image-created"
out="$(run staging reader start 45)" || fail "start failed: $out"
[ "$(last "$out")" = "reader: started" ] || fail "start: $out"
grep -q ' build ' "$FAKE/calls" && fail "a current image was built again"
grep -q 'minutes=45' "$FAKE/calls" || fail "the minutes were not passed"

reset
echo '2000-01-01T00:00:00Z' >"$FAKE/image-created"
out="$(run staging reader start 180)" || fail "an old image failed: $out"
[ "$(last "$out")" = "reader: started" ] || fail "old image: $out"
[ "$(grep -c 'profile reader build' "$FAKE/calls")" = 1 ] || fail "an old image was not built once"

reset
out="$(run staging reader start 30)" || fail "a missing image failed: $out"
[ "$(last "$out")" = "reader: started" ] || fail "missing image: $out"
[ "$(grep -c 'profile reader build' "$FAKE/calls")" = 1 ] || fail "a missing image was not built"

reset
echo '2099-01-01T00:00:00Z' >"$FAKE/image-created"
echo 'true starting' >"$FAKE/health"
out="$(run staging reader start 30)" && fail "an unhealthy reader succeeded: $out"
[ "$(last "$out")" = "reader: failed" ] || fail "unhealthy: $out"
[ ! -e "$FAKE/c/id" ] || fail "an unhealthy reader was left running"

reset
out="$(run staging reader stop)" || fail "stop with no reader failed: $out"
[ "$(last "$out")" = "reader: stopped" ] || fail "stop: $out"
echo c1 >"$FAKE/c/id"
out="$(run staging reader stop)" || fail "stop failed: $out"
[ "$(last "$out")" = "reader: stopped" ] || fail "stop with a reader: $out"
[ ! -e "$FAKE/c/id" ] || fail "stop left the reader"

# Production up must not gain a reader call. Staging up adds only the stop.
reset
set +e
bash "$work/push-deploy" up "$sha" >"$work/prod-out" 2>&1
prod=$?
set -e
[ "$prod" != 0 ] || fail "production up ran without check-compose"
grep -q 'profile reader' "$FAKE/calls" && fail "production up called the reader: $(cat "$FAKE/calls")"
cp "$FAKE/calls" "$work/prod-calls"
reset
set +e
bash "$work/push-deploy" staging up "$sha" >"$work/stage-out" 2>&1
stage=$?
set -e
[ "$stage" != 0 ] || fail "staging up ran without check-compose"
grep 'profile reader' "$FAKE/calls" >"$work/stage-only" || true
echo "production up diff, lines only staging runs:"
cat "$work/stage-only"
count="$(grep -c . "$work/stage-only" || true)"
[ "$count" = 1 ] || fail "staging up changed more than the stop"
grep -q 'rm -sf staging-picture-reader' "$work/stage-only" || fail "staging up did not stop the reader"
grep -q 'profile reader' "$work/prod-calls" && fail "the production side of the diff is not empty"

echo "push-deploy reader checks passed"
