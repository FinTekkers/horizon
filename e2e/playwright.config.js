import { defineConfig, devices } from '@playwright/test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { pickOffset, OFFSET_RANGE, UI_BASE, SERVER_BASE } from './ports.js'
import { e2eReporters } from './reporters.js'

// A private temp DB and non-default ports, isolated from anything a
// developer might have running locally (~/.horizon-farm state, a real dev
// server) — the demo-mode-only guardrail starts here.
//
// This path must be a fixed literal, NOT derived from something like
// process.pid: Playwright re-evaluates this config module once per worker
// process, each with a different pid, so a pid-derived path would silently
// diverge between the process that seeds fixtures and the process that
// reads them. Freshness across runs comes from the `rm -f` in the server's
// webServer command below, not from a unique-per-run path.
// Every shared resource below is namespaced by RUN_KEY. The farm runs up to
// FARM_MAX_EPHEMERAL agents concurrently (HZ-50 raised that to 4 and dropped
// the implement-step serialisation; HZ-144 capped concurrent check suites
// separately via FARM_MAX_CONCURRENT_CHECKS so the deployed agent cap can go
// to 6 — see infra/host/DEPLOY.md §2c for the value this host runs),
// each executing this suite in its own worktree. With fixed ports and a fixed
// DB path they collided: the loser saw
// "http://localhost:3057 is already used", and because each webServer command
// starts with `fuser -k` on its port, concurrent runs actively killed each
// other's servers mid-suite. Observed failing HZ-25, HZ-46 and HZ-57.
//
// PORT_OFFSET is a hash of the worktree path modulo 1000, so more concurrent
// runs means a higher chance of two runs hashing to the same window. That is
// now classified as `contention` by farm/check_metrics.py rather than being
// lost in a generic failure bucket. An offset that lands either port on
// Chromium's restricted list moves to the next safe one (ports.js, HZ-643).
//
// RUN_KEY must be stable across Playwright's per-worker re-evaluation of this
// module (see the DB_PATH note above — a pid would diverge between the worker
// that seeds fixtures and the one that reads them) while differing between
// concurrent runs. The worktree path is exactly that: identical for every
// worker of one run, distinct per item worktree.
const RUN_KEY = process.env.HORIZON_E2E_RUN_KEY || process.cwd()
const RUN_HASH = createHash('sha256').update(RUN_KEY).digest()
const RUN_SUFFIX = RUN_HASH.toString('hex').slice(0, 8)
// Two disjoint 1000-port windows, so a server port can never land on a UI one.
const PORT_OFFSET = pickOffset(RUN_HASH.readUInt16BE(0) % OFFSET_RANGE)

const DB_PATH = join(tmpdir(), `horizon-e2e-${RUN_SUFFIX}.db`)
const SERVER_PORT = Number(process.env.HORIZON_E2E_SERVER_PORT) || SERVER_BASE + PORT_OFFSET
const UI_PORT = Number(process.env.HORIZON_E2E_UI_PORT) || UI_BASE + PORT_OFFSET
const BASE_URL = `http://localhost:${UI_PORT}`
// Every /api/* route requires a login session (HZ-21). global-setup.js logs
// in once via the hardcoded dev-mode credential (ADMIN_EMAIL/PASSWORD are
// unset here, so config.js's admin@example.com/admin fallback applies) and
// saves the resulting session cookie here; every spec's browser context
// starts from this file (see `use.storageState` below), so no spec needs its
// own login step.
const STORAGE_STATE_PATH = join(tmpdir(), `horizon-e2e-storage-state-${RUN_SUFFIX}.json`)
// The server's FARM_HOME (HZ-183). Accept the code runs `python -m
// farm.premerge`, which finds the repo hub, makes its scratch worktree and
// takes its locks under FARM_HOME — so the e2e server must never see the
// farm's own (~/.horizon-farm when unset): set explicitly, never inherited.
const FARM_HOME = join(tmpdir(), `horizon-e2e-farm-home-${RUN_SUFFIX}`)
// HZ-1126: where the server writes tenant secrets — never /etc/horizon's real
// ones. The server never makes this root; 72-tenant-secrets.spec.js does.
const TENANT_SECRETS_ROOT = join(tmpdir(), `horizon-e2e-tenant-secrets-${RUN_SUFFIX}`)

// Read by global-setup.js, which seeds fixtures directly into the DB and
// waits for the server to come up before any test runs.
process.env.HORIZON_E2E_DB = DB_PATH
process.env.HORIZON_E2E_PORT = String(SERVER_PORT)
process.env.HORIZON_E2E_STORAGE_STATE = STORAGE_STATE_PATH
process.env.HORIZON_E2E_BASE_URL = BASE_URL
process.env.HORIZON_E2E_FARM_HOME = FARM_HOME
process.env.HORIZON_E2E_TENANT_SECRETS_ROOT = TENANT_SECRETS_ROOT
// HZ-360: 34-queued-to-merge.spec.js starts and ends a deploy drain through
// the real loopback-only /api/farm/deploy-drain routes, which need this.
const FARM_SECRET = 'e2e-farm-secret'
process.env.HORIZON_E2E_FARM_SECRET = FARM_SECRET
// HZ-925: bare /admin waits 500 ms for its reads, not the production 3 s
// (ui/src/components/AdminPage.jsx LANDING_WAIT_MS). Set here, not only in the
// UI webServer env: ui/scripts/ensure-build.mjs keys ui/dist-local on every
// VITE_* var, and spec 53's serve.sh runs it from the test worker's env — one
// value for the whole run means one key, so the bundle is never rebuilt and
// swapped under the running vite preview.
const ADMIN_LANDING_WAIT_MS = '500'
process.env.VITE_ADMIN_LANDING_WAIT_MS = ADMIN_LANDING_WAIT_MS

export default defineConfig({
  testDir: './tests',
  // One shared server + one shared sqlite DB back every spec file, so
  // specs run one at a time (no parallel workers) to avoid cross-spec
  // state pollution — see fixtures/seed.js for how each spec gets its own
  // inert, orchestrator-untouched rows instead.
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 30_000,
  // Hard ceiling, not the target; keep new specs lean. At 85s a green suite
  // that ran slow under load failed its check and threw away a finished
  // implement attempt (HZ-157, HZ-178, HZ-187 on 2026-10-01), so it went to
  // 180s. By 2026-10-07 the suite itself had grown to 174-180s even at load
  // ~0.5 (check-metrics.jsonl), so 180s failed all-pass runs on a quiet host
  // (HZ-304, HZ-319). 360s was 2x that quiet-host time. By 2026-11-19 the
  // suite (~187 tests, one worker) needed about 8 minutes on a quiet host:
  // HZ-920 ran 140-165 tests green in exactly 6.0m three times and the rest
  // never ran. 600s, owner's call; a rule derived from measured suite time
  // is still to come (HZ-327 added flake reruns, not this).
  // HZ-949: 540s, a lowering. FARM_CHECK_TIMEOUT_S (600s by default,
  // farm/checks.py) bounds the whole `npm run test:e2e` — four npm installs,
  // `playwright install chromium` and the node --test units come first — so
  // at 600s this limit could never fire: the farm killed the run instead and
  // e2e.xml was never written. The 60s margin is for that overhead, so
  // Playwright usually ends the run itself and writes e2e.xml first. Measured
  // 2026-11-22 at load 0.5: 470s wall, 426s of it Playwright (152 tests), so
  // ~44s of overhead.
  // 2026-12-27: 900s. The suite (188 tests) now takes 8.4 to 9.0 minutes on a
  // host with one other check running, so 540s cut off runs with every test
  // passing and turned main red twice. FARM_CHECK_TIMEOUT_S has been 1200s on
  // the host since 2026-11-20, so this still fires first.
  globalTimeout: 900_000,
  globalSetup: './global-setup.js',
  // HZ-327: under a farm check run, also JUnit XML into the run's report dir —
  // one row per spec in the repo's test history. HZ-949: plus e2e.jsonl, one
  // line per test at start and finish, so a killed run keeps its results
  // (reporters.js).
  reporter: e2eReporters(process.env.HORIZON_TEST_REPORT_DIR),
  use: {
    baseURL: BASE_URL,
    storageState: STORAGE_STATE_PATH,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  // Fixed small viewport keeps HZ-18's per-journey screenshots tiny — this
  // must live inside the project's `use` (not the top-level `use` above),
  // since devices['Desktop Chrome'] sets its own 1280x720 viewport and
  // project-level `use` wins per-key over the top-level block.
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1024, height: 640 } } }],
  webServer: [
    {
      // `fuser -k` guarantees the port is actually free before binding: if a
      // prior run's server wasn't fully reaped (teardown timing varies by
      // host), this run's `node` would otherwise fail to bind, exit
      // immediately, and Playwright's port-based readiness check would
      // silently treat the STALE leftover server as "ready" — every test
      // would then run against old, accumulated state instead of a fresh
      // one, which is exactly the kind of cross-run flakiness this suite
      // exists to avoid. Then deletes any DB left over from a prior run, so
      // the fixed, cross-process-stable DB_PATH still starts every run
      // fresh. `exec` on the final command matters too: without it, the
      // intermediate shell doesn't forward Playwright's teardown SIGTERM to
      // the actual `node` process, orphaning it after every run.
      command: `fuser -k ${SERVER_PORT}/tcp >/dev/null 2>&1; sleep 0.3; rm -rf "${FARM_HOME}"; rm -f "${DB_PATH}" "${DB_PATH}-wal" "${DB_PATH}-shm" && exec node src/server.js`,
      cwd: '../server',
      port: SERVER_PORT,
      timeout: 30_000,
      reuseExistingServer: false,
      env: {
        HORIZON_DB: DB_PATH,
        PORT: String(SERVER_PORT),
        // Keeps the mock-agent pipeline (server/src/orchestrator.js) fast
        // enough to fit the whole suite in the runtime budget.
        MOCK_STEP_LATENCY_MS: '50',
        // Live changes reach the page 100 ms after they happen, not the
        // production 1 s batching window (server/src/app.js STREAM_BATCH_MS).
        STREAM_BATCH_MS: '100',
        // The agent output page polls every 200 ms, not the production 2 s
        // (server/src/runLogView.js POLL_MS).
        RUN_LOG_POLL_MS: '200',
        // The deploy queue ticks every 200 ms, not the production 5 s
        // (server/src/deployQueue.js TICK_MS). Its batch-failure window is 60
        // ticks: 12 s here, about 5 minutes in production.
        DEPLOY_TICK_MS: '200',
        HORIZON_UI_URL: BASE_URL,
        // Force demo mode regardless of whatever the parent shell has set —
        // this suite must never reach real GitHub or a real farm daemon.
        HORIZON_REPO: '',
        GITHUB_TOKEN: '',
        GITHUB_WEBHOOK_SECRET: '',
        FARM_URL: '',
        FARM_HOME,
        HORIZON_TENANT_SECRETS_ROOT: TENANT_SECRETS_ROOT,
        // …and must never message a real human (HZ-141). This suite drives demo
        // items onto gates by design, which is exactly what the gate notifier
        // reacts to, so an ambient WA_NOTIFY_ENABLED=1 on the host — which the
        // deploy runbook tells ops to set — would text the approver on every
        // run. The flag is what stops the sweep: init() returns before it
        // subscribes to anything.
        //
        // WA_BRIDGE_URL is the second line of defence and must point at a dead
        // port to be one. Blanking it would NOT work: '' is falsy, so config.js
        // falls back to http://localhost:8080 — which is exactly where this
        // host's real paired bridge listens (infra/host/DEPLOY.md). Port 9 is
        // discard; nothing is listening, so a send that somehow got past the
        // flag is refused locally rather than delivered.
        WA_NOTIFY_ENABLED: '0',
        WA_BRIDGE_URL: 'http://127.0.0.1:9',
        // Registers the e2e-only /api/test/run-state route (HZ-54) — lets
        // 09-queued-work.spec.js simulate the farm reporting a run as queued
        // without a live farm process, which this suite otherwise has none of.
        HORIZON_TEST_HOOKS: '1',
        // HZ-246: signs saved rules versions. Without it every rules save
        // answers 503 and 27-rules-versions.spec.js cannot run.
        RULES_HMAC_SECRET: 'e2e-rules-hmac-secret',
        // Set, never inherited from the host's farm.
        FARM_SHARED_SECRET: FARM_SECRET,
      },
    },
    {
      // Builds the real production bundle and serves it with vite preview,
      // so the suite exercises the same artifact a deploy would ship —
      // not the dev server. Assumes the app is mounted at the root path
      // (HORIZON_BASE unset); a subpath deploy would need this adjusted.
      // Same port-clearing + exec reasoning as the server command above.
      // `exec` goes straight into the vite binary (not `npm run preview`,
      // which would just add another non-exec'd wrapper).
      // HZ-622: ui/scripts/ensure-build.mjs builds ui/dist-local only when its
      // key (ui/ and domain/ sources plus the build env) changed, so this
      // build, spec 53's serve.sh and the screenshot slot's serve.sh share one.
      // The timeout covers a cache miss plus waiting on another caller's lock.
      // HZ-671: never ui/dist — that is the production build, and nginx serves
      // it live in /opt/horizon.
      command: `fuser -k ${UI_PORT}/tcp >/dev/null 2>&1; sleep 0.3; node scripts/ensure-build.mjs && exec ./node_modules/.bin/vite preview --outDir dist-local --port ${UI_PORT} --strictPort`,
      cwd: '../ui',
      port: UI_PORT,
      timeout: 120_000,
      reuseExistingServer: false,
      env: {
        VITE_PROXY_TARGET: `http://localhost:${SERVER_PORT}`,
        VITE_ADMIN_LANDING_WAIT_MS: ADMIN_LANDING_WAIT_MS,
      },
    },
  ],
})
