#!/usr/bin/env bash
# HZ-1125: tenant-firewall.nft restricts hz-tenants members only, and
# horizon-tenant-firewall.service loads it at every boot.
#
# Static checks on the text, no root: the base chain keeps policy accept and
# only jumps — on a positive `meta skgid "hz-tenants"` match — to tenant_out,
# where every accept and reject lives. So a packet with no full socket (a
# SYN-ACK, a time-wait ACK) never reaches a reject. In tenant_out the DNS,
# tenant-listener and high-port accepts come before the first reject, 4100 is
# in no accept, every reject names lo or a private, loopback or link-local
# range, and each range metric 1 names is rejected. The file replaces only its
# own table and never flushes the ruleset. With HZ_NFT_REAL=1 and root, the
# file is also parsed with `nft -c` (nothing is loaded).
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOST_DIR="$(cd "$HERE/.." && pwd)"
NFT="$HOST_DIR/tenant-firewall.nft"
UNIT="$HOST_DIR/horizon-tenant-firewall.service"

pass=0
fail=0
ok() { pass=$((pass + 1)); echo "ok - $1"; }
not_ok() { fail=$((fail + 1)); echo "not ok - $1"; }
expect() { local name="$1"; shift; if "$@" >/dev/null 2>&1; then ok "$name"; else not_ok "$name"; fi; }

# The rule lines (comments and blank lines dropped, whitespace trimmed).
rules() { sed -e 's/#.*//' -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' "$NFT" | grep -v '^$'; }
# chain_body NAME: the rule lines inside `chain NAME { ... }`.
chain_body() { rules | awk -v name="$1" '$0 == "chain " name " {" { on = 1; next } on && $0 == "}" { exit } on { print }'; }

BASE="$(chain_body output)"
TENANT="$(chain_body tenant_out)"

# ---- the file as a whole ----
expect "starts by creating, then deleting, its own table" test "$(rules | head -2 | tr '\n' '|')" = "table inet horizon_tenants {}|delete table inet horizon_tenants|"
expect "names no table but inet horizon_tenants" test -z "$(rules | grep -E '^(table|delete table|flush table|add table)' | grep -v 'inet horizon_tenants')"
expect "never flushes the ruleset" bash -c '! grep -qiE "flush[[:space:]]+ruleset" "$0"' "$NFT"
expect "has exactly two chains, output and tenant_out" test "$(rules | grep -E '^chain ' | tr '\n' '|')" = "chain output {|chain tenant_out {|"

# ---- the base chain: accept, and a positive group match only ----
expect "the base chain hooks output with policy accept" grep -qxF "type filter hook output priority filter; policy accept;" <<<"$BASE"
expect "the base chain jumps on a positive hz-tenants match" grep -qxF 'meta skgid "hz-tenants" jump tenant_out' <<<"$BASE"
expect "the base chain holds nothing else" test "$(wc -l <<<"$BASE")" -eq 2
expect "the base chain never rejects, drops or returns" bash -c '! grep -qE "reject|drop|return|!=" <<<"$0"' "$BASE"
expect "no rule matches skgid negatively" bash -c '! grep -qE "skgid[[:space:]]*!=" "$0"' "$NFT"
expect "tenant_out is reached only from the hz-tenants jump" test "$(rules | grep -c 'tenant_out')" -eq 2

# ---- tenant_out: order of accepts and rejects ----
first_reject="$(grep -nE 'reject|drop' <<<"$TENANT" | head -1 | cut -d: -f1)"
line_of() { grep -nxF -- "$1" <<<"$TENANT" | head -1 | cut -d: -f1; }
dns="$(line_of 'ip daddr 127.0.0.53 meta l4proto { tcp, udp } th dport 53 accept')"
tenant_port="$(line_of 'ip daddr 127.0.0.1 tcp dport 4101 accept')"
high="$(line_of 'oifname "lo" meta l4proto { tcp, udp } th dport 32768-65535 accept')"
expect "accepts DNS to the stub resolver" test -n "$dns"
expect "accepts farmd's tenant listener, 127.0.0.1:4101" test -n "$tenant_port"
expect "accepts loopback ports 32768 and above" test -n "$high"
expect "has a reject" test -n "$first_reject"
for name in dns tenant_port high; do
  expect "the $name accept comes before the first reject" test "${!name:-99}" -lt "${first_reject:-0}"
done
expect "every accept is one of those three" test "$(grep -c 'accept' <<<"$TENANT")" -eq 3
expect "4100 is in no accept" bash -c '! grep -E "accept" <<<"$0" | grep -qE "(^|[^0-9])4100([^0-9]|$)"' "$TENANT"
expect "nothing after the accepts is an accept" test -z "$(tail -n +"${first_reject:-1}" <<<"$TENANT" | grep accept)"

# ---- tenant_out: what is rejected ----
rejects="$(grep -E 'reject' <<<"$TENANT")"
expect "rejects tcp on lo with a reset (connect gets ECONNREFUSED)" grep -qxF 'oifname "lo" meta l4proto tcp reject with tcp reset' <<<"$rejects"
expect "rejects everything else on lo" grep -qxF 'oifname "lo" reject' <<<"$rejects"
for range in 127.0.0.0/8 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16; do
  expect "rejects ip $range (tcp reset and the rest)" test "$(grep -E '^ip daddr \{' <<<"$rejects" | grep -cF "$range")" -eq 2
done
for range in ::1 fc00::/7 fe80::/10; do
  expect "rejects ip6 $range (tcp reset and the rest)" test "$(grep -E '^ip6 daddr \{' <<<"$rejects" | grep -cF "$range")" -eq 2
done
# Every reject is bounded to lo or a listed non-public range: no public
# destination is ever rejected, so HTTPS to the internet keeps working.
unbounded="$(grep -vE '^oifname "lo" ' <<<"$rejects" | grep -vE '^ip6? daddr \{ [^}]+ \} ')"
expect "every reject names lo or a destination range" test -z "$unbounded"
allowed_ranges=" 127.0.0.0/8 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 ::1 fc00::/7 fe80::/10 "
extra=""
for r in $(grep -oE '\{ [^}]+ \}' <<<"$(grep -E '^ip6? daddr' <<<"$rejects")" | tr -d '{},'); do
  case "$allowed_ranges" in *" $r "*) ;; *) extra="$extra $r" ;; esac
done
expect "no reject names a public range" test -z "$extra"
expect "nothing drops (a drop would hang a connect, not refuse it)" bash -c '! grep -qw drop <<<"$0"' "$TENANT"

# ---- the boot unit ----
unit_has() { grep -qxF -- "$1" "$UNIT"; }
expect "unit: oneshot" unit_has "Type=oneshot"
expect "unit: RemainAfterExit=yes" unit_has "RemainAfterExit=yes"
expect "unit: DefaultDependencies=no" unit_has "DefaultDependencies=no"
expect "unit: before network-pre.target" grep -qE '^Before=.*\bnetwork-pre\.target\b' "$UNIT"
expect "unit: wants network-pre.target" unit_has "Wants=network-pre.target"
expect "unit: after local-fs.target (group names resolve)" unit_has "After=local-fs.target"
expect "unit: WantedBy=multi-user.target (loads at every boot)" unit_has "WantedBy=multi-user.target"
expect "unit: loads the installed file" unit_has "ExecStart=/usr/sbin/nft -f /etc/horizon/tenant-firewall.nft"
expect "unit: no ExecStop (stopping never lifts the restriction)" bash -c '! grep -qE "^ExecStop" "$0"' "$UNIT"

if [ "${HZ_NFT_REAL:-0}" = 1 ] && [ "$(id -u)" = 0 ] && command -v nft >/dev/null; then
  expect "nft -c parses the file" nft -c -f "$NFT"
else
  echo "# skip - nft -c parse (set HZ_NFT_REAL=1 and run as root)"
fi

echo "# $pass passed, $fail failed"
[ "$fail" -eq 0 ]
