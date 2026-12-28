// HZ-563: Farm health — the farm's and the box's health for an admin.
//
// Read-only by construction. A background loop (startFarmHealth) collects one
// snapshot every FARM_HEALTH_POLL_MS while an admin is looking, and caches
// it; GET /api/admin/farm-health
// only reads that cache (getFarmHealth), so a page left open in any number of
// tabs never adds a systemctl call or a farmd request. The only things a
// collection does are file reads under /proc and /sys, a statfs of '/', one
// `systemctl is-active <units>` and (HZ-1046) one `systemctl show
// --property=LoadState --value <units>` (deployDryRun's execProbe: no shell,
// no sudo, a timeout, and a minimal env) over the units buildServiceRows
// takes from the deploy_target table and BOX_UNITS, one GET of farmd's
// /farm/status, and (HZ-969) one GET of farmd's /farm/design plus reads of
// each project's steps.json and the last substep_round rows, (HZ-1021) one
// GET of farmd's /farm/features, and (HZ-1046) one GET of farmd's
// /farm/providers plus reads of the model_limit ledger and each model's last
// finished run.
//
// What reaches the browser is decided by toPublic, an allowlist: it copies
// named keys only and never spreads an input object, so farmd's `sessions`,
// its `error` text, environment values, command lines and a deploy's failure
// text cannot leak through.
//
// The one source for "the farm is not running" is this collector's own
// /farm/status fetch (farmStatusOf below), not the orchestrator's farm state,
// so the page and its menu dot always agree with each other.

import fs from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_PROVIDER_RESOLUTION, FARM_HEALTH_POLL_MS, FARM_URL } from './config.js'
import { execProbe } from './deployDryRun.js'
import { listTargets } from './deployTargets.js'
import { farmFetch } from './orchestrator.js'
import { redact } from './caretakerRules.js'
import { PROJECTS_DIR, slugify } from './definitions.js'
import { DESIGN_OUTPUT, ROUND_KINDS, recentDesignRounds } from './designRounds.js'
import { loadSubsteps } from './substeps.js'
import * as store from './store.js'
import { mainStates } from './mainHealth.js'
import { msOf, sqlTime } from './sqlTime.js'
import { STEPS } from '../../domain/js/lifecycle.js'
import { DESIGN_WATERFALL, SKIP_TEXT, STUDIO_LIVENESS_TEXT, skipsOf } from '../../domain/js/designCanvas.js'
import { modelsOf, pubModels } from './farmHealthModels.js'

export { modelsOf }
import { FEATURES, STATE_ON, STATE_OFF, toRows } from '../../domain/js/features.js'
import { serverStates } from './features.js'
import {
  DEFAULT_PROVIDER_ENV,
  DEFAULT_PROVIDER_REASONS,
  REASON_APPLIED,
  REASON_PROVIDER_OFF,
  defaultProviderMismatchNote,
  defaultProviderNote,
  providerNames,
  resolveDefaultProvider,
} from '../../domain/js/providers.js'

// HZ-595: box units that are not deploy targets, in the order they are shown
// after the targets' rows. No ports or protocols: nothing here says which.
// `unit` is what systemctl is asked about; `name` is the page's label.
export const BOX_UNITS = Object.freeze([
  Object.freeze({ unit: 'nginx', name: 'nginx', detail: null }),
  Object.freeze({ unit: 'postgresql@16-main', name: 'postgresql', detail: null }),
  Object.freeze({ unit: 'whatsapp-bridge', name: 'whatsapp-bridge', detail: null }),
  Object.freeze({ unit: 'earlyoom', name: 'earlyoom', detail: null }),
])

// A target's protocol label, by its health check type. Other types show none.
const PROTOCOL_LABELS = Object.freeze({ 'grpc-health': 'gRPC' })
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost'])

// The port a target's own service listens on, read from its health URL —
// only when that URL is a loopback address. A public URL (nginx in front)
// says nothing about the service's port, so it gives none.
function loopbackPort(healthUrl) {
  let url
  try {
    url = new URL(healthUrl)
  } catch {
    return null
  }
  return LOOPBACK_HOSTS.has(url.hostname) && url.port ? url.port : null
}

function targetDetail(target) {
  const protocol = typeof target.healthCheckType === 'string' && Object.hasOwn(PROTOCOL_LABELS, target.healthCheckType)
    ? PROTOCOL_LABELS[target.healthCheckType]
    : null
  const port = loopbackPort(target.healthUrl)
  return [protocol, port ? `:${port}` : null].filter(Boolean).join(' ') || null
}

// deploy_target rows are agent-writable and the unit goes into systemctl's
// argv, so only a plain unit name gives a row: never one that reads as an option.
const unitName = (u) => typeof u === 'string' && /^[\w@.:][\w@.:-]{0,99}$/.test(u)

// HZ-595: the rows systemctl is asked about. One per deploy target with a
// service, then each of its extra services (no detail: the health URL is the
// main service's), targets by key; then the box units. Each unit appears once —
// the first row that names it wins.
export function buildServiceRows(targets, boxUnits = BOX_UNITS) {
  const rows = []
  const seen = new Set()
  const add = (row) => {
    if (seen.has(row.unit)) return
    seen.add(row.unit)
    rows.push(row)
  }
  const sorted = (Array.isArray(targets) ? targets : [])
    .filter((t) => t && unitName(t.service))
    .sort((a, b) => String(a.key).localeCompare(String(b.key)))
  for (const t of sorted) {
    add({ unit: t.service, name: t.service, detail: targetDetail(t) })
    for (const extra of Array.isArray(t.extraServices) ? t.extraServices : []) {
      if (unitName(extra)) add({ unit: extra, name: extra, detail: null })
    }
  }
  for (const u of boxUnits) add({ unit: u.unit, name: u.name, detail: u.detail })
  return rows
}

// systemctl's own state words. Anything else (or a missing line) reads 'unknown'.
const UNIT_STATES = new Set(['active', 'inactive', 'failed', 'activating', 'deactivating', 'reloading', 'unknown'])
const SYSTEMCTL_TIMEOUT_MS = 3000
const FARM_STATUS_TIMEOUT_MS = 3000
const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000
// farmd's state words; a farm we could not reach (or no FARM_URL) is 'not_running'.
const FARM_STATES = new Set(['running', 'starting', 'stopped', 'error', 'not_running'])

export const THRESHOLDS = Object.freeze({
  diskRedPct: 90,
  diskAmberPct: 75,
  loadPerVcpu: 1.25,
  memAvailableMinPct: 15,
})

const finite = (n) => (typeof n === 'number' && Number.isFinite(n) ? n : null)
const pct = (part, whole) => (finite(part) != null && finite(whole) > 0 ? (part / whole) * 100 : null)
const round1 = (n) => (n == null ? null : Math.round(n * 10) / 10)

// ---- the rules ----

// inputs: { farm: {status}, services: [{name, up}], capacity: {agents: {busy, limit}},
//           waitingCount, box: {load1, vcpus, memAvailablePct, diskUsedPct},
//           provider: {notes: [string]}, mainBranches: [{repo, state, held, released}] }
// Red rules run first, so red wins; the reason is the first rule that matched.
export function deriveHealth(inputs) {
  const farmStatus = inputs?.farm?.status
  const services = Array.isArray(inputs?.services) ? inputs.services : []
  const agents = inputs?.capacity?.agents || {}
  const waiting = finite(inputs?.waitingCount) || 0
  const box = inputs?.box || {}
  const disk = finite(box.diskUsedPct)
  const load1 = finite(box.load1)
  const vcpus = finite(box.vcpus)
  const mem = finite(box.memAvailablePct)

  if (farmStatus !== 'running') {
    const detail = farmStatus && farmStatus !== 'not_running' ? ` (${farmStatus})` : ''
    return { state: 'red', reason: `Farm is not running${detail}` }
  }
  // HZ-1046: a unit this host does not have is neither up nor down.
  const down = services.filter((s) => !s.up && s.installed !== false)
  if (down.length === 1) return { state: 'red', reason: `${down[0].name} is down` }
  if (down.length > 1) return { state: 'red', reason: `${down.length} services are down: ${down.map((s) => s.name).join(', ')}` }
  if (disk != null && disk > THRESHOLDS.diskRedPct) {
    return { state: 'red', reason: `Disk is ${Math.round(disk)}% used, above ${THRESHOLDS.diskRedPct}%` }
  }
  // HZ-1074: a red main holds work — unless the owner released the repo.
  const redMains = (Array.isArray(inputs?.mainBranches) ? inputs.mainBranches : []).filter((m) => m?.state === 'red' && !m.released)
  if (redMains.length > 0) {
    const held = redMains.reduce((sum, m) => sum + (finite(m.held) || 0), 0)
    const repos = redMains.map((m) => m.repo).join(', ')
    return { state: 'red', reason: `main is red on ${repos}. ${held} implement ${held === 1 ? 'step is' : 'steps are'} held until it passes.` }
  }

  if (finite(agents.limit) > 0 && finite(agents.busy) >= agents.limit) {
    return { state: 'amber', reason: `All ${agents.limit} agent slots are busy` }
  }
  if (waiting > 0) return { state: 'amber', reason: `${waiting} ${waiting === 1 ? 'step is' : 'steps are'} waiting for a slot` }
  if (load1 != null && vcpus > 0 && load1 > THRESHOLDS.loadPerVcpu * vcpus) {
    return { state: 'amber', reason: `CPU load is ${round1(load1 / vcpus)}× the ${vcpus} vCPUs over the last minute` }
  }
  if (mem != null && mem < THRESHOLDS.memAvailableMinPct) {
    return { state: 'amber', reason: `Only ${Math.round(mem)}% of memory is available` }
  }
  if (disk != null && disk > THRESHOLDS.diskAmberPct) {
    return { state: 'amber', reason: `Disk is ${Math.round(disk)}% used, above ${THRESHOLDS.diskAmberPct}%` }
  }
  // HZ-1023: the lowest amber rule. The page lists every note under the headline too.
  const providerNotes = Array.isArray(inputs?.provider?.notes) ? inputs.provider.notes.filter((n) => typeof n === 'string' && n) : []
  if (providerNotes.length > 0) return { state: 'amber', reason: providerNotes[0] }
  return { state: 'green', reason: 'All services up, slots free and box figures normal' }
}

// ---- readers (pure parsers over injected text) ----

export function parseLoadavg(text) {
  const parts = String(text || '').trim().split(/\s+/).slice(0, 3).map(Number)
  return parts.length === 3 && parts.every(Number.isFinite) ? parts : null
}

// The kB figures this page uses from /proc/meminfo, in bytes. Other lines are ignored.
export function parseMeminfo(text) {
  const want = { MemTotal: 'memTotal', MemAvailable: 'memAvailable', SwapTotal: 'swapTotal', SwapFree: 'swapFree' }
  const out = { memTotal: null, memAvailable: null, swapTotal: null, swapFree: null }
  for (const line of String(text || '').split('\n')) {
    const m = /^(\w+):\s+(\d+)\s*kB\s*$/.exec(line)
    if (m && Object.hasOwn(want, m[1])) out[want[m[1]]] = Number(m[2]) * 1024
  }
  return out
}

// `systemctl is-active a b c` prints one state per unit, in order, and exits
// non-zero when any is not active — so stdout is read whatever the exit code.
export function parseIsActive(stdout, units) {
  const lines = String(stdout || '').split('\n').map((l) => l.trim())
  return units.map((u, i) => {
    const state = UNIT_STATES.has(lines[i]) ? lines[i] : 'unknown'
    return { unit: u.unit, name: u.name, detail: u.detail, state, up: state === 'active' }
  })
}

// HZ-1046: the units `systemctl show --property=LoadState --value <units>`
// says this host has never heard of. One value per unit, in order, with blank
// lines between them. Only `not-found` counts: masked, error and bad-setting
// units are installed, so a broken one still reads down. A failed probe or an
// answer with a different count marks none, so is-active alone decides.
export function parseLoadState(stdout, units) {
  const rows = Array.isArray(units) ? units : []
  const lines = typeof stdout === 'string' ? stdout.split('\n').map((l) => l.trim()).filter(Boolean) : []
  const missing = new Set()
  if (lines.length !== rows.length) return missing
  rows.forEach((u, i) => {
    if (lines[i] === 'not-found') missing.add(u.unit)
  })
  return missing
}

// farmd's /farm/status, reduced to the farm status this page decides on.
function farmStatusOf(raw) {
  const status = typeof raw?.status === 'string' && FARM_STATES.has(raw.status) ? raw.status : 'not_running'
  return { status, since: typeof raw?.since === 'string' ? raw.since : null }
}

function slot(raw) {
  return { busy: finite(raw?.busy) ?? 0, limit: finite(raw?.limit) ?? 0 }
}

// Where a step runs, by the step's own flag: the PM lane, the server itself, or an agent slot.
function slotOfStep(stepIndex) {
  const runsIn = STEPS[stepIndex]?.runsIn
  if (runsIn === 'pm') return 'pm'
  if (runsIn === 'server') return 'server'
  return 'agent'
}

// HZ-574: farmd's caller names, as Farm health shows them. Any other value is null.
const CALLERS = Object.freeze({ step_agent: 'implement', conflict_resolver: 'conflict resolver', premerge: 'pre-merge' })

// farmd's checks.holders, one row per held slot, by slot. Only the named
// fields are read: farmd's pid and anything else never reach the snapshot.
function checkHoldersOf(raw) {
  const out = []
  for (const h of Array.isArray(raw) ? raw : []) {
    if (!h || !Number.isInteger(h.slot)) continue
    const since = finite(h.since)
    const started = since != null ? new Date(since * 1000) : null
    out.push({
      slot: h.slot,
      itemId: typeof h.item_id === 'string' ? h.item_id : null,
      runId: h.run_id != null ? String(h.run_id) : null,
      caller: typeof h.caller === 'string' && Object.hasOwn(CALLERS, h.caller) ? CALLERS[h.caller] : null,
      label: typeof h.label === 'string' ? h.label : null,
      // An out-of-range time reads null rather than throwing in the collector.
      startedAt: started && Number.isFinite(started.getTime()) ? started.toISOString() : null,
    })
  }
  return out.sort((a, b) => a.slot - b.slot)
}

// HZ-670: farmd's cleanup-tick count of defunct processes by parent pid.
// Only the named fields are read; null when farmd sent none (cleanup off, no
// tick yet, farmd down) or any field is malformed.
const MAX_ZOMBIE_PARENTS = 20
function zombiesOf(raw) {
  if (!raw || typeof raw !== 'object') return null
  const count = finite(raw.count)
  if (count == null || !Array.isArray(raw.parents) || typeof raw.at !== 'string') return null
  const parents = []
  for (const p of raw.parents.slice(0, MAX_ZOMBIE_PARENTS)) {
    if (!p || !Number.isInteger(p.ppid) || finite(p.count) == null) return null
    parents.push({ ppid: p.ppid, count: p.count })
  }
  return { count, parents, at: raw.at }
}

// HZ-1057: farmd's count of stored failed Agent-screen turns by cause code
// (farm/project_agent_inbox.py CAUSES). An allowlist: only these codes, each
// a non-negative integer, are copied; null when farmd sent nothing usable.
// agent-turn-causes-parity.test.mjs keeps this list in step with the farm's.
export const AGENT_TURN_CAUSES = Object.freeze(['agent_not_running', 'snapshot_timeout', 'model_error', 'invalid_reply', 'no_reply'])
export function agentTurnCausesOf(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const out = {}
  for (const code of AGENT_TURN_CAUSES) {
    const n = Object.hasOwn(raw, code) ? raw[code] : undefined
    if (!Number.isInteger(n) || n < 0) return null
    out[code] = n
  }
  return out
}

// HZ-1058: the project agent's reply counts, from farmd's `agent_replies`
// (farm/agent_reply_stats.py). Counts and fixed codes only, never reply text.
// Null when farmd sent none (no turn yet, farmd down) or a count is malformed;
// a malformed event row is dropped on its own.
const AGENT_REPLY_CHANNELS = new Set(['web', 'whatsapp'])
const AGENT_REPLY_WHYS = new Set(['empty', 'not_json', 'reply_missing'])
const AGENT_REPLY_OUTCOMES = new Set(['retry_valid', 'turn_failed'])
const MAX_AGENT_REPLY_EVENTS = 5
const countOf = (v) => (Number.isInteger(v) && v >= 0 ? v : null)
function agentRepliesOf(raw) {
  if (!raw || typeof raw !== 'object') return null
  const counts = [raw.count, raw.window_days, raw.turns?.web, raw.turns?.whatsapp, raw.invalid, raw.failed].map(countOf)
  if (counts.includes(null) || typeof raw.updated_at !== 'string') return null
  if (raw.last_at !== null && typeof raw.last_at !== 'string') return null
  const [count, windowDays, web, whatsapp, invalid, failed] = counts
  const events = []
  for (const e of Array.isArray(raw.events) ? raw.events.slice(0, MAX_AGENT_REPLY_EVENTS) : []) {
    if (!e || typeof e.at !== 'string' || !AGENT_REPLY_CHANNELS.has(e.channel) || !AGENT_REPLY_WHYS.has(e.why)) continue
    if (!AGENT_REPLY_OUTCOMES.has(e.outcome) || (e.retry_why !== null && !AGENT_REPLY_WHYS.has(e.retry_why))) continue
    events.push({
      at: e.at,
      project: typeof e.project === 'string' ? e.project : null,
      channel: e.channel,
      why: e.why,
      retryWhy: e.retry_why,
      outcome: e.outcome,
    })
  }
  return { count, lastAt: raw.last_at, updatedAt: raw.updated_at, windowDays, turns: { web, whatsapp }, invalid, failed, events }
}

const isoOfSql = (sql) => {
  const ms = typeof sql === 'string' ? msOf(sql) : NaN
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

// ---- one collection ----

export const defaultDeps = {
  readFile: (path) => fs.readFile(path, 'utf8'),
  statfs: (path) => fs.statfs(path),
  execProbe,
  farmFetch: (path, body, opts) => farmFetch(path, body, opts),
  farmConfigured: () => Boolean(FARM_URL),
  vcpus: () => os.availableParallelism(),
  uptime: () => os.uptime(),
  now: () => Date.now(),
  activeRuns: () => store.listActiveRunsWithState(),
  liveDeploysSince: (sinceSql) => store.listLiveDeploysSince(sinceSql),
  serverBootedAt: () => store.BOOTED_AT,
  deployTargets: () => listTargets(),
  // HZ-802: open items at an agent step with nothing running, and why.
  notDispatchedItems: () => store.notDispatchedItems(),
  // HZ-969: each project's design sub-step, and the last design rounds.
  designProjects: () => designProjectsOf(store.listProjects({ checks: false })),
  designRounds: () => recentDesignRounds(DESIGN_ROUNDS_LIMIT),
  // HZ-1021: the server's own features, from its startup detection.
  serverFeatures: () => serverStates(),
  // HZ-1023: the default provider the server's env asked for at boot.
  serverDefaultProvider: () => DEFAULT_PROVIDER_RESOLUTION,
  // HZ-1046: the usage limits active now, by model id, and each model's last finished step.
  modelLimits: () => store.activeModelLimits(Date.now()),
  lastRunByModel: () => store.lastRunByModel(),
  // HZ-1084: each repo's latest daily full run.
  fullSuiteRuns: () => store.latestFullSuiteRuns(),
  // HZ-1074: each connected repo's main check (mainHealth.js).
  mainBranches: () => mainStates(),
}

// ---- HZ-969: design steps ----

const DESIGN_ROUNDS_LIMIT = 10
const MAX_APPLIES = 20
const DESIGN_CHOSEN = new Set(['studio', 'claude', 'html', 'invalid', 'waterfall'])
const DESIGN_TOOLS = new Set(['studio', 'claude', 'html'])
const PROBE_STATES = new Set(['none', 'passed', 'failed', 'unreadable'])
const PROJECT_DESIGN = new Set(['on', 'off', 'unknown'])
// HZ-1046: the Studio liveness states, from the one list of their words.
const STUDIO_STATES = new Set(Object.keys(STUDIO_LIVENESS_TEXT))

// A test hook's farmd /farm/design reading, used only with no FARM_URL (the
// screenshot server has no farm). Null otherwise.
let designReadingForTest = null
export function setDesignReadingForTest(raw) {
  designReadingForTest = raw && typeof raw === 'object' ? raw : null
}

// Each project's design sub-step from its steps.json, through the same loader
// intake snapshots with. Read-only. A project with its definitions switch off
// never snapshots one, so it reads off; a file that can't load reads unknown.
export function designProjectsOf(projects, load = loadSubsteps) {
  return (Array.isArray(projects) ? projects : [])
    .filter((p) => p && typeof p.name === 'string' && !p.unlinked)
    .map((p) => {
      const slug = slugify(p.name)
      const file = slug && existsSync(path.join(PROJECTS_DIR, slug, 'steps.json')) ? `farm/projects/${slug}/steps.json` : null
      const row = { name: p.name, file, definitions: p.definitionsEnabled ? 'on' : 'off', design: 'off', label: null, repos: [], labels: [], paths: [] }
      let loaded
      try {
        loaded = load(p.name)
      } catch {
        return { ...row, design: 'unknown' }
      }
      if (!loaded || !Array.isArray(loaded.substeps) || loaded.errors?.length) return { ...row, design: 'unknown' }
      const entry = loaded.substeps.find((s) => s.output === DESIGN_OUTPUT)
      if (!entry || !p.definitionsEnabled) return row
      const { repos = [], labels = [], paths = [] } = entry.applies || {}
      return { ...row, design: 'on', label: entry.label, repos, labels, paths }
    })
}

// farm/design_backend.py's LABEL_* — a probe's own reason may name an org or
// an account, so a round's text that carries one is replaced by its label.
const PROBE_LABELS = [
  [/authoriz/i, 'needs `/design-login`'],
  [/visible to your whole org|create_project/i, "needs an org-visibility confirmation a headless run can't give"],
  [/ANTHROPIC_API_KEY/, "`ANTHROPIC_API_KEY` is set; Claude Design runs only on the farm's Claude login"],
]
const PROBE_LABEL_OTHER = 'failed for another reason; see the probe file on the box'
const probeWhy = (label) => `The Claude Design probe failed: ${label}`
const PROBE_WHYS = new Set([...PROBE_LABELS.map(([, label]) => label), PROBE_LABEL_OTHER].map(probeWhy))
const EMAIL_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g
const TOKEN_RE = /\b(?:sk-[\w-]{8,}|[\w-]{32,})/g

// A round's why, safe to show: probe text becomes its fixed label; anything
// else has secrets, tokens and emails stripped, on one capped line.
export function designWhy(text) {
  if (typeof text !== 'string' || !text.trim()) return null
  if (PROBE_WHYS.has(text)) return text
  if (/claude design probe failed|visible to your whole org/i.test(text)) {
    return probeWhy(PROBE_LABELS.find(([re]) => re.test(text))?.[1] ?? PROBE_LABEL_OTHER)
  }
  return redact(text.replace(EMAIL_RE, '[email]').replace(TOKEN_RE, '[redacted]'))
}

// ---- HZ-1021: features ----

export const REASON_FARMD_SILENT = 'farmd did not answer'

// The snapshot's `features`: one row per registry entry. A farmd feature takes
// only its state and reason from farmd's /farm/features, by id; with no usable
// body (farmd down, no FARM_URL, an error, a body with no features array) each
// reads off. A server feature takes its state from the server's own detection.
export function featuresOf(farmRaw, serverRaw, manifest = FEATURES) {
  const farmRows = farmRaw && typeof farmRaw === 'object' && farmRaw.error == null && Array.isArray(farmRaw.features) ? farmRaw.features : null
  const farmById = new Map()
  for (const row of farmRows || []) {
    if (row && typeof row.id === 'string' && !farmById.has(row.id)) farmById.set(row.id, row)
  }
  const server = serverRaw && typeof serverRaw === 'object' ? serverRaw : {}
  const states = {}
  for (const f of manifest) {
    if (f.process === 'farmd') {
      if (!farmRows) states[f.id] = { state: STATE_OFF, reason: REASON_FARMD_SILENT }
      else if (farmById.has(f.id)) states[f.id] = farmById.get(f.id)
    } else if (Object.hasOwn(server, f.id)) {
      states[f.id] = server[f.id]
    }
  }
  return toRows(manifest, states)
}

// ---- HZ-1023: default provider ----

const MAX_PROVIDER_NOTES = 3

// A {provider, reason, requested} resolution, checked field by field, or null:
// farmd down, an older farmd with no default_provider key, or a malformed one.
// Only declared provider names and the four reason ids pass, so nothing farmd
// sends is ever echoed.
export function defaultProviderOf(raw) {
  if (!raw || typeof raw !== 'object') return null
  const names = providerNames()
  const known = (v) => typeof v === 'string' && names.includes(v)
  if (!known(raw.provider) || !DEFAULT_PROVIDER_REASONS.includes(raw.reason)) return null
  return { provider: raw.provider, reason: raw.reason, requested: known(raw.requested) ? raw.requested : null }
}

// ---- HZ-1056: the project agent's code ----

// farmd's agent states (farm/agent_version.py's STATE_*).
export const AGENT_STATES = Object.freeze(['current', 'draining', 'not_running'])
const COMMIT_SHAPE = /^[0-9a-f]{7,40}$/
const commitOf = (v) => (typeof v === 'string' && COMMIT_SHAPE.test(v) ? v : null)

// One agent process's code, field by field: `commit` is the effective commit
// — the deployed one once farmd confirmed the process's code is unchanged.
// `match` is re-checked here, so it is never true for a draining process or
// unequal commits. Its pid never reaches the snapshot.
function agentProcessOf(raw) {
  if (!raw || typeof raw !== 'object' || !AGENT_STATES.includes(raw.state)) return null
  const commit = commitOf(raw.commit)
  const deployedCommit = commitOf(raw.deployed_commit)
  return {
    state: raw.state,
    commit,
    startedCommit: commitOf(raw.started_commit),
    deployedCommit,
    match: raw.match === true && raw.state === 'current' && commit !== null && commit === deployedCommit,
  }
}

// The agent block of farmd's /farm/status, or null: farmd down, or older
// than HZ-1056. It is the web project agent; `whatsapp` is the WhatsApp
// concierge's own process (HZ-1055), null when WhatsApp is off.
export function agentOf(raw) {
  const web = agentProcessOf(raw)
  if (!web) return null
  return {
    ...web,
    whatsapp: agentProcessOf(raw.whatsapp),
    drainStartedAt: typeof raw.drain_started_at === 'string' ? raw.drain_started_at.slice(0, 40) : null,
    drainLimitS: Number.isInteger(raw.drain_limit_s) && raw.drain_limit_s >= 0 ? raw.drain_limit_s : null,
  }
}

// The server's resolution with Muse's on/off taken from farmd, the box that
// detects it: farmd's /farm/features rows, then farmd's own fresh answer on
// top. With nothing from farmd, the boot resolution stands.
export function serverDefaultProviderOf(boot, farmd, featuresRaw) {
  const server = defaultProviderOf(boot)
  if (server?.reason !== REASON_APPLIED) return server
  const states = Object.create(null)
  const rows = featuresRaw && typeof featuresRaw === 'object' && featuresRaw.error == null && Array.isArray(featuresRaw.features) ? featuresRaw.features : []
  for (const row of rows) {
    if (row && typeof row.id === 'string' && (row.state === 'on' || row.state === 'off')) states[row.id] = row.state
  }
  if (farmd?.reason === REASON_PROVIDER_OFF && farmd.requested) states[farmd.requested] = 'off'
  if (farmd?.reason === REASON_APPLIED) states[farmd.provider] = 'on'
  return resolveDefaultProvider({ [DEFAULT_PROVIDER_ENV]: server.requested }, states)
}

// The snapshot's `provider.notes`: farmd's note, the server's note (one note
// when both say the same) and a mismatch warning when both answered and
// resolve different providers. At most three, never an env value.
export function providerNotesOf(farmd, server) {
  const notes = []
  const add = (note) => {
    if (note && !notes.includes(note)) notes.push(note)
  }
  const same = farmd && server && farmd.provider === server.provider && farmd.reason === server.reason && farmd.requested === server.requested
  if (same) {
    add(defaultProviderNote(farmd, 'Farmd and server'))
  } else {
    add(defaultProviderNote(farmd, 'Farmd'))
    add(defaultProviderNote(server, 'Server'))
  }
  if (farmd && server) add(defaultProviderMismatchNote(farmd, server))
  return notes.slice(0, MAX_PROVIDER_NOTES)
}

const pick = (set, v) => (typeof v === 'string' && set.has(v) ? v : null)
// HZ-1033: farmd's skipped tools as [{ tool, code }], known codes only, each
// tool its code's own; farmd's reason text is dropped (the page shows
// designCanvas.js SKIP_TEXT for a code).
const skipsFrom = (list) => skipsOf(Array.isArray(list) ? list.map((s) => s?.code) : []).map(({ tool, code }) => ({ tool, code }))
// HZ-1046: farmd's every-tool availability, in waterfall order, one row per
// known tool; a code is kept only when it is a SKIP_TEXT code for that tool.
// Null when farmd sent no list (an older farmd).
function toolsOf(list) {
  if (!Array.isArray(list)) return null
  return DESIGN_WATERFALL.map((tool) => list.find((t) => t?.tool === tool))
    .filter(Boolean)
    .map((t) => ({
      tool: t.tool,
      available: typeof t.available === 'boolean' ? t.available : null,
      code: typeof t.code === 'string' && Object.hasOwn(SKIP_TEXT, t.code) && SKIP_TEXT[t.code].tool === t.tool ? t.code : null,
    }))
}
// Only an ISO time passes for checkedAt, cut to 40 characters.
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/
const studioOf = (raw) =>
  raw && typeof raw === 'object' ? { state: pick(STUDIO_STATES, raw.state), checkedAt: typeof raw.checkedAt === 'string' && ISO_RE.test(raw.checkedAt) ? str(raw.checkedAt, 40) : null } : null
const strList = (list) => (Array.isArray(list) ? list.filter((v) => typeof v === 'string').slice(0, MAX_APPLIES).map((v) => v.slice(0, 200)) : [])

// The snapshot's `design`: farmd's /farm/design reading (null when farmd is
// down or answered an error), the projects and the rounds (null when their
// read failed). Each part goes unknown on its own; none feeds deriveHealth.
export function designOf(raw, projects, rounds) {
  const ok = raw && typeof raw === 'object' && !Array.isArray(raw) && raw.error == null && typeof raw.chosen === 'string'
  const probe = ok && raw.probe && typeof raw.probe === 'object' ? raw.probe : {}
  return {
    status: ok ? 'ok' : 'unknown',
    chosen: ok ? pick(DESIGN_CHOSEN, raw.chosen) : null,
    tool: ok ? pick(DESIGN_TOOLS, raw.tool) : null,
    fallbackFrom: ok ? pick(DESIGN_TOOLS, raw.fallbackFrom) : null,
    skipped: ok ? skipsFrom(raw.skipped) : [],
    reason: ok ? str(raw.reason) : null,
    htmlReady: ok && typeof raw.htmlReady === 'boolean' ? raw.htmlReady : null,
    htmlReason: ok ? str(raw.htmlReason) : null,
    probe: {
      state: pick(PROBE_STATES, probe.state),
      checkedAt: str(probe.checkedAt, 40),
      label: str(probe.label),
      fresh: typeof probe.fresh === 'boolean' ? probe.fresh : null,
    },
    maxAgeS: ok ? finite(raw.maxAgeS) : null,
    tools: ok ? toolsOf(raw.tools) : null,
    studio: ok ? studioOf(raw.studio) : null,
    projectsStatus: Array.isArray(projects) ? 'ok' : 'unknown',
    projects: (Array.isArray(projects) ? projects : []).map((p) => ({
      name: str(p?.name, 100),
      file: str(p?.file, 200),
      definitions: p?.definitions === 'on' ? 'on' : 'off',
      design: pick(PROJECT_DESIGN, p?.design) ?? 'unknown',
      label: str(p?.label, 100),
      repos: strList(p?.repos),
      labels: strList(p?.labels),
      paths: strList(p?.paths),
    })),
    roundsStatus: Array.isArray(rounds) ? 'ok' : 'unknown',
    rounds: (Array.isArray(rounds) ? rounds : []).map((r) => ({
      itemId: str(r?.itemId, 40),
      round: Number.isInteger(r?.round) ? r.round : null,
      kind: typeof r?.kind === 'string' && ROUND_KINDS.includes(r.kind) ? r.kind : null,
      tool: pick(DESIGN_TOOLS, r?.tool),
      fallbackFrom: pick(DESIGN_TOOLS, r?.fallbackFrom),
      skipped: skipsOf(r?.skipped).map((s) => s.code),
      why: designWhy(r?.why),
      at: str(r?.at, 40),
    })),
  }
}

// A dep that may be missing (older test deps) or throw: null, never a throw.
function readDep(fn) {
  try {
    return typeof fn === 'function' ? (fn() ?? null) : null
  } catch {
    return null
  }
}

const settle = (promise) => Promise.resolve().then(() => promise).then((v) => v, () => null)

export async function collectOnce(deps = defaultDeps) {
  const now = deps.now()
  let targets = []
  try {
    targets = deps.deployTargets()
  } catch {
    // A deploy_target read that fails still leaves the box units to check.
  }
  const units = buildServiceRows(targets)
  const [loadText, memText, machineText, disk, probe, loadStateProbe, farmRaw, designRaw, featuresRaw, providersRaw] = await Promise.all([
    settle(deps.readFile('/proc/loadavg')),
    settle(deps.readFile('/proc/meminfo')),
    settle(deps.readFile('/sys/class/dmi/id/product_name')),
    settle(deps.statfs('/')),
    settle(deps.execProbe('systemctl', ['is-active', ...units.map((u) => u.unit)], SYSTEMCTL_TIMEOUT_MS)),
    settle(deps.execProbe('systemctl', ['show', '--property=LoadState', '--value', ...units.map((u) => u.unit)], SYSTEMCTL_TIMEOUT_MS)),
    deps.farmConfigured() ? settle(deps.farmFetch('/farm/status', undefined, { timeoutMs: FARM_STATUS_TIMEOUT_MS })) : null,
    deps.farmConfigured() ? settle(deps.farmFetch('/farm/design', undefined, { timeoutMs: FARM_STATUS_TIMEOUT_MS })) : designReadingForTest,
    deps.farmConfigured() ? settle(deps.farmFetch('/farm/features', undefined, { timeoutMs: FARM_STATUS_TIMEOUT_MS })) : null,
    deps.farmConfigured() ? settle(deps.farmFetch('/farm/providers', undefined, { timeoutMs: FARM_STATUS_TIMEOUT_MS })) : null,
  ])

  const load = parseLoadavg(loadText)
  const mem = parseMeminfo(memText)
  const diskTotal = disk ? finite(disk.blocks * disk.bsize) : null
  const diskFree = disk ? finite(disk.bfree * disk.bsize) : null
  const diskAvail = disk ? finite(disk.bavail * disk.bsize) : null
  // df's Use%: used over what a non-root user could fill.
  const diskUsed = diskTotal != null && diskFree != null ? diskTotal - diskFree : null
  const machine = typeof machineText === 'string' ? machineText.trim() : ''
  const box = {
    load,
    vcpus: finite(deps.vcpus()),
    machine: /^[\w.-]{1,40}$/.test(machine) ? machine : null,
    memTotalBytes: mem.memTotal,
    memAvailableBytes: mem.memAvailable,
    memAvailablePct: round1(pct(mem.memAvailable, mem.memTotal)),
    diskTotalBytes: diskTotal,
    diskAvailBytes: diskAvail,
    diskUsedPct: round1(diskUsed != null && diskAvail != null ? pct(diskUsed, diskUsed + diskAvail) : null),
    swapTotalBytes: mem.swapTotal,
    swapUsedPct: round1(mem.swapTotal > 0 ? pct(mem.swapTotal - mem.swapFree, mem.swapTotal) : mem.swapTotal === 0 ? 0 : null),
    uptimeS: finite(deps.uptime()),
  }

  const farm = farmStatusOf(farmRaw)
  // horizon-farm is a Type=oneshot launcher that starts farmd in tmux, so its
  // systemd state says nothing about farmd: that row follows /farm/status.
  // HZ-1046: a unit systemd has never heard of reads not installed, not down.
  const missing = loadStateProbe?.timedOut ? new Set() : parseLoadState(loadStateProbe?.stdout, units)
  const services = parseIsActive(probe?.stdout, units).map((s) => {
    if (s.unit === 'horizon-farm') return { ...s, state: farm.status, up: farm.status === 'running', installed: true }
    if (missing.has(s.unit)) return { ...s, state: 'not-installed', up: false, installed: false }
    return { ...s, installed: true }
  })
  const checksRaw = farmRaw?.checks || {}
  const capacity = {
    agents: slot(farmRaw?.agents),
    express: slot(farmRaw?.express),
    pm: slot(farmRaw?.pm_agents),
    checks: slot(checksRaw),
  }

  // Running and waiting rows: Horizon's active runs with the farm's cached
  // queued/running state, plus runs farmd lists as waiting for a capacity slot.
  const checkWaiters = Array.isArray(checksRaw.waiting) ? checksRaw.waiting : []
  const checkWaitByRun = new Map()
  for (const w of checkWaiters) {
    if (w && w.run_id != null) checkWaitByRun.set(String(w.run_id), { waited: finite(w.waited_s), caller: w.caller, reason: w.reason })
  }
  const running = []
  const waiting = []
  const activeRuns = deps.activeRuns() || []
  for (const run of activeRuns) {
    const row = {
      itemId: run.item_id,
      step: STEPS[run.step_index]?.label || null,
      slot: slotOfStep(run.step_index),
      startedAt: isoOfSql(run.started_at),
    }
    const runId = String(run.id)
    if (checkWaitByRun.has(runId)) {
      const { waited, caller, reason } = checkWaitByRun.get(runId)
      // HZ-574: an agent step's own checks run inside its agent session, so
      // while it waits for a capacity slot it still holds its agent slot. A
      // pre-merge or conflict-resolver check runs elsewhere and holds none.
      const holdsAgentSlot = row.slot === 'agent' && (caller == null || caller === 'step_agent')
      waiting.push({
        ...row,
        slot: 'check',
        lane: row.slot,
        holdsAgentSlot,
        // HZ-592: what the wait is for, from farmd's WAIT_PURPOSES.
        reason,
        startedAt: waited != null ? new Date(now - waited * 1000).toISOString() : row.startedAt,
      })
    } else if (run.state === 'queued') {
      waiting.push(row)
    } else {
      running.push(row)
    }
  }
  // HZ-585: a pre-merge run at Accept has no step run of its own, so its
  // check-slot wait matches no row above; list it here. One whose run_id did
  // match a row above is already listed.
  const activeIds = new Set(activeRuns.map((run) => String(run.id)))
  for (const w of checkWaiters) {
    if (!w || w.caller !== 'premerge' || (w.run_id != null && activeIds.has(String(w.run_id)))) continue
    const waited = finite(w.waited_s)
    waiting.push({
      itemId: typeof w.item_id === 'string' ? w.item_id : null,
      step: 'Pre-merge checks',
      slot: 'check',
      lane: null,
      holdsAgentSlot: false,
      reason: w.reason,
      startedAt: waited != null ? new Date(now - waited * 1000).toISOString() : null,
    })
  }
  const waitingCount = waiting.length
  const agentsWaiting = waiting.filter((w) => w.slot === 'agent').length
  const pmWaiting = waiting.filter((w) => w.slot === 'pm').length
  const checksWaiting = Math.max(checkWaiters.length, waiting.filter((w) => w.slot === 'check').length)
  capacity.agents.waiting = agentsWaiting
  capacity.pm.waiting = pmWaiting
  capacity.checks.waiting = checksWaiting
  // HZ-1078: check rounds that ran with no slot after the wait ceiling, last
  // 24 h. A tile warning only, so deriveHealth never reads it.
  capacity.checks.unthrottled24h = finite(checksRaw.unthrottled_24h)
  const checkHolders = checkHoldersOf(checksRaw.holders)
  const zombies = zombiesOf(farmRaw?.zombies)
  const agentTurnCauses = agentTurnCausesOf(farmRaw?.agent_turn_causes)
  // HZ-1058: advisory only, so it never reaches deriveHealth below.
  const agentReplies = agentRepliesOf(farmRaw?.agent_replies)

  // Recent: deploys that went live, farm (re)starts and this server's own boot, last 24 h.
  const sinceMs = now - RECENT_WINDOW_MS
  const recent = []
  for (const d of deps.liveDeploysSince(sqlTime(sinceMs)) || []) {
    recent.push({ kind: 'deploy', target: d.target, tag: d.tag, at: isoOfSql(d.live_at) })
  }
  if (farm.since && Date.parse(farm.since) >= sinceMs) recent.push({ kind: 'farm_restart', target: null, tag: null, at: farm.since })
  const booted = deps.serverBootedAt()
  if (booted && Date.parse(booted) >= sinceMs) recent.push({ kind: 'server_restart', target: null, tag: null, at: booted })
  recent.sort((a, b) => Date.parse(b.at || 0) - Date.parse(a.at || 0))
  // A held item is a normal state, so deriveHealth never reads this list.
  let notDispatched = []
  try {
    notDispatched = typeof deps.notDispatchedItems === 'function' ? deps.notDispatchedItems() || [] : []
  } catch {
    // A failed read leaves the rest of the snapshot intact.
  }

  const farmDefault = defaultProviderOf(farmRaw?.default_provider)
  const provider = { notes: providerNotesOf(farmDefault, serverDefaultProviderOf(readDep(deps.serverDefaultProvider), farmDefault, featuresRaw)) }

  const mainBranches = readDep(deps.mainBranches) || []
  const health = deriveHealth({
    farm,
    services,
    capacity,
    waitingCount,
    box: { load1: load?.[0], vcpus: box.vcpus, memAvailablePct: box.memAvailablePct, diskUsedPct: box.diskUsedPct },
    provider,
    mainBranches,
  })

  return {
    ...health,
    collectedAt: new Date(now).toISOString(),
    farm,
    capacity,
    waitingCount,
    running,
    waiting,
    checkHolders,
    zombies,
    agentTurnCauses,
    agentReplies,
    box,
    services,
    recent,
    notDispatched,
    design: designOf(designRaw, readDep(deps.designProjects), readDep(deps.designRounds)),
    features: featuresOf(featuresRaw, readDep(deps.serverFeatures)),
    provider,
    // HZ-1046: advisory only, so it never reaches deriveHealth above.
    models: modelsOf(providersRaw, { limits: readDep(deps.modelLimits), lastRun: readDep(deps.lastRunByModel), nowMs: now }),
    // HZ-1056: advisory, like models; deriveHealth never reads it.
    agent: agentOf(farmRaw?.agent),
    // HZ-1084: advisory too; a red full run never turns the farm red.
    fullSuiteRuns: readDep(deps.fullSuiteRuns) || [],
    mainBranches,
  }
}

// ---- what the browser may see ----

const str = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : null)
const num = (v) => finite(v)
const pubSlot = (s) => ({ busy: num(s?.busy) ?? 0, limit: num(s?.limit) ?? 0, waiting: num(s?.waiting) ?? 0 })
const pubRow = (r) => ({
  itemId: str(r?.itemId, 40),
  step: str(r?.step),
  slot: str(r?.slot, 20),
  startedAt: str(r?.startedAt, 40),
  holdsAgentSlot: r?.holdsAgentSlot === true,
  reason: str(r?.reason),
})
const pubHolder = (h) => ({
  slot: Number.isInteger(h?.slot) ? h.slot : null,
  itemId: str(h?.itemId, 40),
  runId: str(h?.runId, 40),
  caller: str(h?.caller, 40),
  label: str(h?.label, 60),
  startedAt: str(h?.startedAt, 40),
})

// The snapshot's design block, through designOf again: named keys only.
const pubDesign = (d) =>
  designOf(d?.status === 'ok' ? d : null, d?.projectsStatus === 'ok' ? d.projects : null, d?.roundsStatus === 'ok' ? d.rounds : null)

// The snapshot's feature rows: named keys only, each capped. Only manifest
// fields and a state and reason ever reach here, never a switch's value.
const FEATURE_OFF_STATES = new Set(['hidden', 'fallback', 'message'])
const pubFeatures = (rows) =>
  (Array.isArray(rows) ? rows : []).map((f) => ({
    id: str(f?.id, 60),
    name: str(f?.name, 100),
    process: str(f?.process, 20),
    state: f?.state === STATE_ON ? STATE_ON : STATE_OFF,
    reason: str(f?.reason) || '',
    switch: str(f?.switch, 60),
    home: str(f?.home, 60),
    offState: pick(FEATURE_OFF_STATES, f?.offState),
    whenOff: str(f?.whenOff),
  }))

const pubAgentReplies = (a) => ({
  count: num(a.count) ?? 0,
  lastAt: str(a.lastAt, 40),
  updatedAt: str(a.updatedAt, 40),
  windowDays: num(a.windowDays) ?? 0,
  turns: { web: num(a.turns?.web) ?? 0, whatsapp: num(a.turns?.whatsapp) ?? 0 },
  invalid: num(a.invalid) ?? 0,
  failed: num(a.failed) ?? 0,
  events: (a.events || []).slice(0, MAX_AGENT_REPLY_EVENTS).map((e) => ({
    at: str(e?.at, 40),
    project: str(e?.project, 100),
    channel: pick(AGENT_REPLY_CHANNELS, e?.channel),
    why: pick(AGENT_REPLY_WHYS, e?.why),
    retryWhy: pick(AGENT_REPLY_WHYS, e?.retryWhy),
    outcome: pick(AGENT_REPLY_OUTCOMES, e?.outcome),
  })),
})

// The snapshot's agent block, through agentOf's checks again.
const pubAgentProcess = (a) =>
  a && typeof a === 'object' && AGENT_STATES.includes(a.state)
    ? {
        state: a.state,
        commit: commitOf(a.commit),
        startedCommit: commitOf(a.startedCommit),
        deployedCommit: commitOf(a.deployedCommit),
        match: a.match === true && a.state === 'current' && commitOf(a.commit) !== null && a.commit === a.deployedCommit,
      }
    : null

const pubAgent = (a) => {
  const web = pubAgentProcess(a)
  return web && { ...web, whatsapp: pubAgentProcess(a.whatsapp), drainStartedAt: str(a.drainStartedAt, 40), drainLimitS: num(a.drainLimitS) }
}

// HZ-1084: named keys only. Shas, subjects and suite names, never output.
const MAX_FULL_SUITE_MERGES = 50
const pubFullSuiteRun = (r) => ({
  repo: str(r?.repo, 120),
  outcome: ['pass', 'fail', 'error'].includes(r?.outcome) ? r.outcome : null,
  mainSha: str(r?.mainSha, 40),
  finishedAt: isoOfSql(r?.finishedAt),
  failedSuites: (Array.isArray(r?.failedSuites) ? r.failedSuites : []).map((v) => str(v, 60)).filter(Boolean),
  lastGreen: r?.lastGreen ? { mainSha: str(r.lastGreen.mainSha, 40), finishedAt: isoOfSql(r.lastGreen.finishedAt) } : null,
  mergesSinceGreen: (Array.isArray(r?.mergesSinceGreen) ? r.mergesSinceGreen : [])
    .slice(0, MAX_FULL_SUITE_MERGES)
    .map((m) => ({ sha: str(m?.sha, 40), subject: str(m?.subject, 200) })),
})

const MAIN_BRANCH_STATES = new Set(['green', 'red', 'error', 'unchecked'])
const pubMainBranch = (m) => ({
  repo: str(m?.repo, 120),
  state: MAIN_BRANCH_STATES.has(m?.state) ? m.state : 'unchecked',
  sha: str(m?.sha, 40),
  commitUrl: str(m?.commitUrl, 300),
  reason: str(m?.reason, 40),
  detail: str(m?.detail, 300),
  failingTests: (Array.isArray(m?.failingTests) ? m.failingTests : []).slice(0, 20).map((t) => str(t, 300)).filter(Boolean),
  failingCheck: str(m?.failingCheck, 300),
  checkedAt: str(m?.checkedAt, 40),
  checking: m?.checking ? { sha: str(m.checking.sha, 40), startedAt: str(m.checking.startedAt, 40) } : null,
  held: num(m?.held) ?? 0,
  released: m?.released === true,
})

export function toPublic(snapshot) {
  const s = snapshot || {}
  const box = s.box || {}
  const capacity = s.capacity || {}
  return {
    state: ['green', 'amber', 'red'].includes(s.state) ? s.state : 'red',
    reason: str(s.reason) || '',
    collectedAt: str(s.collectedAt, 40),
    farm: { status: str(s.farm?.status, 20), since: str(s.farm?.since, 40) },
    capacity: {
      agents: pubSlot(capacity.agents),
      express: pubSlot(capacity.express),
      pm: pubSlot(capacity.pm),
      checks: { ...pubSlot(capacity.checks), unthrottled24h: num(capacity.checks?.unthrottled24h) },
    },
    waitingCount: num(s.waitingCount) ?? 0,
    running: (s.running || []).map(pubRow),
    waiting: (s.waiting || []).map(pubRow),
    checkHolders: (s.checkHolders || []).map(pubHolder),
    zombies: s.zombies
      ? {
          count: num(s.zombies.count) ?? 0,
          parents: (s.zombies.parents || []).slice(0, MAX_ZOMBIE_PARENTS).map((p) => ({ ppid: num(p?.ppid), count: num(p?.count) })),
          at: str(s.zombies.at, 40),
        }
      : null,
    agentTurnCauses: agentTurnCausesOf(s.agentTurnCauses),
    // HZ-1058: named keys only, through agentRepliesOf's checks again.
    agentReplies: s.agentReplies ? pubAgentReplies(s.agentReplies) : null,
    box: {
      load: Array.isArray(box.load) ? box.load.slice(0, 3).map(num) : null,
      vcpus: num(box.vcpus),
      machine: str(box.machine, 40),
      memTotalBytes: num(box.memTotalBytes),
      memAvailableBytes: num(box.memAvailableBytes),
      memAvailablePct: num(box.memAvailablePct),
      diskTotalBytes: num(box.diskTotalBytes),
      diskAvailBytes: num(box.diskAvailBytes),
      diskUsedPct: num(box.diskUsedPct),
      swapTotalBytes: num(box.swapTotalBytes),
      swapUsedPct: num(box.swapUsedPct),
      uptimeS: num(box.uptimeS),
    },
    services: (s.services || []).map((v) => ({
      name: str(v?.name, 60),
      unit: str(v?.unit, 60),
      detail: str(v?.detail, 40),
      state: str(v?.state, 20),
      up: v?.up === true,
      installed: v?.installed !== false,
    })),
    recent: (s.recent || []).map((e) => ({ kind: str(e?.kind, 20), target: str(e?.target, 60), tag: str(e?.tag, 80), at: str(e?.at, 40) })),
    notDispatched: (s.notDispatched || []).map((n) => ({
      itemId: str(n?.itemId, 40),
      title: str(n?.title),
      step: str(n?.step),
      kind: str(n?.kind, 40),
      message: str(n?.message, 300),
    })),
    design: pubDesign(s.design),
    features: pubFeatures(s.features),
    provider: {
      notes: (Array.isArray(s.provider?.notes) ? s.provider.notes : [])
        .slice(0, MAX_PROVIDER_NOTES)
        .map((n) => str(n, 300))
        .filter(Boolean),
    },
    models: pubModels(s.models),
    agent: pubAgent(s.agent),
    fullSuiteRuns: (Array.isArray(s.fullSuiteRuns) ? s.fullSuiteRuns : []).map(pubFullSuiteRun),
    // HZ-1074: one row per connected GitHub repo.
    mainBranches: (Array.isArray(s.mainBranches) ? s.mainBranches : []).map(pubMainBranch),
  }
}

// ---- the cache and its loop ----

let cached = null
// Set by startFarmHealth; null in tests that only build the app.
let loop = null

// The cached snapshot. Also the demand signal: an admin reading it keeps the
// background loop running (and wakes it when idle), but the read itself never
// collects — the next collection still happens on the loop's own timer.
export function getFarmHealth() {
  if (loop) loop.want()
  return cached
}

// The collection now running, if any: refreshFarmHealthForTest waits for it
// first, so an older result can never land after its fresh reading.
let inFlight = null
// Collects once and caches the result. Exported for tests, which pass deps.
export async function refreshFarmHealth(deps = defaultDeps) {
  const run = (async () => {
    cached = await collectOnce(deps)
    return cached
  })()
  inFlight = run
  try {
    return await run
  } finally {
    if (inFlight === run) inFlight = null
  }
}

// Test hooks only: waits for any collection the loop already has in flight,
// then collects once more and returns only after the fresh reading is cached.
export async function refreshFarmHealthForTest(deps = defaultDeps) {
  if (inFlight) await inFlight.catch(() => {})
  return refreshFarmHealth(deps)
}

// Arms the loop. It collects only while someone is looking: from the first
// read of the cache, every FARM_HEALTH_POLL_MS, until no read has come for
// idleMs. So a server nobody opens Farm health on never runs systemctl or
// asks farmd for anything (farm/tests/test_step_survives_restart.py holds a
// booted server to that). The next run is only scheduled once this one
// settles, so two collections never overlap.
export function startFarmHealth({ log, deps = defaultDeps, intervalMs = FARM_HEALTH_POLL_MS, idleMs = 60_000 } = {}) {
  let timer = null
  let running = false
  let stopped = false
  let wantedUntil = 0
  const tick = async () => {
    if (stopped || deps.now() > wantedUntil) {
      running = false
      return
    }
    try {
      await refreshFarmHealth(deps)
    } catch (err) {
      log?.warn(`Farm health collection failed: ${err.message}`)
    }
    if (stopped) return
    timer = setTimeout(tick, intervalMs)
    timer.unref?.()
  }
  const self = {
    want() {
      wantedUntil = deps.now() + idleMs
      if (running || stopped) return
      running = true
      // Deferred, so the read that woke the loop returns before any collection starts.
      timer = setTimeout(tick, 0)
      timer.unref?.()
    },
  }
  loop = self
  return () => {
    stopped = true
    clearTimeout(timer)
    if (loop === self) loop = null
  }
}
