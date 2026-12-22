#!/usr/bin/env bash
# HZ-1125: proves the tenant firewall (tenant-firewall.nft) on this box. Run as
# root; install-tenant-host.sh runs it last:
#
#   sudo bash infra/host/verify-tenant-firewall.sh                 probe now
#   sudo bash infra/host/verify-tenant-firewall.sh --reload-proof  delete the
#        table, restart horizon-tenant-firewall.service, then probe
#
# Every probe only opens and closes a TCP connection (bash's /dev/tcp, or a
# python socket for the high-port one). No byte is ever written to a box
# port: nothing here sends a request to a ledger or any other service.
#
# As the tenant run user, these must be refused: each of $BOX_PORTS on
# 127.0.0.1, ::1, the private IP and the public IP, and 169.254.169.254:80.
# A refused port is also tried as the farm user, and the line says whether
# the farm user reaches it (the refusal is the firewall's) or nothing
# listens there. As the run user these must work: 127.0.0.1:4101 (farmd's
# tenant listener), a connect to $HTTPS_HOST:443 and a server of its own on a
# free port of 32768 or above. As the farm user, 3001 and 8082 must connect.
# Prints one ok/FAIL line per probe; exits 1 on any FAIL, naming it.
#
# Env: HORIZON_PROBE_USER   the tenant run user to probe as (default hz-p5)
#      HORIZON_FARM_USER    the farm user (default ubuntu)
#      HORIZON_PRIVATE_IP   the box's private IPv4 (default: the source
#                           address of its default route)
#      HORIZON_PUBLIC_HOST  a name that resolves to the box's public IP
#                           (default shoreward.ai)
#      HORIZON_PUBLIC_IP    the public IP itself, skipping that lookup
#      HORIZON_HTTPS_HOST   the public HTTPS host to connect to (default
#                           github.com)
set -uo pipefail

PROBE_USER="${HORIZON_PROBE_USER:-hz-p5}"
FARM_USER="${HORIZON_FARM_USER:-ubuntu}"
HTTPS_HOST="${HORIZON_HTTPS_HOST:-github.com}"
TENANT_PORT=4101
BOX_PORTS="8082 8092 8083 8080 8085 3001 4100 5432"
FARM_MUST_REACH="3001 8082"
TABLE="inet horizon_tenants"
UNIT=horizon-tenant-firewall.service

failed=()
ok() { echo "ok - $1"; }
bad() { echo "FAIL - $1"; failed+=("$1"); }
die() {
  echo "verify-tenant-firewall: ERROR $1" >&2
  exit 1
}

# connect_as USER HOST PORT: open and close one TCP connection, nothing sent.
connect_as() {
  sudo -n -u "$1" -- timeout 5 bash -c 'exec 3<>"/dev/tcp/$0/$1"' "$2" "$3" >/dev/null 2>&1
}

# own_server_as USER: a listener on a free port (the kernel's ephemeral range,
# 32768 and above) and one connect to it, both as USER.
own_server_as() {
  sudo -n -u "$1" -- timeout 10 python3 -c '
import socket
s = socket.socket()
s.bind(("127.0.0.1", 0))
s.listen(1)
port = s.getsockname()[1]
assert port >= 32768, port
socket.create_connection(("127.0.0.1", port), timeout=5).close()
' >/dev/null 2>&1
}

# refused HOST PORT: the run user's connect must fail.
refused() {
  local where="$1:$2" note
  if connect_as "$FARM_USER" "$1" "$2"; then note="the farm user reaches it"; else note="nothing listens there"; fi
  if connect_as "$PROBE_USER" "$1" "$2"; then
    bad "$PROBE_USER reached $where ($note)"
  else
    ok "$PROBE_USER refused on $where ($note)"
  fi
}

reload=0
case "${1:-}" in
  "") ;;
  --reload-proof) reload=1 ;;
  *) die "usage: verify-tenant-firewall.sh [--reload-proof]" ;;
esac

[ "$(id -u)" = 0 ] || die "must run as root"
getent passwd "$PROBE_USER" >/dev/null || die "no user $PROBE_USER to probe as (set HORIZON_PROBE_USER)"
[ "$(id -gn "$PROBE_USER")" = hz-tenants ] || die "$PROBE_USER's primary group is not hz-tenants"

if [ "$reload" = 1 ]; then
  nft delete table $TABLE || die "could not delete the $TABLE table"
  if nft list table $TABLE >/dev/null 2>&1; then die "the $TABLE table is still there after delete"; fi
  systemctl restart "$UNIT" || die "systemctl restart $UNIT failed"
  ok "deleted the $TABLE table and restarted $UNIT"
fi
nft list table $TABLE >/dev/null 2>&1 || die "the $TABLE table is not loaded"
ok "the $TABLE table is loaded"

private_ip="${HORIZON_PRIVATE_IP:-$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p')}"
public_ip="${HORIZON_PUBLIC_IP:-$(getent ahostsv4 "${HORIZON_PUBLIC_HOST:-shoreward.ai}" 2>/dev/null | awk 'NR == 1 { print $1 }')}"
hosts="127.0.0.1 ::1"
if [ -n "$private_ip" ]; then hosts="$hosts $private_ip"; else bad "could not find the box's private IP"; fi
if [ -n "$public_ip" ]; then hosts="$hosts $public_ip"; else bad "could not find the box's public IP"; fi

for host in $hosts; do
  for port in $BOX_PORTS; do
    refused "$host" "$port"
  done
done
refused 169.254.169.254 80

if connect_as "$PROBE_USER" 127.0.0.1 "$TENANT_PORT"; then
  ok "$PROBE_USER reached farmd's tenant listener on 127.0.0.1:$TENANT_PORT"
else
  bad "$PROBE_USER could not reach 127.0.0.1:$TENANT_PORT (is farmd up with tenantListener: true?)"
fi
if connect_as "$PROBE_USER" "$HTTPS_HOST" 443; then
  ok "$PROBE_USER reached $HTTPS_HOST:443"
else
  bad "$PROBE_USER could not reach $HTTPS_HOST:443"
fi
if own_server_as "$PROBE_USER"; then
  ok "$PROBE_USER reached its own server on a port of 32768 or above"
else
  bad "$PROBE_USER could not reach its own server on a high port"
fi
for port in $FARM_MUST_REACH; do
  if connect_as "$FARM_USER" 127.0.0.1 "$port"; then
    ok "$FARM_USER reached 127.0.0.1:$port"
  else
    bad "$FARM_USER could not reach 127.0.0.1:$port"
  fi
done

if [ "${#failed[@]}" -gt 0 ]; then
  echo "verify-tenant-firewall: ${#failed[@]} probe(s) failed:" >&2
  printf '  - %s\n' "${failed[@]}" >&2
  exit 1
fi
echo "verify-tenant-firewall: ok"
