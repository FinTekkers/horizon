#!/usr/bin/env bash
# HZ-250: deploy-horizon.sh's drain stage, end to end through the real script.
# Same approach as deploy.test.sh (stubbed npm/sudo/systemctl/curl on PATH, a
# throwaway git repo, git itself real), plus a stub drain server: a small node
# HTTP server standing in for horizon-server's /api/farm/deploy-drain routes,
# which records every request with a timestamp. The stub systemctl records its
# timestamps too, so the tests can prove `restart` waits for the drain.
#
# Its own file so deploy.test.sh — the guardrail suite for the pre-existing
# deploy behaviour — stays unedited. Wired into the root `npm test`.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HORIZON_DEPLOY_SH="$HERE/../deploy-horizon.sh"
WORK="$(mktemp -d)"
STUBS="$WORK/stubs"
mkdir -p "$STUBS"
STUB_PIDS=()
cleanup() {
  for pid in "${STUB_PIDS[@]}"; do kill "$pid" 2>/dev/null; done
  rm -rf "$WORK"
}
trap cleanup EXIT

pass=0
fail=0
ok() { pass=$((pass + 1)); echo "ok - $1"; }
not_ok() { fail=$((fail + 1)); echo "not ok - $1"; }
expect() { local name="$1"; shift; if "$@"; then ok "$name"; else not_ok "$name"; fi; }
# lt A B: true when float A < B.
lt() { awk -v a="$1" -v b="$2" 'BEGIN { exit !(a < b) }'; }

# ---- stub commands ----

cat >"$STUBS/sudo" <<'EOF'
#!/usr/bin/env bash
exec "$@"
EOF

cat >"$STUBS/systemctl" <<'EOF'
#!/usr/bin/env bash
printf '%s %s\n' "$(date +%s.%N)" "$*" >>"${SYSTEMCTL_LOG:-/dev/null}"
[ -n "${SYSTEMCTL_FAIL_RESTART:-}" ] && [ "$1" = "restart" ] && exit 1
exit 0
EOF

cat >"$STUBS/npm" <<'EOF'
#!/usr/bin/env bash
if [ "$1" = "run" ] && [ "$2" = "build" ]; then
  mkdir -p dist
  printf '<script type="module" src="%sassets/index.js"></script>\n' "${HORIZON_BASE:-/}" >dist/index.html
fi
exit 0
EOF

cat >"$STUBS/curl" <<'EOF'
#!/usr/bin/env bash
printf '{"ok":true,"itemCount":0}'
EOF

chmod +x "$STUBS"/*

# The stub drain server. Scenarios:
#   clears          begin lists HZ-T1; the first 2 polls list it, then none
#   mixed           begin lists HZ-T1 + HZ-T2; from poll 2 only HZ-T2 is left
#   one             HZ-T1 is listed forever
#   hang            accepts every connection and never answers
#   hang-interrupt  like `one`, but the interrupt request never answers
#   echo500         every request gets a 500 whose body echoes the headers
# HZ-321, agent steps (no gate runs; HZ-T3's implement step):
#   step-clears          HZ-T3 is listed for about 0.3s after begin, then not
#   step-forever         HZ-T3 is listed forever; its interrupt saves a checkpoint
#   step-ckpt-failed     like step-forever, but the checkpoint reports failed
#   step-hang-interrupt  like step-forever, but the interrupt never answers
# HZ-469, a surviving step (US-225, FinTekkers, survives: true, listed forever)
# next to one that is lost (HZ-T4, Horizon):
#   step-mixed           HZ-T4 (survives: false) is listed for about 0.6s, then not
#   step-mixed-forever   HZ-T4 (survives: false) is listed forever
#   step-nofield         HZ-T4 has no `survives` field, listed for about 0.6s
# HZ-1073: hold times and the waits below are short (well under a second)
# so the suite spends no time sleeping; each still spans several 0.2s polls.
cat >"$WORK/stub-drain.mjs" <<'EOF'
import http from 'node:http'
import { appendFileSync, writeFileSync } from 'node:fs'
const [scenario, logFile, portFile, secret] = process.argv.slice(2)
const T1 = { itemId: 'HZ-T1', kind: 'premerge', startedAt: '2026-10-02T12:00:00.000Z' }
const T2 = { itemId: 'HZ-T2', kind: 'resolve', startedAt: '2026-10-02T12:00:01.000Z' }
const T3 = { runId: 77, itemId: 'HZ-T3', stepIndex: 11, step: 'implement', startedAt: '2026-10-07T00:00:00.000Z' }
const A = { runId: 81, itemId: 'US-225', stepIndex: 11, step: 'implement', startedAt: '2026-10-14T09:02:11.000Z', kind: 'farm', survives: true }
const B = { runId: 82, itemId: 'HZ-T4', stepIndex: 11, step: 'implement', startedAt: '2026-10-14T09:05:40.000Z', kind: 'farm', survives: false }
const { survives: _, ...BNoField } = B
const mixedScenario = scenario.startsWith('step-mixed') || scenario === 'step-nofield'
const stepScenario = scenario.startsWith('step-')
const initial = stepScenario ? [] : scenario === 'mixed' ? [T1, T2] : [T1]
let beganAt = 0
const listedSteps = () => {
  if (!stepScenario) return undefined
  if (mixedScenario) {
    const b = scenario === 'step-nofield' ? BNoField : B
    return scenario !== 'step-mixed-forever' && Date.now() - beganAt >= 600 ? [A] : [A, b]
  }
  if (scenario === 'step-clears') return Date.now() - beganAt < 300 ? [T3] : []
  return [T3]
}
let polls = 0
const listed = () => {
  if (stepScenario) return []
  if (scenario === 'clears') return polls <= 2 ? [T1] : []
  if (scenario === 'mixed') return polls <= 1 ? [T1, T2] : [T2]
  return [T1]
}
const record = (req, extra = '') => {
  const auth = req.headers['x-farm-secret'] === secret ? 'auth=ok' : 'auth=bad'
  appendFileSync(logFile, `${(Date.now() / 1000).toFixed(3)} ${req.method} ${req.url} ${auth} ${extra}\n`)
}
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => (body += chunk))
  req.on('end', () => {
    const send = (status, obj) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(obj))
    }
    if (scenario === 'hang') return record(req)
    if (scenario === 'echo500') {
      record(req)
      return send(500, { error: 'boom', headers: req.headers, body })
    }
    if (req.method === 'POST' && req.url.endsWith('/interrupt')) {
      record(req, body)
      if (scenario === 'hang-interrupt' || scenario === 'step-hang-interrupt') return
      const asked = JSON.parse(body)
      const outcome = scenario === 'step-ckpt-failed' ? 'failed' : 'saved'
      const named = mixedScenario ? B : T3
      const steps = (asked.steps || []).map((s) => ({ ...s, itemId: named.itemId, step: named.step, interrupted: true, checkpoint: { outcome, detail: 'x' } }))
      return send(200, { interrupted: asked.runs.map((r) => ({ ...r, killed: true })), ...(asked.steps ? { steps } : {}) })
    }
    if (req.method === 'POST') {
      record(req, body)
      beganAt = Date.now()
      const steps = listedSteps()
      return send(200, { blocked: true, blockedUntil: '2026-10-02T13:00:00.000Z', running: initial, ...(steps ? { steps } : {}) })
    }
    if (req.method === 'GET') {
      polls++
      const running = listed()
      const steps = listedSteps()
      record(req, `running=${running.length}` + (steps ? ` steps=${steps.length} ids=${steps.map((s) => s.runId).join(',')}` : ''))
      return send(200, { blocked: true, running, ...(steps ? { steps } : {}) })
    }
    record(req)
    return send(200, { blocked: false })
  })
})
server.listen(0, '127.0.0.1', () => writeFileSync(portFile, String(server.address().port)))
EOF

# start_stub SCENARIO LOG SECRET -> sets $url. Not called in $(...): the
# backgrounded server would hold the substitution's stdout open forever.
start_stub() {
  local scenario="$1" log="$2" secret="$3" port_file
  port_file="$(mktemp -p "$WORK")"
  rm -f "$port_file"
  node "$WORK/stub-drain.mjs" "$scenario" "$log" "$port_file" "$secret" >/dev/null 2>&1 &
  STUB_PIDS+=("$!")
  for _ in $(seq 1 200); do [ -s "$port_file" ] && break; sleep 0.05; done
  url="http://127.0.0.1:$(cat "$port_file")/api/farm/deploy-drain"
}

setup_repo() {
  local base="$1"
  git init --quiet --bare "$base/upstream.git"
  git clone --quiet "$base/upstream.git" "$base/seed" 2>/dev/null
  (
    cd "$base/seed" || exit 1
    git checkout --quiet -b main
    git config user.email test@example.com
    git config user.name "Deploy Test"
    mkdir -p server ui
    echo '{"name":"server-stub"}' >server/package.json
    echo '{"name":"ui-stub"}' >ui/package.json
    echo "$base" >LABEL
    git add -A
    git commit --quiet -m v1
    git tag v1
    git push --quiet origin main
    git push --quiet origin --tags
  )
  git clone --quiet "$base/upstream.git" "$base/repo" 2>/dev/null
}

# run_deploy BASE DRAIN_URL [extra env assignments...]
run_deploy() {
  local base="$1" url="$2"
  shift 2
  env PATH="$STUBS:$PATH" \
    HORIZON_REPO_DIR="$base/repo" \
    HORIZON_STATE_DIR="$base/state" \
    HORIZON_SERVICE_NAME="horizon-server-test" \
    HORIZON_HEALTH_URL="http://stub.invalid/api/health" \
    HORIZON_HEALTH_TIMEOUT_S="5" \
    HORIZON_HEALTH_POLL_S="0.05" \
    HORIZON_DEPLOY_LOCK_TIMEOUT_S="10" \
    HORIZON_DEPLOY_DRAIN_URL="$url" \
    SYSTEMCTL_LOG="$base/systemctl.log" \
    "$@" \
    "$HORIZON_DEPLOY_SH" v1 >>"$base/deploy.out" 2>&1
}

restart_ts() { awk '$2 == "restart" && $3 == "horizon-server-test" { print $1; exit }' "$1/systemctl.log" 2>/dev/null; }

# ---- 1. M1: restart waits while a run is listed, and follows within one poll of it clearing ----
{
  base="$(mktemp -d -p "$WORK")"
  setup_repo "$base"
  start_stub clears "$base/drain.log" s3cret
  run_deploy "$base" "$url" FARM_SHARED_SECRET=s3cret HORIZON_DEPLOY_DRAIN_POLL_S=0.3 HORIZON_DEPLOY_DRAIN_TIMEOUT_S=30
  code=$?
  last_listed="$(awk '$2 == "GET" && /running=1/ { t = $1 } END { print t }' "$base/drain.log")"
  cleared="$(awk '$2 == "GET" && /running=0/ { print $1; exit }' "$base/drain.log")"
  restarted="$(restart_ts "$base")"
  expect "M1: deploy succeeds after the drain" [ "$code" -eq 0 ]
  expect "M1: the run was listed for 2 polls, then cleared" [ "$(grep -c 'GET .*running=1' "$base/drain.log")" -eq 2 ]
  expect "M1: no restart while the run was listed" lt "$last_listed" "$restarted"
  expect "M1: restart only after the run cleared" lt "$cleared" "$restarted"
  expect "M1: restart within 1 poll + 1s of the run clearing ($cleared -> $restarted)" lt "$restarted" "$(awk -v c="$cleared" 'BEGIN { printf "%.3f", c + 0.3 + 1 }')"
  expect "M1: the drain authenticated with the farm secret" bash -c "! grep -q 'auth=bad' '$base/drain.log'"
  expect "M1: nothing was interrupted" bash -c "! grep -q '/interrupt' '$base/drain.log'"
}

# ---- 2. M2: the real self-deploy.log names every run waited for and how it ended ----
{
  base="$(mktemp -d -p "$WORK")"
  setup_repo "$base"
  start_stub mixed "$base/drain.log" s3cret
  run_deploy "$base" "$url" FARM_SHARED_SECRET=s3cret HORIZON_DEPLOY_DRAIN_POLL_S=0.2 HORIZON_DEPLOY_DRAIN_TIMEOUT_S=1
  code=$?
  log="$base/state/self-deploy.log"
  expect "M2: deploy succeeds after a timed-out drain" [ "$code" -eq 0 ]
  expect "M2: log names both runs waited for" grep -q 'DRAIN waiting up to 1s for 2 run(s): HZ-T1 premerge, HZ-T2 resolve' "$log"
  expect "M2: log says HZ-T1 finished" grep -q 'DRAIN finished: HZ-T1 premerge$' "$log"
  expect "M2: log says HZ-T2 timed out and was interrupted" grep -q 'DRAIN timed out: HZ-T2 resolve — interrupted (server restarted for deploy)$' "$log"
  expect "M3: only the run still going was sent to interrupt" grep -q '/interrupt auth=ok {"runs":\[{"itemId":"HZ-T2","kind":"resolve"}\]}' "$base/drain.log"
  interrupt_at="$(awk '/\/interrupt/ { print $1; exit }' "$base/drain.log")"
  expect "M3/M4: the interrupt happens before the restart" lt "$interrupt_at" "$(restart_ts "$base")"
  expect "M2: the deploy still ends DEPLOY OK" grep -q 'DEPLOY OK' "$log"
}

# ---- 3. G2: a wait of 0 interrupts before any poll, then restarts ----
{
  base="$(mktemp -d -p "$WORK")"
  setup_repo "$base"
  start_stub one "$base/drain.log" s3cret
  run_deploy "$base" "$url" FARM_SHARED_SECRET=s3cret HORIZON_DEPLOY_DRAIN_POLL_S=30 HORIZON_DEPLOY_DRAIN_TIMEOUT_S=0
  code=$?
  expect "G2 wait 0: deploy succeeds" [ "$code" -eq 0 ]
  expect "G2 wait 0: begin then interrupt, with no poll between" \
    [ "$(awk '{ printf "%s %s;", $2, ($3 ~ /interrupt/ ? "interrupt" : "drain") }' "$base/drain.log")" = "POST drain;POST interrupt;" ]
  interrupt_at="$(awk '/\/interrupt/ { print $1; exit }' "$base/drain.log")"
  expect "G2 wait 0: restart follows the interrupt" lt "$interrupt_at" "$(restart_ts "$base")"
}

# ---- 4. G2: a hung or down server never holds the deploy ----
for scenario in hang hang-interrupt down; do
  base="$(mktemp -d -p "$WORK")"
  setup_repo "$base"
  if [ "$scenario" = "down" ]; then
    # A port that was free a moment ago: nothing listens there.
    port="$(node -e 'const s = require("net").createServer().listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close() })')"
    url="http://127.0.0.1:$port/api/farm/deploy-drain"
  else
    start_stub "$scenario" "$base/drain.log" s3cret
  fi
  started=$SECONDS
  run_deploy "$base" "$url" FARM_SHARED_SECRET=s3cret HORIZON_DEPLOY_DRAIN_POLL_S=0.2 HORIZON_DEPLOY_DRAIN_TIMEOUT_S=0.5 \
    HORIZON_DEPLOY_DRAIN_REQUEST_TIMEOUT_S=0.5 HORIZON_DEPLOY_DRAIN_INTERRUPT_TIMEOUT_S=0.5
  code=$?
  took=$((SECONDS - started))
  expect "G2 $scenario: deploy succeeds" [ "$code" -eq 0 ]
  expect "G2 $scenario: logs DRAIN skipped" grep -q 'DRAIN skipped: ' "$base/state/self-deploy.log"
  expect "G2 $scenario: restart still runs" [ -n "$(restart_ts "$base")" ]
  expect "G2 $scenario: bounded by the wait plus the request timeouts (took ${took}s)" [ "$took" -lt 20 ]
  case "$scenario" in
    hang) reason='could not reach the server (no response within 0.5s)' ;;
    hang-interrupt) reason='interrupt failed (no response within 0.5s)' ;;
    down) reason='could not reach the server (ECONNREFUSED)' ;;
  esac
  expect "G2 $scenario: the skip says why: $reason" grep -qF "DRAIN skipped: $reason" "$base/state/self-deploy.log"
done

# ---- 5. M6: a deploy that fails before the restart completes lifts the block (ERR trap) ----
{
  base="$(mktemp -d -p "$WORK")"
  setup_repo "$base"
  start_stub one "$base/drain.log" s3cret
  run_deploy "$base" "$url" FARM_SHARED_SECRET=s3cret HORIZON_DEPLOY_DRAIN_TIMEOUT_S=0 SYSTEMCTL_FAIL_RESTART=1
  code=$?
  expect "M6: a failing restart fails the deploy" [ "$code" -ne 0 ]
  expect "M6: DEPLOY FAILED: restart is logged" grep -q 'DEPLOY FAILED: restart' "$base/state/self-deploy.log"
  expect "M6: the ERR trap sent DELETE to lift the block" grep -q ' DELETE /api/farm/deploy-drain auth=ok' "$base/drain.log"
  expect "M6: the release is logged" grep -q 'DRAIN released: new runs allowed again' "$base/state/self-deploy.log"
}

# ---- 6. G10: no secret ever reaches self-deploy.log, even when the server echoes headers ----
for scenario in echo500 mixed; do
  base="$(mktemp -d -p "$WORK")"
  setup_repo "$base"
  start_stub "$scenario" "$base/drain.log" sekrit-farm-HZ250
  run_deploy "$base" "$url" HORIZON_DEPLOY_DRAIN_POLL_S=0.2 HORIZON_DEPLOY_DRAIN_TIMEOUT_S=0.5 \
    FARM_SHARED_SECRET=sekrit-farm-HZ250 GITHUB_TOKEN=ghp-SENTINEL-HZ250 GITHUB_WEBHOOK_SECRET=whsec-SENTINEL-HZ250
  log="$base/state/self-deploy.log"
  expect "G10 $scenario: the drain ran" grep -q 'DRAIN ' "$log"
  for sentinel in sekrit-farm-HZ250 ghp-SENTINEL-HZ250 whsec-SENTINEL-HZ250; do
    expect "G10 $scenario: $sentinel never reaches self-deploy.log" bash -c "! grep -qF '$sentinel' '$log'"
  done
  if [ "$scenario" = "echo500" ]; then
    expect "G10 echo500: the skip names only the status" grep -qF 'DRAIN skipped: could not reach the server (HTTP 500)' "$log"
  fi
done

# ---- 7. no drain URL: no drain stage at all ----
{
  base="$(mktemp -d -p "$WORK")"
  setup_repo "$base"
  run_deploy "$base" ""
  code=$?
  expect "no drain URL: deploy succeeds" [ "$code" -eq 0 ]
  expect "no drain URL: nothing DRAIN is logged" bash -c "! grep -q 'DRAIN' '$base/state/self-deploy.log'"
}

# ---- 8. HZ-321 line 3(a): restart waits for a running agent step, and follows it ending ----
{
  base="$(mktemp -d -p "$WORK")"
  setup_repo "$base"
  start_stub step-clears "$base/drain.log" s3cret
  run_deploy "$base" "$url" FARM_SHARED_SECRET=s3cret HORIZON_DEPLOY_DRAIN_POLL_S=0.2 HORIZON_DEPLOY_DRAIN_STEP_TIMEOUT_S=30
  code=$?
  log="$base/state/self-deploy.log"
  last_listed="$(awk '$2 == "GET" && /steps=1/ { t = $1 } END { print t }' "$base/drain.log")"
  cleared="$(awk '$2 == "GET" && /steps=0/ { print $1; exit }' "$base/drain.log")"
  restarted="$(restart_ts "$base")"
  expect "S1: deploy succeeds after the step drain" [ "$code" -eq 0 ]
  expect "S1: the step was listed by at least one poll" [ -n "$last_listed" ]
  expect "S1: no restart while the step was listed" lt "$last_listed" "$restarted"
  expect "S1: restart only after the step ended ($cleared -> $restarted)" lt "$cleared" "$restarted"
  expect "S1: log names the step waited for" grep -q 'DRAIN waiting up to 30s for 1 agent step(s): HZ-T3 implement$' "$log"
  expect "S1: log says the step finished" grep -q 'DRAIN finished: HZ-T3 implement$' "$log"
  expect "S1: nothing was interrupted" bash -c "! grep -q '/interrupt' '$base/drain.log'"
  expect "S1: the deploy still ends DEPLOY OK" grep -q 'DEPLOY OK' "$log"
}

# ---- 9. HZ-321 line 3(b) + G1/G7: a step outlasting its wait is checkpointed, the restart is bounded ----
{
  base="$(mktemp -d -p "$WORK")"
  setup_repo "$base"
  start_stub step-forever "$base/drain.log" sekrit-farm-HZ321
  run_deploy "$base" "$url" HORIZON_DEPLOY_DRAIN_POLL_S=0.2 HORIZON_DEPLOY_DRAIN_STEP_TIMEOUT_S=0.5 \
    HORIZON_DEPLOY_DRAIN_REQUEST_TIMEOUT_S=1 HORIZON_DEPLOY_DRAIN_INTERRUPT_TIMEOUT_S=1 \
    FARM_SHARED_SECRET=sekrit-farm-HZ321 GITHUB_TOKEN=ghp-SENTINEL-HZ321
  code=$?
  log="$base/state/self-deploy.log"
  began="$(awk '$2 == "POST" && $3 !~ /interrupt/ { print $1; exit }' "$base/drain.log")"
  interrupt_at="$(awk '/\/interrupt/ { print $1; exit }' "$base/drain.log")"
  restarted="$(restart_ts "$base")"
  # The wait (0.5s) + one status request (1s) + the step interrupt (1s), plus 1s of slack for the script.
  bound="$(awk -v b="$began" 'BEGIN { printf "%.3f", b + 0.5 + 1 + 1 + 1 }')"
  expect "S2: deploy succeeds after a timed-out step drain" [ "$code" -eq 0 ]
  expect "S2: exactly one interrupt call, for the step only" \
    [ "$(grep -c '/interrupt auth=ok {"runs":\[\],"steps":\[{"runId":77}\]}' "$base/drain.log")" -eq 1 ]
  expect "S2: only one interrupt call in all" [ "$(grep -c '/interrupt' "$base/drain.log")" -eq 1 ]
  expect "S2: log says the step timed out and was checkpointed" \
    grep -q 'DRAIN timed out: HZ-T3 implement — checkpointed, requeued after deploy$' "$log"
  expect "S2: the checkpoint happens before the restart" lt "$interrupt_at" "$restarted"
  expect "S2: restart within the wait + request bounds ($began -> $restarted)" lt "$restarted" "$bound"
  for sentinel in sekrit-farm-HZ321 ghp-SENTINEL-HZ321; do
    expect "S2: $sentinel never reaches self-deploy.log" bash -c "! grep -qF '$sentinel' '$log'"
  done
}

# ---- 10. HZ-321: a step wait of 0 checkpoints before any poll ----
{
  base="$(mktemp -d -p "$WORK")"
  setup_repo "$base"
  start_stub step-forever "$base/drain.log" s3cret
  run_deploy "$base" "$url" FARM_SHARED_SECRET=s3cret HORIZON_DEPLOY_DRAIN_POLL_S=30 HORIZON_DEPLOY_DRAIN_STEP_TIMEOUT_S=0
  code=$?
  expect "S3 step wait 0: deploy succeeds" [ "$code" -eq 0 ]
  expect "S3 step wait 0: begin then interrupt, with no poll between" \
    [ "$(awk '{ printf "%s %s;", $2, ($3 ~ /interrupt/ ? "interrupt" : "drain") }' "$base/drain.log")" = "POST drain;POST interrupt;" ]
  expect "S3 step wait 0: logged as timed out" grep -q 'DRAIN timed out: HZ-T3 implement' "$base/state/self-deploy.log"
  interrupt_at="$(awk '/\/interrupt/ { print $1; exit }' "$base/drain.log")"
  expect "S3 step wait 0: restart follows the checkpoint" lt "$interrupt_at" "$(restart_ts "$base")"
}

# ---- 11. HZ-321 G2: a checkpoint that fails or never answers is logged, and the deploy goes on ----
for scenario in step-ckpt-failed step-hang-interrupt; do
  base="$(mktemp -d -p "$WORK")"
  setup_repo "$base"
  start_stub "$scenario" "$base/drain.log" s3cret
  started=$SECONDS
  run_deploy "$base" "$url" FARM_SHARED_SECRET=s3cret HORIZON_DEPLOY_DRAIN_POLL_S=0.2 HORIZON_DEPLOY_DRAIN_STEP_TIMEOUT_S=0.5 \
    HORIZON_DEPLOY_DRAIN_REQUEST_TIMEOUT_S=1 HORIZON_DEPLOY_DRAIN_INTERRUPT_TIMEOUT_S=0.5
  code=$?
  took=$((SECONDS - started))
  log="$base/state/self-deploy.log"
  case "$scenario" in
    step-ckpt-failed) why='failed' ;;
    step-hang-interrupt) why='no response within 0.5s' ;;
  esac
  expect "S4 $scenario: deploy succeeds" [ "$code" -eq 0 ]
  expect "S4 $scenario: logs DRAIN timed out for the step" grep -q 'DRAIN timed out: HZ-T3 implement' "$log"
  expect "S4 $scenario: logs DRAIN checkpoint failed: HZ-T3 implement ($why)" grep -qF "DRAIN checkpoint failed: HZ-T3 implement ($why)" "$log"
  expect "S4 $scenario: restart still runs" [ -n "$(restart_ts "$base")" ]
  expect "S4 $scenario: the deploy still ends DEPLOY OK" grep -q 'DEPLOY OK' "$log"
  expect "S4 $scenario: bounded (took ${took}s)" [ "$took" -lt 20 ]
done

# ---- 12. HZ-469 metric 2: the drain waits for the lost step only; the surviving one keeps running ----
for scenario in step-mixed step-nofield; do
  base="$(mktemp -d -p "$WORK")"
  setup_repo "$base"
  start_stub "$scenario" "$base/drain.log" s3cret
  run_deploy "$base" "$url" FARM_SHARED_SECRET=s3cret HORIZON_DEPLOY_DRAIN_POLL_S=0.2 HORIZON_DEPLOY_DRAIN_STEP_TIMEOUT_S=30
  code=$?
  log="$base/state/self-deploy.log"
  last_lost="$(awk '$2 == "GET" && /ids=81,82/ { t = $1 } END { print t }' "$base/drain.log")"
  lost_gone="$(awk '$2 == "GET" && / ids=81$/ { print $1; exit }' "$base/drain.log")"
  last_poll="$(awk '$2 == "GET" { t = $0 } END { print t }' "$base/drain.log")"
  restarted="$(restart_ts "$base")"
  expect "V1 $scenario: deploy succeeds" [ "$code" -eq 0 ]
  expect "V1 $scenario: HZ-T4 was listed by at least one poll" [ -n "$last_lost" ]
  expect "V1 $scenario: no restart while HZ-T4 was running" lt "$last_lost" "$restarted"
  expect "V1 $scenario: restart only after HZ-T4 ended ($lost_gone -> $restarted)" lt "$lost_gone" "$restarted"
  expect "V1 $scenario: US-225 was still running at the last poll before the restart" bash -c "echo '$last_poll' | grep -q ' ids=81'"
  expect "V1 $scenario: log says US-225 is not waited for" \
    grep -q 'DRAIN not waiting for 1 step(s) that survive a restart: US-225 implement$' "$log"
  expect "V1 $scenario: log waits for HZ-T4 only" grep -q 'DRAIN waiting up to 30s for 1 agent step(s): HZ-T4 implement$' "$log"
  expect "V1 $scenario: log says HZ-T4 finished" grep -q 'DRAIN finished: HZ-T4 implement$' "$log"
  expect "V1 $scenario: US-225 is never said to finish" bash -c "! grep -q 'DRAIN finished: US-225' '$log'"
  expect "V1 $scenario: nothing was interrupted" bash -c "! grep -q '/interrupt' '$base/drain.log'"
  expect "V1 $scenario: the deploy still ends DEPLOY OK" grep -q 'DEPLOY OK' "$log"
done

# ---- 13. HZ-469 guardrail 3: past the step wait, only the lost step is stopped, and the restart still happens ----
{
  base="$(mktemp -d -p "$WORK")"
  setup_repo "$base"
  start_stub step-mixed-forever "$base/drain.log" s3cret
  run_deploy "$base" "$url" FARM_SHARED_SECRET=s3cret HORIZON_DEPLOY_DRAIN_POLL_S=0.2 HORIZON_DEPLOY_DRAIN_STEP_TIMEOUT_S=0.5 \
    HORIZON_DEPLOY_DRAIN_REQUEST_TIMEOUT_S=1 HORIZON_DEPLOY_DRAIN_INTERRUPT_TIMEOUT_S=1
  code=$?
  log="$base/state/self-deploy.log"
  interrupt_at="$(awk '/\/interrupt/ { print $1; exit }' "$base/drain.log")"
  expect "V2: deploy succeeds" [ "$code" -eq 0 ]
  expect "V2: one interrupt call, for HZ-T4 only" \
    [ "$(grep -c '/interrupt auth=ok {"runs":\[\],"steps":\[{"runId":82}\]}' "$base/drain.log")" -eq 1 ]
  expect "V2: only one interrupt call in all" [ "$(grep -c '/interrupt' "$base/drain.log")" -eq 1 ]
  expect "V2: log says HZ-T4 was checkpointed" grep -q 'DRAIN timed out: HZ-T4 implement — checkpointed, requeued after deploy$' "$log"
  expect "V2: US-225 is never timed out" bash -c "! grep -q 'DRAIN timed out: US-225' '$log'"
  expect "V2: the restart follows the interrupt" lt "$interrupt_at" "$(restart_ts "$base")"
  expect "V2: the deploy still ends DEPLOY OK" grep -q 'DEPLOY OK' "$log"
}

# ---- 14. HZ-469 guardrails 3 and 4: the drain change leaves every deploy script byte-identical ----
# Pinned on purpose: HZ-469 changes only the drain helper and the server, never
# a deploy script's rollback, health check or drain timeout. A later item that
# changes one of these files on purpose updates its hash here in the same PR.
while read -r sum file; do
  expect "G: infra/host/$file is unchanged" bash -c "echo '$sum  $HERE/../$file' | sha256sum --check --status"
done <<'SUMS'
a1a5a9ed0d182c93835870144d586da3ebc50a59f9091b18646ccefe7b06fa2d deploy-horizon.sh
5057744c15e8e0157d1c5cd2ccf22b15b730839b566d10daf5d9f3d5f634c78a deploy-ui-service.sh
9e5b8cccfaadb93e0f1c14ad8a7437d1a372843dfe937c5a821d18bc1f3232b7 deploy-shoreward.sh
bddc30bc9fa09dc8533383b3859c00758b37668ca77833f3b491faa9167f7162 deploy-grpc-service.sh
c0229c3932d77912ac5dff0df53d50fa1f0cbcd40c1811c787803a494f2357b4 deploy-ledger-service.sh
8beb45f6c6fc4f9ec7516bec75ec451199d1fca603a385a9732ef8ca07abc223 deploy-valuation-service.sh
7bdba31167d0db3743435d094d6701d4796e5f6e125b640149b3e6780a1cb67f deploy-broker-service.sh
c5a6550be1d6cd74890149dd290fe72aeddb175b321922a6302dcf5f896e1bbf deploy-price-service.sh
SUMS

echo "1..$((pass + fail))"
echo "# pass $pass"
echo "# fail $fail"
[ "$fail" -eq 0 ]
