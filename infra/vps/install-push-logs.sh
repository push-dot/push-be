#!/usr/bin/env bash
# Lets one SSH key read the container logs through bin/push-logs, and nothing else. Run as root on the VPS:
#
#   bash install-push-logs.sh --key 'ssh-ed25519 AAAA...'   staging logs only
#   bash install-push-logs.sh --production on|off           production logs too, or not
#   bash install-push-logs.sh --undo                        everything back, only the record of reads stays
#
# Safe to run again. It holds no secret: the key is a public one. No service restarts and open SSH
# sessions stay: sshd checks the new settings first (sshd -t) and then only reloads them.
# harden.sh does not touch any of these files.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
READER=logreader
KEYS=/etc/ssh/authorized_keys/$READER
CONF=/etc/ssh/sshd_config.d/01-push-logreader.conf
READS=/var/log/push-log-reads.log
PRODUCTION_ON=/etc/push-logs-production
CRON=/etc/cron.monthly/push-log-reads

die() {
  echo "install-push-logs: $*" >&2
  exit 1
}
[ "$(id -u)" = 0 ] || die "run as root"

# Puts back what $CONF was when sshd refuses the new settings.
reload_ssh() {
  if ! sshd -t; then
    if [ -n "$1" ]; then printf '%s\n' "$1" >"$CONF"; else rm -f "$CONF"; fi
    die "sshd refused the settings; they are back as they were and nothing was reloaded"
  fi
  systemctl reload ssh
}
allowed() { sshd -T -C "user=$1,host=localhost,addr=127.0.0.1" | sed -n 's/^allowusers //p' | sort | tr '\n' ' '; }

case "${1:-}" in
  --key)
    key="${2:-}"
    [[ "$key" =~ ^ssh-ed25519\ [A-Za-z0-9+/=]+(\ [A-Za-z0-9._@-]+)?$ ]] || die "not an ed25519 public key"
    ssh-keygen -l -f /dev/stdin <<<"$key" >/dev/null || die "not an ed25519 public key"
    sshd -t || die "sshd refuses the settings that are there now; nothing was changed"
    before="$(allowed root)"
    [ -n "$before" ] || die "sshd has no AllowUsers line; run harden.sh first"
    install -m 0755 -o root -g root "$HERE/bin/push-logs" /usr/local/bin/push-logs
    # A forced command runs through the login shell, so the account has one; the key and sshd both pin the command.
    id "$READER" >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /nonexistent --shell /bin/sh --user-group "$READER"
    usermod -p '*' -G systemd-journal "$READER"
    [ -e "$READS" ] || install -m 0640 -o root -g "$READER" /dev/null "$READS"
    chattr -a "$READS"
    chown "root:$READER" "$READS"
    chmod 0660 "$READS"
    chattr +a "$READS"
    cat >"$CRON" <<EOF
#!/bin/sh
# The record of reads is kept for 2 years.
set -e
old="\$(date -u -d '2 years ago' +%Y-%m-%d)"
chattr -a $READS
trap 'chattr +a $READS' EXIT
kept="\$(awk -v old="\$old" 'substr(\$0, 9, 10) >= old' $READS)"
if [ -n "\$kept" ]; then printf '%s\n' "\$kept" >$READS; else : >$READS; fi
EOF
    chmod 0755 "$CRON"
    install -d -m 0755 /etc/ssh/authorized_keys
    echo "restrict,command=\"/usr/local/bin/push-logs\" $key" >"$KEYS"
    chmod 0644 "$KEYS"
    old="$(cat "$CONF" 2>/dev/null || true)"
    cat >"$CONF" <<EOF
# Managed by infra/vps/install-push-logs.sh
AllowUsers $READER
Match User $READER
    ForceCommand /usr/local/bin/push-logs
    PermitTTY no
    DisableForwarding yes
EOF
    chmod 0644 "$CONF"
    reload_ssh "$old"
    echo "ssh accounts before: $before"
    echo "ssh accounts now: $(allowed root)"
    echo "key: $(ssh-keygen -l -f /dev/stdin <<<"$key" | cut -d' ' -f2)"
    echo "production: $([ -e "$PRODUCTION_ON" ] && echo on || echo off)"
    echo "install-push-logs: done"
    ;;
  --production)
    case "${2:-}" in
      on) [ -x /usr/local/bin/push-logs ] || die "install it with --key first"; install -m 0644 /dev/null "$PRODUCTION_ON" ;;
      off) rm -f "$PRODUCTION_ON" ;;
      *) die "--production on or off" ;;
    esac
    echo "install-push-logs: production $2"
    ;;
  --undo)
    old="$(cat "$CONF" 2>/dev/null || true)"
    rm -f "$CONF"
    reload_ssh "$old"
    rm -f "$KEYS" "$CRON" "$PRODUCTION_ON" /usr/local/bin/push-logs
    if id "$READER" >/dev/null 2>&1; then
      pkill -u "$READER" || true
      # userdel refuses while a process of the account is left, and a closing login takes a moment.
      for _ in {1..20}; do pgrep -u "$READER" >/dev/null || break; sleep 0.5; done
      if pkill -KILL -u "$READER"; then sleep 1; fi
      userdel "$READER"
    fi
    if [ -e "$READS" ]; then
      chattr -a "$READS"
      chown root:root "$READS"
      chmod 0600 "$READS"
    fi
    echo "ssh accounts now: $(allowed root)"
    echo "install-push-logs: undone; the record of reads is still in $READS"
    ;;
  *)
    sed -n '2,11p' "$0"
    exit 1
    ;;
esac
