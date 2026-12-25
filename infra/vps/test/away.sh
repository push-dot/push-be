#!/usr/bin/env bash
# push-deploy "away" against a fake docker: each part, back after a signal, a failed step or a closed
# connection, inputs that must do nothing, and a second call while one runs.
set -euo pipefail
cd "$(dirname "$0")/.."

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
export FAKE="$work/fake"
mkdir -p "$work/bin" "$work/push-be-staging/current" "$work/push-be/current" "$FAKE"
# The real script with its two roots moved into the scratch folder.
sed "s|/opt/push-be|$work/push-be|g" bin/push-deploy >"$work/push-deploy"

cat >"$work/bin/docker" <<'FAKE_DOCKER'
#!/usr/bin/env bash
echo "$*" >>"$FAKE/calls"
last="${*: -1}"
[ -z "${FAIL_ON:-}" ] || [[ "$*" != *"$FAIL_ON"* ]] || exit 1
case "$1 $2" in
  "compose -p") echo "id-$last" ;;
  "pause "*) : >"$FAKE/paused-$last" ;;
  "unpause "*) rm -f "$FAKE/paused-$last" ;;
  "network disconnect") : >"$FAKE/off-$last" ;;
  "network connect") rm -f "$FAKE/off-$last" ;;
  "inspect -f")
    if [[ "$3" == *Networks* ]]; then
      [ -e "$FAKE/off-$last" ] && echo "push-ai-staging_internal " || echo "push-ai-staging_internal push-ai_embed-shared "
    else
      [ -e "$FAKE/paused-$last" ] && echo "true true" || echo "true false"
    fi
    ;;
esac
FAKE_DOCKER
cat >"$work/bin/sleep" <<'FAKE_SLEEP'
#!/bin/sh
exec /bin/sleep "${FAKE_SLEEP:-0}"
FAKE_SLEEP
# macOS has no flock: the same lock on the same descriptor. CI uses the real one.
if ! command -v flock >/dev/null; then
  cat >"$work/bin/flock" <<'FAKE_FLOCK'
#!/usr/bin/env python3
import fcntl, sys
fcntl.flock(int(sys.argv[-1]), fcntl.LOCK_EX)
FAKE_FLOCK
fi
chmod +x "$work/bin/"*
export PATH="$work/bin:$PATH"

fail() { echo "away: $*" >&2; cat "$FAKE/calls" >&2 2>/dev/null || true; exit 1; }
run() { bash "$work/push-deploy" "$@"; }
reset() { rm -f "$FAKE"/*; : >"$FAKE/calls"; }
nothing_left() {
  local f
  for f in "$FAKE"/paused-* "$FAKE"/off-*; do
    [ ! -e "$f" ] || fail "$1: a part stayed away"
  done
}
calls() { grep -cE -- "$1" "$FAKE/calls" || true; }

for part in redis push-bot push-agent dispatcher ingest-worker front; do
  reset
  out="$(run staging away "$part" 5)" || fail "$part failed"
  [ "$(calls "^pause id-staging-$part\$")" = 1 ] && [ "$(calls "^unpause id-staging-$part\$")" = 1 ] || fail "$part: wrong calls"
  [ "$(calls '^(pause|unpause|network) ')" = 2 ] || fail "$part: touched more than its container"
  grep -qE "^push-deploy: $part away at .*Z for 5s\$" <<<"$out" || fail "$part: no away line: $out"
  grep -qE "^push-deploy: $part back at .*Z\$" <<<"$out" || fail "$part: no back line: $out"
  [ "$(wc -l <<<"$out")" -eq 2 ] || fail "$part: the log says more than part, times and result"
  nothing_left "$part"
done

# embed: exactly the staging services on the shared network leave it, and the embed server is never named.
on_net="$(awk '/^  [a-z-]+:$/ { s = substr($1, 1, length($1) - 1) } /^      (- embed-shared|embed-shared:)$/ { print s }' compose.staging.yaml | tr '\n' ' ')"
[ "$on_net" = "staging-push-bot staging-push-agent staging-ingest-worker " ] || fail "compose.staging.yaml has these on embed-shared: $on_net"
reset
run staging away embed 60 >/dev/null || fail "embed failed"
for s in $on_net; do
  [ "$(calls "^network disconnect push-ai_embed-shared id-$s\$")" = 1 ] || fail "embed: $s not taken off"
  [ "$(calls "^network connect --alias $s push-ai_embed-shared id-$s\$")" = 1 ] || fail "embed: $s not connected again"
done
[ "$(calls '(^| )(embed|id-embed)$')" = 0 ] && [ "$(calls '^(pause|unpause) ')" = 0 ] || fail "embed: touched the embed server"
[ "$(calls '-p push-ai-staging ')" = 3 ] && [ "$(calls '-p push-ai ')" = 0 ] || fail "embed: wrong project"
nothing_left embed

# Production and anything outside the list: refused, and docker is not called at all.
refused() {
  reset
  ! run "$@" >/dev/null 2>&1 || fail "accepted: $*"
  [ ! -s "$FAKE/calls" ] || fail "called docker for: $*"
}
for part in redis push-bot push-agent dispatcher ingest-worker front embed sms-api; do refused away "$part" 15; done
for part in staging-redis push-ai-redis-1 sms-api notify-worker 'redis;id' '../redis' 'Redis' '*' ''; do refused staging away "$part" 15; done
for seconds in 4 0 61 600 015 1e1 -5 '15s' '15;id' ''; do refused staging away redis "$seconds"; done
refused staging away redis
refused staging away redis 15 extra
refused staging staging away redis 15
for line in "away redis 15" "staging away redis 15 ; docker ps" "staging  away  redis  99"; do
  reset
  ! SSH_ORIGINAL_COMMAND="$line" run >/dev/null 2>&1 || fail "accepted over ssh: $line"
  [ ! -s "$FAKE/calls" ] || fail "called docker for: $line"
done

# A signal in the middle of the wait brings the part back at once. Job control keeps INT trappable.
set -m
for sig in TERM HUP INT; do
  for part in redis embed; do
    reset
    FAKE_SLEEP=30 bash "$work/push-deploy" staging away "$part" 60 >"$work/out" 2>&1 &
    pid=$!
    for _ in $(seq 1 100); do
      [ "$(calls '^(pause|network disconnect) ')" -ge 1 ] && break
      /bin/sleep 0.1
    done
    /bin/sleep 0.3
    started=$SECONDS
    kill "-$sig" "$pid"
    ! wait "$pid" || fail "$part ended with 0 after $sig"
    [ $((SECONDS - started)) -lt 10 ] || fail "$part waited out its sleep after $sig"
    grep -q "$part back at" "$work/out" || fail "$part not reported back after $sig: $(cat "$work/out")"
    nothing_left "$part after $sig"
  done
done
set +m

# The ssh connection goes after the first line: the part was taken away and still comes back.
for part in redis embed; do
  reset
  { FAKE_SLEEP=1 run staging away "$part" 5 2>&1 || true; } | head -1 >/dev/null
  [ "$(calls '^(pause|network disconnect) ')" -ge 1 ] || fail "$part: the closed pipe stopped it before anything happened"
  nothing_left "$part with a closed pipe"
done

# A step in the middle fails: the second of three disconnects.
reset
! FAIL_ON="disconnect push-ai_embed-shared id-staging-push-agent" run staging away embed 5 >/dev/null 2>&1 || fail "a failed step ended with 0"
nothing_left "failed disconnect"
# It does not come back: an error, and more than one try.
for part in redis embed; do
  reset
  block=unpause
  [ "$part" = redis ] || block="network connect"
  out="$(FAIL_ON="$block" run staging away "$part" 5 2>&1)" && fail "$part stayed away without an error"
  grep -q "$part is NOT back" <<<"$out" || fail "$part: no NOT back line: $out"
  [ "$(calls "^$block ")" -ge 3 ] || fail "$part: gave up after one try"
done
# No container: nothing is paused.
reset
! FAIL_ON=" ps -q " run staging away redis 5 >/dev/null 2>&1 || fail "ran without a container"
[ "$(calls '^(pause|unpause|network) ')" = 0 ] || fail "touched something without a container"

# A second call waits for the lock: the two never overlap.
reset
FAKE_SLEEP=2 bash "$work/push-deploy" staging away redis 5 >/dev/null 2>&1 &
first=$!
for _ in $(seq 1 100); do
  [ "$(calls '^pause ')" -ge 1 ] && break
  /bin/sleep 0.1
done
run staging away front 5 >/dev/null || fail "the second call failed"
wait "$first" || fail "the first call failed"
order="$(grep -E '^(pause|unpause) ' "$FAKE/calls" | tr '\n' ',')"
[ "$order" = "pause id-staging-redis,unpause id-staging-redis,pause id-staging-front,unpause id-staging-front," ] || fail "overlap: $order"

echo "push-deploy away checks passed"
