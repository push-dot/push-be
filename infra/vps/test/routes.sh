#!/usr/bin/env bash
# Runs the real Traefik image from traefik/Dockerfile with traefik/dynamic.yml (the production proxy) and
# traefik/staging-front*.yml (the test server's front) in front of stub backends, then checks which
# backend answers each host and path. The stubs are busybox httpd and answer with their own name.
# Only TLS differs from production: the copy of dynamic.yml serves Traefik's default certificate
# instead of Let's Encrypt, so it also turns sniStrict off. Needs a running Docker daemon.
set -euo pipefail
cd "$(dirname "$0")/.."

# Callers share addresses, so the one limit has to hold for everybody together.
average="$(awk '/^    rate-limit:$/,/^[^ ]/ { if ($1 == "average:") print $2 }' traefik/dynamic.yml)"
burst="$(awk '/^    rate-limit:$/,/^[^ ]/ { if ($1 == "burst:") print $2 }' traefik/dynamic.yml)"
[ "$average" = 200 ] && [ "$burst" = 400 ] || {
  echo "routes: rate-limit wants average 200 and burst 400, got ${average:-none} ${burst:-none}" >&2
  exit 1
}
routers="$(awk '/^  routers:$/,/^  services:/ { if ($0 ~ /^    [A-Za-z0-9-]+:$/) n++ } END { print n + 0 }' traefik/dynamic.yml)"
named="$(awk '/^  routers:$/,/^  services:/ { if ($0 ~ /rate-limit|entrance-(guest-)?total/) n++ } END { print n + 0 }' traefik/dynamic.yml)"
[ "$routers" -gt 0 ] && [ "$routers" = "$named" ] || {
  echo "routes: $named of $routers routers name rate-limit or an entrance total" >&2
  exit 1
}

traefik_image="$(grep -oE 'traefik:v[^[:space:]]+@sha256:[0-9a-f]{64}' traefik/Dockerfile | head -1)"
busybox_image="$(grep -oE 'busybox:[^[:space:]]+@sha256:[0-9a-f]{64}' compose.yaml | head -1)"
[ -n "$traefik_image" ] && [ -n "$busybox_image" ] || { echo "routes.sh: images not found in compose.yaml or traefik/Dockerfile" >&2; exit 1; }

run_id="push-routes-$$"
work="$(mktemp -d)"
cleanup() {
  docker ps -aq --filter "label=$run_id" | xargs -r docker rm -f >/dev/null 2>&1 || true
  docker network rm "$run_id" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
docker network create "$run_id" >/dev/null

backend() { # <dns name> <port>
  local dir
  for dir in "" /sms-api /sms-apix; do
    mkdir -p "$work/$1$dir"
    echo "$1" >"$work/$1$dir/healthz"
  done
  docker run -d --label "$run_id" --network "$run_id" --network-alias "$1" \
    -v "$work/$1:/www:ro" "$busybox_image" httpd -f -p "$2" -h /www >/dev/null
}
backend sms-api 8092
backend dispatcher 8091
backend staging-sms-api 8092
backend staging-dispatcher-app 8091
backend staging-gateway 8090
mkdir -p "$work/staging-gateway/api/v1"
echo staging-gateway >"$work/staging-gateway/api/v1/healthz"

front="$(docker run -d --label "$run_id" --network "$run_id" --network-alias staging-dispatcher -p 127.0.0.1::8091 \
  -e ENTRANCE_KEY=k -e ENTRANCE_ORIGIN=http://staging-gateway:8090 \
  -v "$PWD/traefik/staging-front.yml:/etc/traefik/staging-front.yml:ro" \
  -v "$PWD/traefik/staging-front-routes.yml:/etc/traefik/staging-front-routes.yml:ro" \
  "$traefik_image" --configFile=/etc/traefik/staging-front.yml)"
front_port="$(docker port "$front" 8091/tcp | head -1 | sed 's/.*://')"

sed -e 's/certResolver: le/options: default/' -e 's/sniStrict: true/sniStrict: false/' traefik/dynamic.yml >"$work/dynamic.yml"
cat >"$work/traefik.yml" <<'EOF'
entryPoints:
  websecure:
    address: ":8443"
    http:
      tls: {}
providers:
  file:
    filename: /etc/traefik/dynamic.yml
    watch: false
EOF
start_proxy() { # <extra docker args...>; sets proxy and port
  proxy="$(docker run -d --label "$run_id" --network "$run_id" -p 127.0.0.1::8443 \
    -e AI_HOST=ai.example -e DISPATCH_HOST=dispatch.example \
    -e STAGING_AI_HOST=ai-staging.example -e STAGING_DISPATCH_HOST=dispatch-staging.example \
    -v "$work/traefik.yml:/etc/traefik/traefik.yml:ro" -v "$work/dynamic.yml:/etc/traefik/dynamic.yml:ro" \
    "$@" "$traefik_image" --configFile=/etc/traefik/traefik.yml)"
  port="$(docker port "$proxy" 8443/tcp | head -1 | sed 's/.*://')"
}
start_proxy

get() { # <host> <path> [curl args...]
  local host="$1" path="$2"
  shift 2
  curl -sk --max-time 5 --resolve "$host:$port:127.0.0.1" "$@" "https://$host:$port$path" || true
}
for _ in $(seq 1 40); do
  [ "$(get dispatch-staging.example /healthz)" = staging-dispatcher-app ] && break
  sleep 0.5
done

fail=0
expect() { # <host> <path> <backend> [curl args...]
  local got
  got="$(get "$1" "$2" "${@:4}")"
  if [ "$got" = "$3" ]; then
    echo "routes: $1$2 -> $got"
  else
    echo "routes: $1$2 went to '${got:-nothing}', want $3" >&2
    fail=1
  fi
}
expect dispatch.example /sms-api/healthz sms-api
expect dispatch.example /healthz dispatcher
expect dispatch.example /sms-apix/healthz dispatcher
expect dispatch-staging.example /sms-api/healthz staging-sms-api
expect dispatch-staging.example /healthz staging-dispatcher-app
expect dispatch-staging.example /sms-apix/healthz staging-dispatcher-app
expect dispatch-staging.example /api/v1/healthz staging-gateway
expect dispatch-staging.example /api/v1/healthz staging-gateway -H 'Authorization: Bearer one'
# One person may open the app several times.
codes="$(seq 200 | xargs -P 20 -I{} curl -sk --max-time 5 --resolve "dispatch-staging.example:$port:127.0.0.1" \
  -H 'Authorization: Bearer one' -o /dev/null -w '%{http_code}\n' "https://dispatch-staging.example:$port/api/v1/healthz" || true)"
[ "$(grep -c '^200$' <<<"$codes")" = 200 ] || { echo "routes: one person opening the app was refused: $(sort <<<"$codes" | uniq -c | tr '\n' ' ')" >&2; fail=1; }
# The limit is there. Straight to staging-front: through the proxy its own rate-limit would answer 429 too.
codes="$(seq 750 | xargs -P 50 -I{} curl -s --max-time 5 -H 'Authorization: Bearer two' \
  -o /dev/null -w '%{http_code}\n' "http://127.0.0.1:$front_port/api/v1/healthz" || true)"
other="$(curl -s --max-time 5 -H 'Authorization: Bearer three' -o /dev/null -w '%{http_code}' "http://127.0.0.1:$front_port/api/v1/healthz" || true)"
grep -q '^429$' <<<"$codes" || { echo "routes: 750 requests of one person had no 429" >&2; fail=1; }
[ "$other" = 200 ] || { echo "routes: another person got $other after one hit the limit" >&2; fail=1; }
# Production has no entrance: its dispatcher answers, with no such file.
[ "$(get dispatch.example /api/v1/healthz)" != staging-gateway ] || { echo "routes: production reached the test gateway" >&2; fail=1; }
# With a key, production has the way in too.
start_proxy -e ENTRANCE_KEY=k -e ENTRANCE_ORIGIN=http://staging-gateway:8090
for _ in $(seq 1 40); do
  [ "$(get dispatch.example /healthz)" = dispatcher ] && break
  sleep 0.5
done
expect dispatch.example /api/v1/healthz staging-gateway
expect dispatch.example /api/v1/healthz staging-gateway -H 'Authorization: Bearer one'
expect dispatch.example /healthz dispatcher
expect dispatch.example /sms-api/healthz sms-api
[ "$(get ai.example /api/v1/healthz)" != staging-gateway ] || { echo "routes: ai.example reached the gateway" >&2; fail=1; }
[ "$fail" = 0 ] || { docker logs "$proxy" 2>&1 | tail -20 >&2; exit 1; }
echo "infra/vps routes passed"
