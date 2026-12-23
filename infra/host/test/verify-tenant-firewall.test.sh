#!/usr/bin/env bash
# HZ-1125: verify-tenant-firewall.sh passes only when the box answers as the
# tenant firewall says it should, names every probe that does not, and only
# ever opens and closes TCP connections.
#
# sudo, nft, systemctl, id and getent are PATH stubs that log their argv to
# $LOG. sudo decides each connect from $OPEN, one `user host port` line per
# connection that succeeds; everything else is refused. The high-port server
# probe (python3) succeeds unless STUB_HIGH_FAIL=1. nft keeps the table's
# presence in $WORK/table; systemctl restart puts it back unless
# STUB_UNIT_BROKEN=1.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOST_DIR="$(cd "$HERE/.." && pwd)"
SCRIPT="$HOST_DIR/verify-tenant-firewall.sh"

WORK="$(mktemp -d)"
LISTENER_PID=""
trap '[ -z "$LISTENER_PID" ] || kill "$LISTENER_PID" 2>/dev/null; rm -rf "$WORK"' EXIT
STUBS="$WORK/stubs"
LOG="$WORK/log"
OPEN="$WORK/open"
mkdir -p "$STUBS"

pass=0
fail=0
ok() { pass=$((pass + 1)); echo "ok - $1"; }
not_ok() { fail=$((fail + 1)); echo "not ok - $1"; }
expect() { local name="$1"; shift; if "$@" >/dev/null 2>&1; then ok "$name"; else not_ok "$name"; fi; }
logged() { grep -qF -- "$1" "$LOG"; }
out_has() { grep -qF -- "$1" "$WORK/out"; }

cat >"$STUBS/sudo" <<'STUB'
#!/usr/bin/env bash
printf 'sudo %s\n' "$*" >>"${LOG:?}"
user="$3"
case " $* " in
  *" python3 "*) [ "${STUB_HIGH_FAIL:-0}" != 1 ]; exit ;;
esac
host="${@: -2:1}" port="${@: -1}"
grep -qxF "$user $host $port" "${OPEN:?}"
STUB
cat >"$STUBS/nft" <<'STUB'
#!/usr/bin/env bash
printf 'nft %s\n' "$*" >>"${LOG:?}"
case "$1" in
  delete) rm -f "${WORK:?}/table" ;;
  list) [ -e "${WORK:?}/table" ] ;;
  *) exit 1 ;;
esac
STUB
cat >"$STUBS/systemctl" <<'STUB'
#!/usr/bin/env bash
printf 'systemctl %s\n' "$*" >>"${LOG:?}"
[ "$1" = restart ] && [ "${STUB_UNIT_BROKEN:-0}" != 1 ] && touch "${WORK:?}/table"
exit 0
STUB
cat >"$STUBS/id" <<'STUB'
#!/usr/bin/env bash
case "$1" in
  -u) echo 0 ;;
  -gn) echo "${STUB_GROUP:-hz-tenants}" ;;
  *) exit 1 ;;
esac
STUB
cat >"$STUBS/getent" <<'STUB'
#!/usr/bin/env bash
[ "$1 $2" = "passwd hz-p5" ] && { echo "hz-p5:x:993:1001::/var/lib/hz-p5:/usr/sbin/nologin"; exit 0; }
exit 2
STUB
chmod +x "$STUBS"/*

PRIVATE=172.31.9.9
PUBLIC=3.3.3.3
# A box behind a working firewall: the farm user reaches the services, the
# run user only its farmd listener and the internet.
good_box() {
  {
    for port in 8082 8092 8083 8080 8085 3001 4100 5432; do
      echo "ubuntu 127.0.0.1 $port"
      echo "ubuntu $PRIVATE $port"
    done
    echo "ubuntu 169.254.169.254 80"
    echo "hz-p5 127.0.0.1 4101"
    echo "hz-p5 github.com 443"
  } >"$OPEN"
}

run() {
  : >"$LOG"
  env PATH="$STUBS:$PATH" LOG="$LOG" OPEN="$OPEN" WORK="$WORK" HORIZON_PRIVATE_IP="$PRIVATE" HORIZON_PUBLIC_IP="$PUBLIC" \
    "$@" bash "$SCRIPT" ${ARGS:-} >"$WORK/out" 2>&1
  STATUS=$?
}

# ---- a working firewall ----
good_box
touch "$WORK/table"
run
expect "a working firewall: exit 0" test "$STATUS" -eq 0
for host in 127.0.0.1 ::1 $PRIVATE $PUBLIC; do
  for port in 8082 8092 8083 8080 8085 3001 4100 5432; do
    if ! logged "sudo -n -u hz-p5 -- timeout 5 bash -c exec 3<>\"/dev/tcp/\$0/\$1\" $host $port"; then
      not_ok "probes hz-p5 -> $host:$port"
      continue 2
    fi
  done
  ok "probes hz-p5 -> every box port on $host"
done
expect "probes hz-p5 -> 169.254.169.254:80" logged "-u hz-p5 -- timeout 5 bash -c exec 3<>\"/dev/tcp/\$0/\$1\" 169.254.169.254 80"
expect "says a refusal is the firewall's when the farm user gets in" out_has "ok - hz-p5 refused on 127.0.0.1:8082 (the farm user reaches it)"
expect "says when nothing listens there" out_has "ok - hz-p5 refused on ::1:8082 (nothing listens there)"
expect "checks the tenant listener" out_has "ok - hz-p5 reached farmd's tenant listener on 127.0.0.1:4101"
expect "checks HTTPS" out_has "ok - hz-p5 reached github.com:443"
expect "checks a server of its own on a high port" out_has "ok - hz-p5 reached its own server on a port of 32768 or above"
expect "checks the farm user reaches 3001" out_has "ok - ubuntu reached 127.0.0.1:3001"
expect "checks the farm user reaches 8082" out_has "ok - ubuntu reached 127.0.0.1:8082"
expect "without --reload-proof: no delete, no restart" bash -c '! grep -qE "^(nft delete|systemctl)" "$0"' "$LOG"

# ---- each mismatch exits 1 and names its probe ----
mismatch() {
  local name="$1" expect_line="$2"
  shift 2
  good_box
  touch "$WORK/table"
  "$@"
  run ${ENVS:-}
  expect "$name: exit 1" test "$STATUS" -eq 1
  expect "$name: names the probe" out_has "$expect_line"
}
mismatch "a tenant reaches the ledger" "FAIL - hz-p5 reached 127.0.0.1:8082" bash -c "echo 'hz-p5 127.0.0.1 8082' >>'$OPEN'"
mismatch "a tenant reaches farmd's own port on the private IP" "FAIL - hz-p5 reached $PRIVATE:4100" bash -c "echo 'hz-p5 $PRIVATE 4100' >>'$OPEN'"
mismatch "a tenant reaches the metadata endpoint" "FAIL - hz-p5 reached 169.254.169.254:80" bash -c "echo 'hz-p5 169.254.169.254 80' >>'$OPEN'"
mismatch "the tenant listener is refused" "FAIL - hz-p5 could not reach 127.0.0.1:4101" sed -i '/^hz-p5 127.0.0.1 4101$/d' "$OPEN"
mismatch "HTTPS is refused" "FAIL - hz-p5 could not reach github.com:443" sed -i '/^hz-p5 github.com 443$/d' "$OPEN"
mismatch "the farm user loses 3001" "FAIL - ubuntu could not reach 127.0.0.1:3001" sed -i '/^ubuntu 127.0.0.1 3001$/d' "$OPEN"
ENVS="STUB_HIGH_FAIL=1" mismatch "a high-port server is refused" "FAIL - hz-p5 could not reach its own server on a high port" true
good_box
rm -f "$WORK/table"
run
expect "no table loaded: exit 1" test "$STATUS" -eq 1
expect "no table loaded: says so" out_has "the inet horizon_tenants table is not loaded"
touch "$WORK/table"
run STUB_GROUP=ubuntu
expect "a probe user outside hz-tenants: exit 1" test "$STATUS" -eq 1

# ---- --reload-proof ----
good_box
touch "$WORK/table"
ARGS=--reload-proof run
expect "--reload-proof: exit 0" test "$STATUS" -eq 0
expect "--reload-proof: deletes the table, then restarts the unit" test "$(grep -E '^(nft delete|systemctl)' "$LOG" | tr '\n' '|')" = "nft delete table inet horizon_tenants|systemctl restart horizon-tenant-firewall.service|"
expect "--reload-proof: probes after the restart" test "$(grep -n '^systemctl restart' "$LOG" | cut -d: -f1)" -lt "$(grep -n '^sudo ' "$LOG" | head -1 | cut -d: -f1)"
touch "$WORK/table"
ARGS=--reload-proof run STUB_UNIT_BROKEN=1
expect "--reload-proof with a unit that does not restore it: exit 1" test "$STATUS" -eq 1
expect "--reload-proof with a unit that does not restore it: says so" out_has "the inet horizon_tenants table is not loaded"

# ---- probes only open and close connections ----
body="$(sed -e 's/#.*//' "$SCRIPT")"
expect "no curl, wget or nc" bash -c '! grep -qE "(^|[^a-z])(curl|wget|nc|ncat|socat|telnet)([^a-z]|$)" <<<"$0"' "$body"
expect "/dev/tcp is opened in one place only" test "$(grep -c '/dev/tcp' <<<"$body")" -eq 1
expect "nothing is written to an opened fd" bash -c '! grep -qE ">&[3-9]|\.send|\.sendall|\.write" <<<"$0"' "$body"
# The real connect_as against a listener that counts the bytes it gets.
python3 - "$WORK/port" "$WORK/bytes" <<'PY' &
import socket, sys
s = socket.socket()
s.bind(("127.0.0.1", 0))
s.listen(1)
open(sys.argv[1], "w").write(str(s.getsockname()[1]))
conn, _ = s.accept()
conn.settimeout(3)
got = b""
try:
    while True:
        chunk = conn.recv(1024)
        if not chunk:
            break
        got += chunk
except OSError:
    pass
open(sys.argv[2], "w").write(str(len(got)))
PY
LISTENER_PID=$!
for _ in $(seq 50); do [ -s "$WORK/port" ] && break; sleep 0.1; done
eval "$(sed -n '/^connect_as() {/,/^}/p' "$SCRIPT")"
sudo() { shift 4; "$@"; }
expect "the real probe connects" connect_as nobody 127.0.0.1 "$(cat "$WORK/port")"
wait "$LISTENER_PID"
LISTENER_PID=""
expect "and sends the service zero bytes" test "$(cat "$WORK/bytes")" = 0

echo "# $pass passed, $fail failed"
[ "$fail" -eq 0 ]
