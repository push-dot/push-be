#!/usr/bin/env bash
# Sourced by the workflows that run push-deploy on the VPS. Needs VPS_HOST, VPS_SSH_KEY,
# VPS_SSH_HOST_KEY and STAGE, and `set -euo pipefail` in the caller.
install -m 700 -d ~/.ssh
umask 077
printf '%b\n' "$VPS_SSH_KEY" > ~/.ssh/id_vps
printf '%s %s\n' "$VPS_HOST" "$VPS_SSH_HOST_KEY" > ~/.ssh/known_hosts
# The deploy key is pinned to push-deploy on the VPS; each call is one verb.
# The arguments are the verb for push-deploy and are meant to expand here.
# shellcheck disable=SC2029
ssh_vps() {
  local stdin_file=
  if [ "${1:-}" = "--stdin" ]; then
    stdin_file=$2
    shift 2
  fi
  local -a opts=(
    -i ~/.ssh/id_vps
    -o IdentitiesOnly=yes
    -o BatchMode=yes
    -o StrictHostKeyChecking=yes
    -o ControlMaster=auto
    -o ControlPath="$HOME/.ssh/cm-%C"
    -o ControlPersist=300
  )
  if [ "$STAGE" = staging ]; then
    # A GitHub-hosted runner's first SYN to the VPS is occasionally
    # dropped on the network path (#580); the VPS logs no connection
    # attempt. Fail fast and retry connection failures (ssh exit 255)
    # only: 6 attempts with 15/30/45/60/90s backoff, so a lost SYN
    # does not fail the deploy.
    opts+=(-o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=3)
  fi
  local attempt rc runner_ip
  local -a backoff=(15 30 45 60 90)
  # SSH_VPS_ATTEMPTS=1 for a call that must not run twice.
  for ((attempt = 1; attempt <= ${SSH_VPS_ATTEMPTS:-6}; attempt++)); do
    rc=0
    if [ -n "$stdin_file" ]; then
      ssh "${opts[@]}" "deploy@${VPS_HOST}" "$@" <"$stdin_file" || rc=$?
    else
      ssh "${opts[@]}" "deploy@${VPS_HOST}" "$@" || rc=$?
    fi
    [ "$rc" -eq 0 ] && return 0
    if [ "$STAGE" != staging ] || [ "$rc" -ne 255 ]; then
      return "$rc"
    fi
    if [ "$attempt" -eq "${SSH_VPS_ATTEMPTS:-6}" ]; then
      runner_ip=$(curl -s --max-time 5 https://api.ipify.org || echo unknown)
      echo "::warning::ssh_vps: giving up; runner IP $runner_ip (#580)" >&2
      return "$rc"
    fi
    echo "::warning::ssh_vps: attempt $attempt of ${SSH_VPS_ATTEMPTS:-6} failed with exit 255; retrying in ${backoff[attempt-1]}s (#580)" >&2
    sleep "${backoff[attempt-1]}"
  done
}
