#!/usr/bin/env bash
# Tells the operators that a daily check failed, by Discord and by mail (Resend). Used by the workflows
# provider-check.yml and staging-bot-smoke.yml. Their logs are public: no address and no answer is printed.
# Each channel is tried whatever the other does; fails only when none took it.
#   DISCORD_ALERT_WEBHOOK_URL   RESEND_API_KEY   ALERT_EMAIL_TO   ALERT_EMAIL_FROM
set -euo pipefail

check="${1:?usage: alert-operators.sh <which check>}"
text="$check failed: ${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}"
sent=0

post() { # <channel> <url> <curl args...>; the body comes on stdin
  local channel="$1" url="$2"
  if curl -fsS --max-time 20 -o /dev/null -H "Content-Type: application/json" "${@:3}" --data-binary @- "$url" 2>/dev/null; then
    echo "$channel: sent"
    sent=1
  else
    echo "$channel: not sent, the request failed"
  fi
}

if [ -n "${DISCORD_ALERT_WEBHOOK_URL:-}" ]; then
  body="$(jq -n --arg content "$text" '{content: $content}')"
  post discord "$DISCORD_ALERT_WEBHOOK_URL" <<<"$body"
else
  echo "discord: not sent, DISCORD_ALERT_WEBHOOK_URL is not set"
fi

if [ -n "${RESEND_API_KEY:-}" ] && [ -n "${ALERT_EMAIL_TO:-}" ]; then
  body="$(jq -n --arg from "${ALERT_EMAIL_FROM:-Push alerts <alerts@push.devcyjoon.tech>}" --arg to "$ALERT_EMAIL_TO" \
    --arg subject "$check failed" --arg text "$text" '{from: $from, to: [$to], subject: $subject, text: $text}')"
  post mail https://api.resend.com/emails -H "Authorization: Bearer $RESEND_API_KEY" <<<"$body"
else
  echo "mail: not sent, RESEND_API_KEY or ALERT_EMAIL_TO is not set"
fi

[ "$sent" = 1 ] || { echo "no channel took the alert" >&2; exit 1; }
