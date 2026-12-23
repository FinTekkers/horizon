// HZ-563 metric 3 and guardrails 1-3: GET /api/admin/farm-health.
//   - a signed-in non-owner gets 404 not_found (HZ-660: owner is user.role,
//     and an ADMIN_EMAILS address alone grants nothing); an owner's API token
//     still gets in;
//   - an admin's body holds only allowlisted keys, at every depth, and a fake
//     secret planted in every host, service, farmd and deploy input is absent;
//   - the collector only runs `systemctl is-active …` and (HZ-1046)
//     `systemctl show --property=LoadState --value …` (no sudo) and GETs
//     farmd's /farm/status, (HZ-969) /farm/design, (HZ-1021) /farm/features
//     and (HZ-1046) /farm/providers with no body, and the route has no other
//     method;
//   - requests read the cache: they never collect;
//   - HZ-1046: a unit systemd has never heard of reads not installed and
//     never turns the page red; a broken or stopped installed unit still does.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loginFixtureUser } from './helpers/session.mjs'

process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), 'horizon-farm-health-endpoint-')), 'test.db')
for (const key of ['FARM_HOME', 'FARM_URL', 'ADMIN_EMAIL']) delete process.env[key]
process.env.ADMIN_EMAILS = 'listed-member@example.com'

const { buildApp } = await import('../src/app.js')
const auth = await import('../src/auth.js')
const config = await import('../src/config.js')
const store = await import('../src/store.js')
const { db } = await import('../src/db.js')
const farmHealth = await import('../src/farmHealth.js')
const { sqlTime } = await import('../src/sqlTime.js')

const SECRET = 'FAKE_SECRET_hz563'
const NOW = Date.parse('2026-10-23T10:00:00Z')

const routes = []
const app = buildApp({ logger: false, onRoute: (r) => routes.push(r) })
const admin = loginFixtureUser(auth, config, { email: config.ADMIN_EMAIL, name: 'Admin' })
const member = loginFixtureUser(auth, config, { email: 'listed-member@example.com', name: 'Member', role: 'member' })

db.prepare(
  "INSERT INTO deploy_batch (target, repo, status, window_closes_at, tag, live_at, failure) VALUES ('horizon', 'FinTekkers/horizon', 'done', ?, 'v2026.10.23-1', ?, ?)",
).run(sqlTime(NOW), sqlTime(NOW - 20 * 60 * 1000), `restart failed: token=${SECRET}`)

// HZ-595: the deploy targets the collector reads, as listTargets() returns them.
const TARGETS = [
  { key: 'horizon', service: 'horizon-server', healthUrl: 'http://127.0.0.1:3001/api/health', healthCheckType: 'json-health', extraServices: ['horizon-farm'] },
  { key: 'broker', service: 'fintekkers-broker', healthUrl: 'http://127.0.0.1:8085', healthCheckType: 'grpc-health' },
  { key: 'ui-service', service: 'fintekkers-ui', healthUrl: `https://www.fintekkers.org/${SECRET}`, healthCheckType: 'ssr-asset-check' },
  { key: 'market-data-inputs', service: '', healthUrl: 'https://github.com/FinTekkers/market-data-inputs', healthCheckType: 'deploy-log' },
]
const UNITS = farmHealth.buildServiceRows(TARGETS)

// HZ-969: farmd's /farm/design reading, with keys that must never reach the body.
const DESIGN_READING = {
  chosen: 'studio',
  tool: 'html',
  fallbackFrom: 'studio',
  reason: 'Meta Studio (`meta`) is not installed on this box',
  htmlReady: true,
  htmlReason: null,
  probe: { state: 'failed', checkedAt: '2026-10-23T09:00:00Z', label: 'needs `/design-login`', fresh: true, reason: SECRET, org: SECRET },
  maxAgeS: 604800,
  env: { FARM_DESIGN_BACKEND: SECRET },
  // HZ-1033: only each known code and its tool reach the body, never the reason.
  skipped: [
    { tool: 'claude', code: 'claude_probe_failed', reason: SECRET },
    { tool: 'claude', code: SECRET, reason: SECRET },
  ],
  // HZ-1046: every tool's availability; an unknown code or tool is dropped.
  tools: [
    { tool: 'claude', available: false, code: 'claude_probe_failed', reason: SECRET },
    { tool: 'studio', available: false, code: SECRET },
    { tool: 'html', available: true, code: null },
    { tool: SECRET, available: true, code: null },
  ],
  studio: { state: 'refused', checkedAt: SECRET, message: SECRET },
}

// HZ-1046: farmd's /farm/providers, with values that must never reach the body.
const PROVIDERS_READING = {
  chainSkip: false,
  env: { HORIZON_PROVIDERS_OFF: SECRET },
  providers: [
    { name: 'claude', state: 'on', reason: null, enforcesDenyRules: true, readsAddDirs: true, readsPluginDirs: true, path: SECRET },
    { name: 'muse', state: 'off', reason: `Muse is off: /opt/${SECRET}/muse not found`, enforcesDenyRules: false },
    { name: SECRET, state: 'off', reason: SECRET },
  ],
  modelFallback: ['claude:claude-opus-5-5', `claude:${SECRET}`, `${SECRET}:x`, 'muse:muse-spark-1.3'],
}

const calls = { exec: [], farm: [] }
const deps = {
  readFile: async (path) => {
    if (path === '/proc/loadavg') return `2.10 1.80 1.50 3/900 ${SECRET}\n`
    if (path === '/proc/meminfo') {
      return `MemTotal:       16000000 kB\nMemAvailable:    8000000 kB\nSwapTotal:       1000000 kB\nSwapFree:         900000 kB\n${SECRET}:  1 kB\n`
    }
    return `m7g.xlarge ${SECRET}`
  },
  statfs: async () => ({ bsize: 4096, blocks: 1000, bfree: 400, bavail: 380 }),
  execProbe: async (cmd, args, timeoutMs) => {
    calls.exec.push({ cmd, args, timeoutMs })
    // HZ-1046: systemctl show's real shape, a blank line between values.
    if (args[0] === 'show') return { code: 0, stdout: `${UNITS.map(() => 'loaded').join('\n\n')}\n`, timedOut: false }
    const lines = UNITS.map(() => 'active')
    return { code: 0, stdout: `${lines.join('\n')}\n${SECRET}\n`, timedOut: false }
  },
  farmFetch: async (path, body, opts) => {
    calls.farm.push({ path, body, opts })
    if (path === '/farm/design') return DESIGN_READING
    if (path === '/farm/providers') return PROVIDERS_READING
    return {
      status: 'running',
      since: new Date(NOW - 60 * 60 * 1000).toISOString(),
      error: `boom ${SECRET}`,
      sessions: [`horizon-run-1 ${SECRET}`],
      env: { GITHUB_TOKEN: SECRET },
      command: `claude --token ${SECRET}`,
      agents: { busy: 1, limit: 4, secret: SECRET },
      express: { busy: 0, limit: 1 },
      pm_agents: { busy: 0, limit: 1 },
      checks: {
        busy: 2,
        limit: 2,
        waiting: [{ pid: 4242, run_id: '7', item_id: 'HZ-2', caller: SECRET, waited_s: 30 }],
        // HZ-574: farmd's pid and any extra key must never reach the body.
        holders: [
          { slot: 1, pid: 4343, run_id: 9, item_id: 'HZ-9', caller: 'validate', label: 'e2e slot', since: NOW / 1000 - 60, held_s: 60, command: SECRET },
          { slot: 0, pid: 4344, run_id: '5', item_id: 'HZ-1', caller: 'step_agent', label: 'test slot, line 2', since: NOW / 1000 - 120, env: SECRET },
        ],
      },
      // HZ-670: only count, ppid and at reach the body — never a name or command line.
      zombies: {
        count: 3,
        cmdline: SECRET,
        parents: [
          { ppid: 1234, count: 2, comm: SECRET },
          { ppid: 88, count: 1, cmdline: SECRET },
        ],
        at: '2026-10-23T09:00:00+00:00',
      },
      // HZ-1057: only the five known cause codes reach the body.
      agent_turn_causes: { agent_not_running: 3, snapshot_timeout: 4, model_error: 2, invalid_reply: 1, no_reply: 1, [SECRET]: 9 },
      // HZ-1058: counts and fixed codes reach the body, never a reply's text.
      agent_replies: {
        count: 3,
        last_at: '2026-10-23T09:05:00Z',
        updated_at: '2026-10-23T09:06:00Z',
        window_days: 7,
        turns: { web: 10, whatsapp: 4 },
        invalid: 3,
        failed: 1,
        reply: SECRET,
        events: [
          { at: '2026-10-23T09:05:00Z', project: 'Horizon', channel: 'web', why: 'reply_missing', retry_why: 'not_json', outcome: 'turn_failed', text: SECRET },
          { at: '2026-10-22T08:00:00Z', project: null, channel: 'whatsapp', why: 'empty', retry_why: null, outcome: 'retry_valid' },
          { at: '2026-10-21T08:00:00Z', project: 'Horizon', channel: SECRET, why: 'empty', retry_why: null, outcome: 'retry_valid' },
        ],
      },
      // HZ-1056: the agent's pid and any extra key must never reach the body.
      agent: {
        state: 'current',
        pid: 4545,
        commit: '9715aeb3c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6',
        started_commit: SECRET,
        deployed_commit: '9715aeb3c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6',
        match: true,
        whatsapp: { state: 'current', pid: 4546, commit: '9715aeb3c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6', started_commit: null, deployed_commit: '9715aeb3c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6', match: true, command: SECRET },
        drain_started_at: null,
        drain_limit_s: 600,
        command: SECRET,
      },
    }
  },
  farmConfigured: () => true,
  vcpus: () => 4,
  uptime: () => 812345,
  now: () => NOW,
  activeRuns: () => [
    { id: 5, item_id: 'HZ-1', step_index: 8, started_at: sqlTime(NOW - 300000), state: 'running', reason: null, output: SECRET },
    { id: 6, item_id: 'HZ-3', step_index: 8, started_at: sqlTime(NOW - 60000), state: 'queued', reason: `waiting ${SECRET}` },
    { id: 7, item_id: 'HZ-2', step_index: 8, started_at: sqlTime(NOW - 90000), state: 'running', reason: null },
  ],
  liveDeploysSince: (since) => store.listLiveDeploysSince(since),
  serverBootedAt: () => new Date(NOW - 30 * 60 * 1000).toISOString(),
  deployTargets: () => TARGETS,
  // HZ-802: only the named fields reach the body.
  notDispatchedItems: () => [
    { itemId: 'HZ-4', title: 'Held task', step: 'Execute', kind: 'blocked_by', message: 'Blocked by HZ-5 (Rates)', output: SECRET },
  ],
  designProjects: () => [
    { name: 'Horizon', file: 'farm/projects/horizon/steps.json', definitions: 'on', design: 'on', label: 'Design the screens', repos: ['FinTekkers/horizon'], labels: [], paths: [], token: SECRET },
  ],
  designRounds: () => [
    { itemId: 'HZ-9', round: 1, kind: 'run', tool: 'html', fallbackFrom: 'studio', skipped: ['claude_probe_missing', SECRET], why: 'Design needed', at: '2026-10-23T09:30:00Z', brief: SECRET, createdBy: SECRET },
  ],
  // HZ-1046: a usage limit on Opus, and when each model last finished a step.
  modelLimits: () => new Map([['claude-opus-5-5', NOW + 60 * 60 * 1000]]),
  lastRunByModel: () =>
    new Map([
      ['claude:claude-sonnet-5-5', '2026-10-23T09:10:00.000Z'],
      ['muse:muse-spark-1.3', SECRET],
    ]),
  // HZ-1074: a main check that could not run (so the state is unchanged);
  // an extra key stays out.
  mainBranches: () => [
    {
      repo: 'FinTekkers/horizon',
      state: 'error',
      sha: '1aa9f9ec1aa9f9ec1aa9f9ec1aa9f9ec1aa9f9ec',
      reason: 'timed_out',
      detail: 'no result within the checks budget',
      failingTests: [],
      failingCheck: null,
      checkedAt: '2026-10-23T09:40:00Z',
      checking: { sha: '2bb9f9ec1aa9f9ec1aa9f9ec1aa9f9ec1aa9f9ec', startedAt: '2026-10-23T09:50:00Z', token: SECRET },
      held: 0,
      released: false,
      token: SECRET,
    },
  ],
  // HZ-1084: a red daily full run; its detail and any extra key stay out.
  fullSuiteRuns: () => [
    {
      repo: 'FinTekkers/horizon',
      outcome: 'fail',
      mainSha: '1aa9f9ec1aa9f9ec1aa9f9ec1aa9f9ec1aa9f9ec',
      finishedAt: '2026-10-23 03:41:00',
      seconds: 1500,
      detail: SECRET,
      failedSuites: ['e2e', 'pytest'],
      lastGreen: { mainSha: '01c4d2a701c4d2a701c4d2a701c4d2a701c4d2a7', finishedAt: '2026-10-22 03:38:00' },
      mergesSinceGreen: [{ sha: '1aa9f9ec1aa9f9ec1aa9f9ec1aa9f9ec1aa9f9ec', subject: 'HZ-1047: Record tokens', diff: SECRET }],
    },
  ],
}

const get = (cookie) => app.inject({ method: 'GET', url: '/api/admin/farm-health', headers: { cookie } })

test('before the first collection, an admin gets 503 farm_health_warming', async () => {
  const res = await get(admin.cookie)
  assert.equal(res.statusCode, 503)
  assert.equal(res.json().error, 'farm_health_warming')
})

test('a signed-in non-owner on ADMIN_EMAILS gets 404 not_found', async () => {
  await farmHealth.refreshFarmHealth(deps)
  const res = await get(member.cookie)
  assert.equal(res.statusCode, 404)
  assert.deepEqual(res.json(), { error: 'not_found' })
})

test("the owner's API token still reaches farm-health (HZ-660 metric 4)", async () => {
  await farmHealth.refreshFarmHealth(deps)
  const { token } = auth.createApiToken(admin.user.id, 'farm-health-script')
  const res = await app.inject({ method: 'GET', url: '/api/admin/farm-health', headers: { authorization: `Bearer ${token}` } })
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(res.json().farm.status, 'running')
})

test('/api/auth/me says who is an admin', async () => {
  const me = (cookie) => app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } }).then((r) => r.json().user)
  assert.equal((await me(admin.cookie)).isAdmin, true)
  assert.equal((await me(member.cookie)).isAdmin, false)
})

const SLOT = ['busy', 'limit', 'waiting']
const ROW = ['holdsAgentSlot', 'itemId', 'reason', 'slot', 'startedAt', 'step']
const HOLDER = ['caller', 'itemId', 'label', 'runId', 'slot', 'startedAt']
const SHAPE = {
  state: null,
  reason: null,
  collectedAt: null,
  farm: { status: null, since: null },
  capacity: { agents: SLOT, express: SLOT, pm: SLOT, checks: [...SLOT, 'unthrottled24h'] },
  waitingCount: null,
  running: [ROW],
  waiting: [ROW],
  checkHolders: [HOLDER],
  zombies: { count: null, parents: [['count', 'ppid']], at: null },
  agentTurnCauses: ['agent_not_running', 'invalid_reply', 'model_error', 'no_reply', 'snapshot_timeout'],
  agentReplies: {
    count: null,
    lastAt: null,
    updatedAt: null,
    windowDays: null,
    turns: ['web', 'whatsapp'],
    invalid: null,
    failed: null,
    events: [['at', 'channel', 'outcome', 'project', 'retryWhy', 'why']],
  },
  box: [
    'diskAvailBytes',
    'diskTotalBytes',
    'diskUsedPct',
    'load',
    'machine',
    'memAvailableBytes',
    'memAvailablePct',
    'memTotalBytes',
    'swapTotalBytes',
    'swapUsedPct',
    'uptimeS',
    'vcpus',
  ],
  services: [['detail', 'installed', 'name', 'state', 'unit', 'up']],
  recent: [['at', 'kind', 'tag', 'target']],
  notDispatched: [['itemId', 'kind', 'message', 'step', 'title']],
  design: {
    status: null,
    chosen: null,
    tool: null,
    fallbackFrom: null,
    skipped: [['code', 'tool']],
    reason: null,
    htmlReady: null,
    htmlReason: null,
    probe: ['checkedAt', 'fresh', 'label', 'state'],
    maxAgeS: null,
    projectsStatus: null,
    projects: [['definitions', 'design', 'file', 'label', 'labels', 'name', 'paths', 'repos']],
    roundsStatus: null,
    rounds: [['at', 'fallbackFrom', 'itemId', 'kind', 'round', 'skipped', 'tool', 'why']],
    // HZ-1046
    tools: [['available', 'code', 'tool']],
    studio: ['checkedAt', 'state'],
  },
  // HZ-1046: Agent models.
  models: {
    status: null,
    chainSkip: ['farm', 'server'],
    providers: [
      {
        name: null,
        label: null,
        farm: ['reason', 'state'],
        server: ['reason', 'state'],
        models: [['default', 'id', 'label', 'lastRanAt', 'limitedUntil', 'selectable']],
      },
    ],
    dispatchChain: [['label', 'model', 'provider', 'reason', 'state', 'until', 'usedNow']],
    modelFallback: [['label', 'model', 'provider', 'state']],
  },
  features: [['home', 'id', 'name', 'offState', 'process', 'reason', 'state', 'switch', 'whenOff']],
  // HZ-1023: a list of strings.
  provider: { notes: null },
  // HZ-1056
  agent: {
    commit: null,
    deployedCommit: null,
    drainLimitS: null,
    drainStartedAt: null,
    match: null,
    startedCommit: null,
    state: null,
    whatsapp: ['commit', 'deployedCommit', 'match', 'startedCommit', 'state'],
  },
  // HZ-1074
  mainBranches: [
    {
      repo: null,
      state: null,
      sha: null,
      commitUrl: null,
      reason: null,
      detail: null,
      failingTests: null,
      failingCheck: null,
      checkedAt: null,
      checking: ['sha', 'startedAt'],
      held: null,
      released: null,
    },
  ],
  // HZ-1084
  fullSuiteRuns: [
    {
      repo: null,
      outcome: null,
      mainSha: null,
      finishedAt: null,
      failedSuites: null,
      lastGreen: ['finishedAt', 'mainSha'],
      mergesSinceGreen: [['sha', 'subject']],
    },
  ],
}

// Walks the body against SHAPE: an object's keys must equal the allowlist
// exactly, at every depth; arrays of rows check each row.
function assertShape(value, shape, where) {
  if (shape === null) {
    assert.ok(value === null || typeof value !== 'object' || Array.isArray(value), `${where} is a leaf`)
    return
  }
  if (Array.isArray(shape) && shape.every((k) => typeof k === 'string')) {
    assert.deepEqual(Object.keys(value).sort(), [...shape].sort(), `keys at ${where}`)
    for (const k of shape) {
      if (k === 'load') assert.ok(value.load.every((n) => typeof n === 'number'), `${where}.load`)
      else if (['repos', 'labels', 'paths', 'skipped'].includes(k)) assert.ok(value[k].every((v) => typeof v === 'string'), `${where}.${k}`)
      else assert.ok(value[k] === null || typeof value[k] !== 'object', `${where}.${k} is a leaf`)
    }
    return
  }
  if (Array.isArray(shape)) {
    assert.ok(Array.isArray(value), `${where} is a list`)
    assert.ok(value.length > 0, `${where} has rows to check`)
    value.forEach((row, i) => assertShape(row, shape[0], `${where}[${i}]`))
    return
  }
  assert.deepEqual(Object.keys(value).sort(), Object.keys(shape).sort(), `keys at ${where}`)
  for (const [k, sub] of Object.entries(shape)) assertShape(value[k], sub, `${where}.${k}`)
}

test("an admin's response holds only allowlisted keys, at every depth, and no planted secret", async () => {
  await farmHealth.refreshFarmHealth(deps)
  const res = await get(admin.cookie)
  assert.equal(res.statusCode, 200)
  assert.ok(!res.body.includes(SECRET), 'the planted secret reached the response body')
  assert.ok(!res.body.includes('sessions') && !res.body.includes('GITHUB_TOKEN'), 'farmd internals reached the body')
  const body = res.json()
  assertShape(body, SHAPE, 'body')
  // The figures still came through, and each row is the right kind.
  assert.equal(body.farm.status, 'running')
  assert.deepEqual(
    body.services.map((s) => [s.name, s.detail]),
    [
      ['fintekkers-broker', 'gRPC :8085'],
      ['horizon-server', ':3001'],
      ['horizon-farm', null],
      ['fintekkers-ui', null],
      ['nginx', null],
      ['postgresql', null],
      ['whatsapp-bridge', null],
      ['earlyoom', null],
    ],
  )
  assert.ok(body.services.every((s) => s.up))
  assert.equal(body.box.machine, null, 'an unexpected machine string is dropped, not echoed')
  assert.deepEqual(body.box.load, [2.1, 1.8, 1.5])
  assert.deepEqual(body.running.map((r) => r.itemId), ['HZ-1'])
  assert.deepEqual(
    body.waiting.map((r) => [r.itemId, r.slot]),
    [
      ['HZ-3', 'agent'],
      ['HZ-2', 'check'],
    ],
  )
  // HZ-574: holders by slot; an unknown caller reads null, not farmd's word.
  assert.deepEqual(body.checkHolders, [
    { slot: 0, itemId: 'HZ-1', runId: '5', caller: 'implement', label: 'test slot, line 2', startedAt: new Date(NOW - 120000).toISOString() },
    { slot: 1, itemId: 'HZ-9', runId: '9', caller: null, label: 'e2e slot', startedAt: new Date(NOW - 60000).toISOString() },
  ])
  assert.deepEqual(
    body.recent.map((e) => e.kind),
    ['deploy', 'server_restart', 'farm_restart'],
  )
  assert.deepEqual(body.zombies, {
    count: 3,
    parents: [
      { ppid: 1234, count: 2 },
      { ppid: 88, count: 1 },
    ],
    at: '2026-10-23T09:00:00+00:00',
  })
  assert.deepEqual(body.agentTurnCauses, { agent_not_running: 3, snapshot_timeout: 4, model_error: 2, invalid_reply: 1, no_reply: 1 })
  // HZ-1058: the agent's reply counts; a row with an unknown channel is dropped.
  assert.deepEqual(body.agentReplies, {
    count: 3,
    lastAt: '2026-10-23T09:05:00Z',
    updatedAt: '2026-10-23T09:06:00Z',
    windowDays: 7,
    turns: { web: 10, whatsapp: 4 },
    invalid: 3,
    failed: 1,
    events: [
      { at: '2026-10-23T09:05:00Z', project: 'Horizon', channel: 'web', why: 'reply_missing', retryWhy: 'not_json', outcome: 'turn_failed' },
      { at: '2026-10-22T08:00:00Z', project: null, channel: 'whatsapp', why: 'empty', retryWhy: null, outcome: 'retry_valid' },
    ],
  })
  // HZ-802: an item not dispatched is listed with its reason, and is no alert.
  assert.deepEqual(body.notDispatched, [
    { itemId: 'HZ-4', title: 'Held task', step: 'Execute', kind: 'blocked_by', message: 'Blocked by HZ-5 (Rates)' },
  ])
  assert.equal(body.state, 'amber')
  // HZ-969: the design block, its named keys only, and no effect on the state.
  assert.equal(body.design.status, 'ok')
  assert.deepEqual([body.design.chosen, body.design.tool, body.design.fallbackFrom], ['studio', 'html', 'studio'])
  assert.deepEqual(body.design.probe, { state: 'failed', checkedAt: '2026-10-23T09:00:00Z', label: 'needs `/design-login`', fresh: true })
  assert.deepEqual(body.design.projects[0].repos, ['FinTekkers/horizon'])
  assert.deepEqual(body.design.rounds[0], { itemId: 'HZ-9', round: 1, kind: 'run', tool: 'html', fallbackFrom: 'studio', skipped: ['claude_probe_missing'], why: 'Design needed', at: '2026-10-23T09:30:00Z' })
  assert.deepEqual(body.design.skipped, [{ tool: 'claude', code: 'claude_probe_failed' }])
  // HZ-1046: known tools and codes only, a known studio state, no planted time.
  assert.deepEqual(body.design.tools, [
    { tool: 'claude', available: false, code: 'claude_probe_failed' },
    { tool: 'studio', available: false, code: null },
    { tool: 'html', available: true, code: null },
  ])
  assert.deepEqual(body.design.studio, { state: 'refused', checkedAt: null })
  // Declared names only; farmd's own reason text is replaced by a fixed one.
  assert.equal(body.models.status, 'ok')
  assert.deepEqual(body.models.providers.map((p) => [p.name, p.farm.state, p.farm.reason]), [
    ['claude', 'on', null],
    ['muse', 'off', 'off on farmd'],
  ])
  assert.deepEqual(body.models.modelFallback.map((e) => [e.provider, e.model, e.state]), [
    ['claude', 'claude-opus-5-5', 'ready'],
    ['muse', 'muse-spark-1.3', 'farm-off'],
  ])
  const opus = body.models.providers[0].models.find((m) => m.id === 'claude-opus-5-5')
  assert.equal(opus.limitedUntil, new Date(NOW + 60 * 60 * 1000).toISOString())
  assert.equal(body.models.providers[0].models.find((m) => m.id === 'claude-sonnet-5-5').lastRanAt, '2026-10-23T09:10:00.000Z')
  assert.equal(body.models.providers[1].models.find((m) => m.id === 'muse-spark-1.3').lastRanAt, null)
})

test('Running now plus agent-lane check-slot waiters equals the agents-busy count (HZ-574)', async () => {
  // The 24 Oct mismatch: farmd counted 3 agents busy, but a run waiting for a
  // capacity slot was listed only as waiting. Fed from real activeRuns and
  // farmd's checks.waiting, not a hand-built snapshot.
  const IMPLEMENT = 11
  const ACCEPT = 13
  const snapshot = await farmHealth.collectOnce({
    ...deps,
    farmFetch: async () => ({
      status: 'running',
      agents: { busy: 3, limit: 4 },
      express: { busy: 0, limit: 1 },
      pm_agents: { busy: 0, limit: 1 },
      checks: {
        busy: 2,
        limit: 2,
        waiting: [
          { pid: 1, run_id: '23', item_id: 'HZ-103', caller: 'step_agent', waited_s: 130 },
          { pid: 2, run_id: '24', item_id: 'HZ-104', caller: 'premerge', waited_s: 20 },
        ],
        holders: [],
      },
    }),
    activeRuns: () => [
      { id: 21, item_id: 'HZ-101', step_index: IMPLEMENT, started_at: sqlTime(NOW - 372000), state: 'running' },
      { id: 22, item_id: 'HZ-102', step_index: 8, started_at: sqlTime(NOW - 329000), state: 'running' },
      { id: 23, item_id: 'HZ-103', step_index: IMPLEMENT, started_at: sqlTime(NOW - 900000), state: 'running' },
      { id: 24, item_id: 'HZ-104', step_index: ACCEPT, started_at: sqlTime(NOW - 30000), state: 'running' },
    ],
  })
  const body = farmHealth.toPublic(snapshot)
  const byItem = Object.fromEntries(body.waiting.map((w) => [w.itemId, w]))
  assert.equal(byItem['HZ-103'].slot, 'check')
  assert.equal(byItem['HZ-103'].holdsAgentSlot, true)
  assert.equal(snapshot.waiting.find((w) => w.itemId === 'HZ-103').lane, 'agent')
  // A pre-merge check runs outside any agent session: no agent slot held.
  assert.equal(byItem['HZ-104'].slot, 'check')
  assert.equal(byItem['HZ-104'].holdsAgentSlot, false)
  assert.deepEqual(body.running.map((r) => r.itemId), ['HZ-101', 'HZ-102'])
  const holding = body.waiting.filter((w) => w.slot === 'check' && w.holdsAgentSlot).length
  assert.equal(body.running.length + holding, body.capacity.agents.busy)
})

// HZ-592: farmd's wait_message() for caller "premerge".
const PREMERGE_WAIT = 'waiting for a capacity slot to run pre-merge checks (main + PR)'

test('a pre-merge run waiting for a capacity slot is listed once, as Pre-merge checks, with what it waits for (HZ-585, HZ-592)', async () => {
  // farm/premerge.py's waiter has no step run: its marker carries no run_id.
  // One whose run_id does match an active run is that run's row, not a second.
  const ACCEPT = 13
  const snapshot = await farmHealth.collectOnce({
    ...deps,
    farmFetch: async () => ({
      status: 'running',
      agents: { busy: 0, limit: 4 },
      express: { busy: 0, limit: 1 },
      pm_agents: { busy: 0, limit: 1 },
      checks: {
        busy: 2,
        limit: 2,
        waiting: [
          { pid: 1, run_id: null, item_id: 'HZ-550', caller: 'premerge', waiting_on: 'slot', waited_s: 90, reason: PREMERGE_WAIT },
          { pid: 2, run_id: '31', item_id: 'HZ-571', caller: 'premerge', waiting_on: 'slot', waited_s: 20, reason: PREMERGE_WAIT },
        ],
        holders: [],
      },
    }),
    activeRuns: () => [{ id: 31, item_id: 'HZ-571', step_index: ACCEPT, started_at: sqlTime(NOW - 30000), state: 'running' }],
  })
  const body = farmHealth.toPublic(snapshot)
  assert.deepEqual(
    body.waiting.map((w) => w.itemId).sort(),
    ['HZ-550', 'HZ-571'],
  )
  const row = body.waiting.find((w) => w.itemId === 'HZ-550')
  assert.deepEqual(row, {
    itemId: 'HZ-550',
    step: 'Pre-merge checks',
    slot: 'check',
    startedAt: new Date(NOW - 90000).toISOString(),
    holdsAgentSlot: false,
    reason: PREMERGE_WAIT,
  })
  // HZ-592: a waiter matched to its step run carries the reason too.
  assert.equal(body.waiting.find((w) => w.itemId === 'HZ-571').reason, PREMERGE_WAIT)
  assert.equal(body.capacity.checks.waiting, 2)
  assert.equal(body.waitingCount, 2)
})

test('the collector runs exactly two systemctl commands and four farmd GETs per collection (HZ-1046 criterion 4)', async () => {
  calls.exec.length = 0
  calls.farm.length = 0
  await farmHealth.refreshFarmHealth(deps)
  assert.deepEqual(
    calls.exec.map((c) => [c.cmd, ...c.args.slice(0, c.args[0] === 'show' ? 3 : 1)]),
    [
      ['systemctl', 'is-active'],
      ['systemctl', 'show', '--property=LoadState', '--value'],
    ],
  )
  for (const c of calls.exec) {
    assert.deepEqual(c.args.slice(c.args[0] === 'show' ? 3 : 1), UNITS.map((u) => u.unit))
    assert.ok(!c.args.includes('sudo') && c.cmd !== 'sudo')
    assert.ok(c.timeoutMs > 0, 'systemctl runs under a timeout')
  }
  assert.deepEqual(calls.farm.map((c) => c.path).sort(), ['/farm/design', '/farm/features', '/farm/providers', '/farm/status'])
  for (const c of calls.farm) {
    // farmFetch sends a GET exactly when body is undefined.
    assert.equal(c.body, undefined)
  }
  const methods = routes.filter((r) => r.url === '/api/admin/farm-health').flatMap((r) => [].concat(r.method))
  assert.deepEqual([...new Set(methods)].filter((m) => m !== 'HEAD'), ['GET'])
})

test('requests read the cache: five GETs collect nothing', async () => {
  await farmHealth.refreshFarmHealth(deps)
  const exec = calls.exec.length
  const farm = calls.farm.length
  for (let i = 0; i < 5; i++) assert.equal((await get(admin.cookie)).statusCode, 200)
  assert.equal(calls.exec.length, exec)
  assert.equal(calls.farm.length, farm)
})

test('a farmd that cannot be reached reads as not running, and the page goes red', async () => {
  const snapshot = await farmHealth.collectOnce({ ...deps, farmFetch: async () => Promise.reject(new Error(SECRET)) })
  assert.equal(snapshot.state, 'red')
  assert.equal(snapshot.reason, 'Farm is not running')
  assert.ok(!JSON.stringify(farmHealth.toPublic(snapshot)).includes(SECRET))
  assert.equal(farmHealth.toPublic(snapshot).zombies, null, 'no farmd, no zombie count')
})

// HZ-1058 metric 2: one more invalid reply in farmd's file is one more in the
// body; a reading farmd could not make, or a malformed one, is null.
test('agentReplies follows farmd: a new invalid reply shows, a malformed or missing reading is null', async () => {
  const reading = (agentReplies) => async (path) => (path === '/farm/status' ? { status: 'running', agent_replies: agentReplies } : {})
  const base = { count: 0, last_at: null, updated_at: '2026-10-23T09:00:00Z', window_days: 7, turns: { web: 1, whatsapp: 0 }, invalid: 0, failed: 0, events: [] }
  const before = farmHealth.toPublic(await farmHealth.collectOnce({ ...deps, farmFetch: reading(base) })).agentReplies
  assert.equal(before.count, 0)
  const bumped = { ...base, count: 1, invalid: 1, last_at: '2026-10-23T09:01:00Z', turns: { web: 2, whatsapp: 0 } }
  const after = farmHealth.toPublic(await farmHealth.collectOnce({ ...deps, farmFetch: reading(bumped) })).agentReplies
  assert.deepEqual([after.count, after.invalid, after.lastAt], [1, 1, '2026-10-23T09:01:00Z'])
  for (const bad of [null, { ...base, count: -1 }, { ...base, count: '1' }, { ...base, turns: null }, { ...base, last_at: 5 }]) {
    assert.equal(farmHealth.toPublic(await farmHealth.collectOnce({ ...deps, farmFetch: reading(bad) })).agentReplies, null, JSON.stringify(bad))
  }
  const snapshot = await farmHealth.collectOnce({ ...deps, farmFetch: reading({ ...base, invalid: 4, failed: 2 }) })
  assert.equal(snapshot.agentReplies.failed, 2)
  assert.notEqual(snapshot.reason, 'Farm is not running')
  assert.ok(!/repl/i.test(snapshot.reason || ''), 'the reply counts never set the overall state')
})

test('a failed horizon-farm launcher unit reads up while farmd reports running', async () => {
  const execProbe = async () => {
    const lines = UNITS.map((u) => (u.unit === 'horizon-farm' ? 'failed' : 'active'))
    return { code: 3, stdout: `${lines.join('\n')}\n`, timedOut: false }
  }
  const snapshot = await farmHealth.collectOnce({ ...deps, execProbe })
  const row = snapshot.services.find((s) => s.unit === 'horizon-farm')
  assert.equal(row.up, true)
  assert.equal(row.state, 'running')
  assert.notEqual(snapshot.state, 'red')
  assert.ok(!snapshot.reason.includes('horizon-farm'), snapshot.reason)
})

test('an unreachable farmd marks the horizon-farm row down even when its unit is active', async () => {
  const snapshot = await farmHealth.collectOnce({ ...deps, farmFetch: async () => Promise.reject(new Error('down')) })
  const row = snapshot.services.find((s) => s.unit === 'horizon-farm')
  assert.equal(row.up, false)
  assert.equal(row.state, 'not_running')
  assert.equal(snapshot.state, 'red')
  assert.equal(snapshot.reason, 'Farm is not running')
})

test('an armed loop collects nothing until the cache is read, then collects off the request path', async () => {
  const counted = { exec: 0 }
  const loopDeps = {
    ...deps,
    now: () => Date.now(),
    execProbe: async (...args) => {
      counted.exec++
      return deps.execProbe(...args)
    },
  }
  const stop = farmHealth.startFarmHealth({ deps: loopDeps, intervalMs: 20, idleMs: 200 })
  try {
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(counted.exec, 0, 'a booted server nobody looks at must never run systemctl')
    farmHealth.getFarmHealth()
    assert.equal(counted.exec, 0, 'the read itself does not collect')
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.ok(counted.exec > 0, 'the read woke the loop')
    // With no further reads the loop goes idle and stops collecting.
    await new Promise((resolve) => setTimeout(resolve, 400))
    const idle = counted.exec
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(counted.exec, idle)
  } finally {
    stop()
  }
})

test('a deploy_target read that fails still checks the box units (HZ-595)', async () => {
  const snapshot = await farmHealth.collectOnce({
    ...deps,
    deployTargets: () => {
      throw new Error('no such table')
    },
  })
  assert.deepEqual(
    snapshot.services.map((s) => s.unit),
    farmHealth.BOX_UNITS.map((u) => u.unit),
  )
})

test('HZ-969: farmd down for /farm/design and a failed projects read leave only those parts unknown', async () => {
  const snapshot = await farmHealth.collectOnce({
    ...deps,
    farmFetch: async (path, body, opts) => {
      if (path === '/farm/design') throw new Error('connect ECONNREFUSED')
      return deps.farmFetch(path, body, opts)
    },
    designProjects: () => {
      throw new Error('disk gone')
    },
  })
  const body = farmHealth.toPublic(snapshot)
  assert.equal(body.design.status, 'unknown')
  assert.equal(body.design.tool, null)
  assert.equal(body.design.projectsStatus, 'unknown')
  assert.deepEqual(body.design.projects, [])
  assert.equal(body.design.roundsStatus, 'ok')
  assert.equal(body.design.rounds.length, 1)
  // The rest of the snapshot still filled, and the state is not the design's.
  assert.equal(body.farm.status, 'running')
  assert.ok(body.services.length > 0)
  assert.equal(body.box.vcpus, 4)
  assert.equal(body.state, 'amber')
})

test("HZ-969: farmd's error answer for /farm/design reads unknown", async () => {
  const snapshot = await farmHealth.collectOnce({
    ...deps,
    farmFetch: async (path, body, opts) => (path === '/farm/design' ? { error: 'design status unavailable' } : deps.farmFetch(path, body, opts)),
  })
  assert.equal(farmHealth.toPublic(snapshot).design.status, 'unknown')
})

// ---- HZ-1023: default-provider notes ----

const SENTINEL_VALUE = 'zz-sentinel-9f3'
const MUSE_APPLIED = { provider: 'muse', reason: 'applied', requested: 'muse' }
const UNSET = { provider: 'claude', reason: 'env_unset', requested: null }
// deps whose /farm/status carries `defaultProvider` (omitted when undefined, as an older farmd).
const withDefaults = (farmdDefault, serverDefault) => ({
  ...deps,
  serverDefaultProvider: () => serverDefault,
  farmFetch: async (path, body, opts) => {
    const raw = await deps.farmFetch(path, body, opts)
    return path === '/farm/status' && farmdDefault !== undefined ? { ...raw, default_provider: farmdDefault } : raw
  },
})
const bodyFor = async (d) => {
  await farmHealth.refreshFarmHealth(d)
  const res = await get(admin.cookie)
  assert.equal(res.statusCode, 200)
  return { text: res.body, body: res.json() }
}

test('HZ-1023 metric 3: farmd reading Muse off reaches the response as a note naming HORIZON_DEFAULT_PROVIDER and Muse off', async () => {
  const { body } = await bodyFor(withDefaults({ provider: 'claude', reason: 'provider_off', requested: 'muse' }, UNSET))
  assert.match(body.provider.notes[0], /HORIZON_DEFAULT_PROVIDER/)
  assert.match(body.provider.notes[0], /Muse is off/)
})

test('HZ-1023 metric 4: an unknown value is a note on the page, and the value never reaches the body', async () => {
  const { resolveDefaultProvider } = await import('../../domain/js/providers.js')
  const server = resolveDefaultProvider({ HORIZON_DEFAULT_PROVIDER: SENTINEL_VALUE })
  const { text, body } = await bodyFor(withDefaults({ provider: SENTINEL_VALUE, reason: 'unknown_value', requested: SENTINEL_VALUE }, server))
  assert.deepEqual(body.provider.notes, ['Server: HORIZON_DEFAULT_PROVIDER is not a known provider. Steps run on Claude.'])
  assert.ok(!text.includes(SENTINEL_VALUE), 'the env value reached the body')
})

test('HZ-1023 metric 5: different resolved defaults warn; a farmd that is down or too old to say gives no warning', async () => {
  const mismatch = 'Farmd and the server resolve different HORIZON_DEFAULT_PROVIDER defaults: farmd Claude, server Muse.'
  assert.deepEqual((await bodyFor(withDefaults(UNSET, MUSE_APPLIED))).body.provider.notes, [mismatch])
  assert.deepEqual((await bodyFor(withDefaults(MUSE_APPLIED, MUSE_APPLIED))).body.provider.notes, [])
  assert.deepEqual((await bodyFor(withDefaults(undefined, MUSE_APPLIED))).body.provider.notes, [], 'an older farmd with no default_provider key')
  const down = { ...withDefaults(UNSET, MUSE_APPLIED), farmFetch: async () => Promise.reject(new Error('connect ECONNREFUSED')) }
  assert.deepEqual((await bodyFor(down)).body.provider.notes, [], 'farmd down')
})

test('HZ-1023 guardrail 1: unset on both sides, no notes and the same overall state as before', async () => {
  const before = await farmHealth.collectOnce(deps)
  const { body } = await bodyFor(withDefaults(UNSET, UNSET))
  assert.deepEqual(body.provider.notes, [])
  assert.deepEqual([body.state, body.reason], [before.state, before.reason])
})

// ---- HZ-1046: units this host does not have ----

// is-active says `inactive` for a stopped unit and for one systemd has never
// heard of; LoadState tells them apart.
const withUnits = (activeOf, loadOf, { loadCode = 0, loadStdout } = {}) => ({
  ...deps,
  execProbe: async (cmd, args) => {
    if (args[0] === 'show') {
      if (loadCode == null) throw new Error('systemctl: not found')
      return { code: loadCode, stdout: loadStdout ?? `${UNITS.map((u) => loadOf(u.unit)).join('\n\n')}\n`, timedOut: false }
    }
    return { code: 3, stdout: `${UNITS.map((u) => activeOf(u.unit)).join('\n')}\n`, timedOut: false }
  },
})
const BOX = new Set(farmHealth.BOX_UNITS.map((u) => u.unit))
const greenFarm = (d) => ({ ...d, activeRuns: () => [], farmFetch: async (path, body, opts) => {
  const raw = await deps.farmFetch(path, body, opts)
  return path === '/farm/status' ? { ...raw, checks: { busy: 0, limit: 2, waiting: [], holders: [] } } : raw
} })

test('HZ-1046 criterion 1: the four box units not found give green, listed not installed', async () => {
  await farmHealth.refreshFarmHealth(greenFarm(withUnits((u) => (BOX.has(u) ? 'inactive' : 'active'), (u) => (BOX.has(u) ? 'not-found' : 'loaded'))))
  const res = await get(admin.cookie)
  const body = res.json()
  assert.equal(body.state, 'green', body.reason)
  const box = body.services.filter((s) => farmHealth.BOX_UNITS.some((u) => u.unit === s.unit))
  assert.equal(box.length, 4)
  for (const s of box) assert.deepEqual([s.state, s.up, s.installed], ['not-installed', false, false], s.unit)
  for (const s of body.services.filter((r) => !BOX.has(r.unit))) assert.equal(s.installed, true, s.unit)
})

test('HZ-1046 criterion 2: an installed inactive unit still turns the page red', async () => {
  const snapshot = await farmHealth.collectOnce(
    greenFarm(withUnits((u) => (BOX.has(u) || u === 'fintekkers-ui' ? 'inactive' : 'active'), (u) => (BOX.has(u) ? 'not-found' : 'loaded'))),
  )
  assert.equal(snapshot.state, 'red')
  assert.equal(snapshot.reason, 'fintekkers-ui is down')
  assert.equal(snapshot.services.find((s) => s.unit === 'fintekkers-ui').installed, true)
})

test('HZ-1046 guardrail 4: masked, error and bad-setting units stay installed and read down', async () => {
  for (const load of ['masked', 'error', 'bad-setting']) {
    const snapshot = await farmHealth.collectOnce(greenFarm(withUnits((u) => (u === 'nginx' ? 'inactive' : 'active'), (u) => (u === 'nginx' ? load : 'loaded'))))
    const row = snapshot.services.find((s) => s.unit === 'nginx')
    assert.deepEqual([row.installed, row.state, row.up], [true, 'inactive', false], load)
    assert.equal(snapshot.state, 'red', load)
    assert.equal(snapshot.reason, 'nginx is down', load)
  }
})

test('HZ-1046 criterion 3: a short, long or failed LoadState answer marks no unit', async () => {
  const notFound = UNITS.map(() => 'not-found')
  const cases = {
    short: { loadStdout: `${notFound.slice(1).join('\n\n')}\n` },
    long: { loadStdout: `${[...notFound, 'not-found'].join('\n\n')}\n` },
    failed: { loadCode: null },
  }
  for (const [name, opts] of Object.entries(cases)) {
    const snapshot = await farmHealth.collectOnce(greenFarm(withUnits((u) => (u === 'nginx' ? 'inactive' : 'active'), () => 'not-found', opts)))
    assert.ok(snapshot.services.every((s) => s.installed === true), name)
    assert.equal(snapshot.reason, 'nginx is down', name)
  }
})

test('HZ-1046: parseLoadState reads real systemctl show output, blank lines and all', () => {
  const rows = [{ unit: 'a' }, { unit: 'b' }, { unit: 'c' }]
  assert.deepEqual([...farmHealth.parseLoadState('loaded\n\nnot-found\n\nmasked\n', rows)], ['b'])
  assert.deepEqual([...farmHealth.parseLoadState('loaded\n\nnot-found\n', rows)], [])
  assert.deepEqual([...farmHealth.parseLoadState('not-found\n\nnot-found\n\nnot-found\n\nnot-found\n', rows)], [])
  assert.deepEqual([...farmHealth.parseLoadState(undefined, rows)], [])
})

test('HZ-1057: agentTurnCausesOf keeps the five cause codes and drops any other key; a malformed body reads null', () => {
  const counts = { agent_not_running: 10, snapshot_timeout: 10, model_error: 10, invalid_reply: 10, no_reply: 10 }
  assert.deepEqual(farmHealth.agentTurnCausesOf({ ...counts, made_up: 4, token: SECRET }), counts)
  for (const bad of [null, undefined, 'x', [], {}, { ...counts, no_reply: -1 }, { ...counts, model_error: 1.5 }, { ...counts, invalid_reply: '3' }]) {
    assert.equal(farmHealth.agentTurnCausesOf(bad), null, JSON.stringify(bad))
  }
  // An inherited key is not farmd's count.
  assert.equal(farmHealth.agentTurnCausesOf(Object.create(counts)), null)
  assert.equal(farmHealth.toPublic({}).agentTurnCauses, null, 'no farmd, no counts')
})

// ---- HZ-1078: check rounds that ran unthrottled ----

// farmd's checks block with `unthrottled_24h` set, as /farm/status sends it.
const withUnthrottled = (count) => ({
  ...deps,
  farmFetch: async (path, body, opts) => {
    const raw = await deps.farmFetch(path, body, opts)
    return path === '/farm/status' ? { ...raw, checks: { ...raw.checks, unthrottled_24h: count } } : raw
  },
})

test('HZ-1078 metric 3: farmd unthrottled_24h reaches capacity.checks.unthrottled24h, and never sets the overall state', async () => {
  const before = await farmHealth.collectOnce(deps)
  for (const [count, expected] of [[3, 3], [0, 0], [null, null], ['3', null]]) {
    const { body } = await bodyFor(withUnthrottled(count))
    assert.equal(body.capacity.checks.unthrottled24h, expected, JSON.stringify(count))
    assert.deepEqual([body.state, body.reason], [before.state, before.reason], 'deriveHealth is unchanged')
  }
})
