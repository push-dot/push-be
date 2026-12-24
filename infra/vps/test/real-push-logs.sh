#!/usr/bin/env bash
# install-push-logs.sh and bin/push-logs on a real Ubuntu 24.04 with sshd, journald and Docker (the CI
# runner). It makes an account and changes sshd, so it refuses to run outside CI.
#
#   sudo CI=true test/real-push-logs.sh
set -euo pipefail
cd "$(dirname "$0")/.."
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
[ "${CI:-}" = true ] || { echo "CI only: this changes sshd" >&2; exit 1; }
fail() { echo "real-push-logs: $*" >&2; exit 1; }

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
# The server's own lines (harden.sh), and a file that sorts after ours: a Match block of ours must not swallow it.
install -d /etc/ssh/authorized_keys /etc/ssh/sshd_config.d
useradd --create-home --shell /bin/bash deploy
usermod -p '*' deploy
printf 'AllowUsers deploy\nAuthorizedKeysFile /etc/ssh/authorized_keys/%%u\nPasswordAuthentication no\n' >/etc/ssh/sshd_config.d/00-push-hardening.conf
echo 'MaxAuthTries 2' >/etc/ssh/sshd_config.d/99-later.conf
[ -f /etc/ssh/ssh_host_ed25519_key ] || ssh-keygen -q -t ed25519 -N '' -f /etc/ssh/ssh_host_ed25519_key
for who in deploy reader; do ssh-keygen -q -t ed25519 -N '' -C "test-$who" -f "$tmp/$who"; done
cp "$tmp/deploy.pub" /etc/ssh/authorized_keys/deploy
systemctl restart ssh
go() { local who=$1; shift; ssh -i "$tmp/$who" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new \
  -o UserKnownHostsFile="$tmp/hosts" "$@"; }
read_logs() { go reader logreader@localhost "$@"; }
[ "$(go deploy deploy@localhost echo in)" = in ] || fail "deploy cannot log in before the install"

echo "== a session that is open during the install"
go deploy deploy@localhost 'sleep 25; echo still open' >"$tmp/open" &
open=$!
sleep 2

echo "== install, twice"
key="$(cat "$tmp/reader.pub")"
bash install-push-logs.sh --key "$key" | tee "$tmp/first"
bash install-push-logs.sh --key "$key" >"$tmp/second"
grep -qx 'ssh accounts now: deploy logreader ' "$tmp/first" || fail "the accounts are wrong"
grep -qx 'install-push-logs: done' "$tmp/second" || fail "the second run failed"
[ "$(sshd -T -C user=deploy,host=x,addr=127.0.0.1 | grep '^maxauthtries')" = 'maxauthtries 2' ] || fail "our Match block swallowed a later file"
if sshd -T -C user=deploy,host=x,addr=127.0.0.1 | grep -q '^forcecommand /usr'; then fail "deploy got the forced command"; fi

echo "== log lines of two containers"
private='010-1234-5678 900101-1234567 kim.test@example.com'
for name in push-ai-push-bot-1 push-ai-staging-staging-push-bot-1; do
  docker run --rm --log-driver journald --name "$name" busybox sh -c "
    echo '{\"event\":\"turn.done\",\"level\":\"info\",\"ms\":4321,\"model\":\"$private\",\"count\":1012345678,\"user_id\":\"$private\"}'
    echo 'asyncpg.exceptions.UniqueViolationError: Key (email)=($private) already exists.' >&2
    echo '$private'"
done
sleep 2

echo "== staging only"
read_logs read staging 600 0 test the reader >"$tmp/staging"
cat "$tmp/staging"
grep -q '"event": "turn.done".*"ms": 4321.*"hidden": \["count", "model"\]' "$tmp/staging" || fail "the event is missing"
grep -q '"error_type": "UniqueViolationError"' "$tmp/staging" || fail "the error type is missing"
grep -qx '{"shown": 2, "not_shown": {"push-bot": 1}, "journal_failed": false}' "$tmp/staging" || fail "the counts are wrong"
if grep -qE '1234|900101|kim\.test|example' "$tmp/staging"; then fail "a private value came out"; fi
if read_logs read production 600 0 test the reader >"$tmp/out" 2>&1; then fail "production is open"; fi
bash install-push-logs.sh --production on
read_logs read production 600 0 test the reader | grep -q '"ms": 4321' || fail "production stays closed"
bash install-push-logs.sh --production off

echo "== nothing else is possible"
for command in 'id' 'sh -c id' 'read staging 600 0 x; id' ''; do
  if read_logs "$command" </dev/null >"$tmp/out" 2>&1 && grep -q uid= "$tmp/out"; then fail "a shell ran: $command"; fi
done
if grep -q uid= "$tmp/out"; then fail "a shell ran"; fi
if echo x | go reader -s logreader@localhost sftp >"$tmp/out" 2>&1; then fail "sftp works"; fi
if timeout 5 ssh -i "$tmp/reader" -o IdentitiesOnly=yes -o BatchMode=yes -o UserKnownHostsFile="$tmp/hosts" -o ExitOnForwardFailure=yes \
  -W localhost:22 logreader@localhost </dev/null 2>/dev/null | grep -q SSH-; then fail "forwarding works"; fi
if go deploy logreader@localhost reads >"$tmp/out" 2>&1; then fail "another key works"; fi

echo "== the record"
read_logs reads >"$tmp/reads"
cat "$tmp/reads"
[ "$(grep -c '"why": "test the reader"' "$tmp/reads")" = 2 ] || fail "a read is not on record"
if runuser -u logreader -- sh -c ': >/var/log/push-log-reads.log' 2>/dev/null; then fail "the reader can empty the record"; fi
if runuser -u logreader -- rm -f /var/log/push-log-reads.log 2>/dev/null; then fail "the reader can delete the record"; fi
if id -nG logreader | grep -qw docker; then fail "the reader has docker rights"; fi
chattr -a /var/log/push-log-reads.log
sed -i '1i {"at": "2020-01-01T00:00:00Z", "read": "old"}' /var/log/push-log-reads.log
chattr +a /var/log/push-log-reads.log
before="$(($(wc -l </var/log/push-log-reads.log) - 1))"
sh /etc/cron.monthly/push-log-reads
if grep -q 2020-01-01 /var/log/push-log-reads.log; then fail "an old record stays"; fi
[ "$(wc -l </var/log/push-log-reads.log)" = "$before" ] || fail "the clean-up lost a record"
lsattr /var/log/push-log-reads.log | cut -d' ' -f1 | grep -q a || fail "the record can be changed after the clean-up"
read_logs reads >/dev/null || fail "the record cannot be read after the clean-up"

echo "== bad settings are taken back"
echo 'NotASetting yes' >/etc/ssh/sshd_config.d/98-broken.conf
if bash install-push-logs.sh --key "$key" >"$tmp/out" 2>&1; then fail "a broken sshd config was accepted"; fi
grep -q 'nothing was changed' "$tmp/out" || fail "no word about the broken settings"
rm /etc/ssh/sshd_config.d/98-broken.conf
# An sshd that accepts what is there and refuses what the script writes.
mkdir "$tmp/bin"
cat >"$tmp/bin/sshd" <<EOF
#!/bin/sh
if [ "\$1" = -t ] && [ -e "$tmp/asked" ]; then exit 1; fi
[ "\$1" != -t ] || touch "$tmp/asked"
exec $(command -v sshd) "\$@"
EOF
chmod 0755 "$tmp/bin/sshd"
before="$(cat /etc/ssh/sshd_config.d/01-push-logreader.conf)"
if PATH="$tmp/bin:$PATH" bash install-push-logs.sh --key "$key" >"$tmp/out" 2>&1; then fail "refused settings were accepted"; fi
grep -q 'nothing was reloaded' "$tmp/out" || fail "no word about the refused settings"
[ "$(cat /etc/ssh/sshd_config.d/01-push-logreader.conf)" = "$before" ] || fail "the refused settings stay"
read_logs reads >/dev/null || fail "the reader is gone after a refused install"

wait "$open"
grep -qx 'still open' "$tmp/open" || fail "an open session was cut"

echo "== undo, twice"
# A process of the reader that ignores TERM: the undo has to wait for it and then kill it.
runuser -u logreader -- sh -c 'trap "" TERM; exec sleep 60' >/dev/null 2>&1 &
sleep 1
pgrep -u logreader >/dev/null || fail "no process of the reader is running"
bash install-push-logs.sh --undo
bash install-push-logs.sh --undo | grep -qx 'ssh accounts now: deploy ' || fail "the reader is still allowed"
if read_logs reads >"$tmp/out" 2>&1; then fail "the reader still gets in"; fi
if id logreader >/dev/null 2>&1; then fail "the account stays"; fi
[ -s /var/log/push-log-reads.log ] || fail "the record is gone"
[ "$(go deploy deploy@localhost echo in)" = in ] || fail "deploy cannot log in after the undo"
echo "real-push-logs: ok"
