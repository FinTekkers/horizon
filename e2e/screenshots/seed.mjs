// HZ-512: seeds serve.sh's throwaway DB for the `layout-*` screens.
//   node seed.mjs before <db>  — creates the schema (by loading the server's
//     own db.js, so it can never drift), drops its demo items, then seeds the
//     rows the orchestrator never moves. Run before the server starts.
//   node seed.mjs after <db>   — seeds the rows at an agent step. Run once the
//     server answers, so its boot resume never kicks them.
// See e2e/fixtures/layout-screens-seed.js for what each row is for, and
// e2e/fixtures/autopilot-off-screens-seed.js (HZ-544) for the
// `autopilot-off-*` screens' item, which sits at a gate and goes in before boot.
// e2e/fixtures/journey-screens-seed.js (HZ-613) seeds the `journey-*` screens,
// and e2e/fixtures/asks-screens-seed.js (HZ-730) the `asks-*` ones.
// e2e/fixtures/design-screens-seed.js (HO-853) seeds the `design-gate*`
// screens' items, which sit at a gate and go in before boot.
// e2e/fixtures/effort-cost-seed.js (HZ-921) seeds the `effort-cost-*` screens'
// items — paused or closed, so they go in before boot.
// e2e/fixtures/attempts-seed.js (HZ-983) seeds the `attempts-timeline` screen's
// item, paused at a gate, before boot; after boot its GitHub compare answers
// go in through the test hooks.
// e2e/fixtures/agent-screens-seed.js (HZ-993) seeds the `agent-*` screens'
// project and Plans, at gates, before boot; stage 5's change set is then
// built by the server's own builder (planRevision + planChangeSet).
//   node seed.mjs after <db> <server url> — also marks the queued-work run
//     queued in the server's run-state cache, and (HZ-969) sets Farm health's
//     /farm/design reading, through the test hooks, logged in with the
//     SCREENSHOT_LOGIN_KEY the runner gives serve.sh.

import { openDb } from '../fixtures/seed.js'
import { seedBeforeBoot, seedAfterBoot } from '../fixtures/layout-screens-seed.js'
import { seedAutopilotOffScreens } from '../fixtures/autopilot-off-screens-seed.js'
import { seedJourneyScreensBeforeBoot, seedJourneyScreensAfterBoot, QUEUED_REASON } from '../fixtures/journey-screens-seed.js'
import { seedAsksScreens } from '../fixtures/asks-screens-seed.js'
import { seedDesignScreens } from '../fixtures/design-screens-seed.js'
import { seedEffortCost } from '../fixtures/effort-cost-seed.js'
import { seedAttempts, ATTEMPTS_COMPARE } from '../fixtures/attempts-seed.js'
import { seedAgentScreens, AGENT_CHANGE_SET_PLAN } from '../fixtures/agent-screens-seed.js'

const [phase, dbPath, serverUrl] = process.argv.slice(2)
if (!['before', 'after'].includes(phase) || !dbPath) {
  console.error('usage: node seed.mjs before <db> | after <db> [<server url>]')
  process.exit(2)
}

let schemaDb = null
if (phase === 'before') {
  process.env.HORIZON_DB = dbPath
  ;({ db: schemaDb } = await import('../../server/src/db.js'))
  // db.js seeds demo items into an empty table; the screens show only ours.
  schemaDb.prepare('DELETE FROM work_item').run()
}

const db = openDb(dbPath)
let queuedRun
try {
  if (phase === 'before') {
    seedBeforeBoot(db)
    seedAutopilotOffScreens(db)
    seedJourneyScreensBeforeBoot(db)
    seedAsksScreens(db)
    seedDesignScreens(db)
    seedEffortCost(db)
    seedAttempts(db)
    seedAgentScreens(db)
  } else {
    seedAfterBoot(db)
    queuedRun = seedJourneyScreensAfterBoot(db)
  }
} finally {
  db.close()
}

// HZ-993: stage 5's revision 2 and its change set, as POST
// /api/items/:id/plan-revisions records and builds them.
if (schemaDb) {
  const { createRevision } = await import('../../server/src/planRevision.js')
  const { buildChangeSet } = await import('../../server/src/planChangeSet.js')
  const recorded = createRevision(AGENT_CHANGE_SET_PLAN, {}, 'Admin')
  const built = recorded.error ? recorded : buildChangeSet(AGENT_CHANGE_SET_PLAN, recorded.revision, 'Admin')
  schemaDb.close()
  if (built.error) {
    console.error(`seed: ${AGENT_CHANGE_SET_PLAN}'s change set was not built: ${built.error}`)
    process.exit(1)
  }
}

// Without a key no shot logs in, so no shot can show the queued run either.
const key = process.env.SCREENSHOT_LOGIN_KEY

// HZ-969: the `farm-health-design` screens' farmd /farm/design reading — this
// server has no farm. Studio chosen with no `meta`, and a failed probe.
const FARM_DESIGN_READING = {
  chosen: 'studio',
  tool: 'html',
  fallbackFrom: 'studio',
  reason: 'Meta Studio (`meta`) is not installed on this box',
  htmlReady: true,
  htmlReason: null,
  probe: { state: 'failed', checkedAt: '2026-11-22T10:42:00Z', label: "needs an org-visibility confirmation a headless run can't give", fresh: true },
  maxAgeS: 604800,
}
if (phase === 'after' && serverUrl && key) {
  const res = await fetch(new URL('/api/test/farm-design', serverUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Horizon-Test-Env-SCREENSHOT-LOGIN-KEY': key },
    body: JSON.stringify({ reading: FARM_DESIGN_READING }),
  })
  if (!res.ok) {
    console.error(`seed: the farm-design hook answered ${res.status}`)
    process.exit(1)
  }
}
// HZ-983: the `attempts-timeline` screen's diffs — this server has no GitHub token.
if (phase === 'after' && serverUrl && key) {
  const res = await fetch(new URL('/api/test/github-compare', serverUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Horizon-Test-Env-SCREENSHOT-LOGIN-KEY': key },
    body: JSON.stringify({ compare: ATTEMPTS_COMPARE }),
  })
  if (!res.ok) {
    console.error(`seed: the github-compare hook answered ${res.status}`)
    process.exit(1)
  }
}
if (queuedRun && serverUrl && key) {
  const res = await fetch(new URL('/api/test/run-state', serverUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Horizon-Test-Env-SCREENSHOT-LOGIN-KEY': key },
    body: JSON.stringify({ run_id: queuedRun, state: 'queued', reason: QUEUED_REASON }),
  })
  if (!res.ok) {
    console.error(`seed: the run-state hook answered ${res.status}`)
    process.exit(1)
  }
}
