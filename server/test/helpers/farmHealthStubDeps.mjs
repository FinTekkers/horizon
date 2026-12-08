// HZ-1021: fixed collector deps for Farm health's baseline. No /proc reads,
// no systemctl, no DB, no clock: collectOnce(stubDeps()) gives the same
// snapshot on every host. server/test/fixtures/farm-health-baseline.json was
// written from toPublic(collectOnce(stubDeps())) on 268b9d40, before the
// feature registry existed, and farm-health-features.test.mjs compares today's
// output against it.

export const NOW = Date.parse('2026-12-07T10:00:00Z')

export const STATUS_READING = {
  status: 'running',
  since: '2026-12-07T09:00:00Z',
  agents: { busy: 1, limit: 4 },
  express: { busy: 0, limit: 1 },
  pm_agents: { busy: 0, limit: 1 },
  checks: { busy: 0, limit: 2, waiting: [], holders: [] },
}

export const DESIGN_READING = {
  chosen: 'studio',
  tool: 'studio',
  fallbackFrom: null,
  reason: null,
  htmlReady: true,
  htmlReason: null,
  probe: { state: 'none', checkedAt: null, label: null, fresh: null },
  maxAgeS: 604800,
}

// farmPaths: what farmFetch answers, by path; any other path rejects.
export function stubDeps({ farmPaths = { '/farm/status': STATUS_READING, '/farm/design': DESIGN_READING }, calls = [], ...over } = {}) {
  return {
    readFile: async (path) => {
      if (path === '/proc/loadavg') return '0.50 0.40 0.30 1/200 999\n'
      if (path === '/proc/meminfo') return 'MemTotal: 16000000 kB\nMemAvailable: 8000000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n'
      return 'm7g.xlarge\n'
    },
    statfs: async () => ({ bsize: 4096, blocks: 1000, bfree: 600, bavail: 580 }),
    execProbe: async (cmd, args) => ({ code: 0, stdout: args.slice(1).map(() => 'active').join('\n'), timedOut: false }),
    farmFetch: async (path, body, opts) => {
      calls.push({ path, body, opts })
      if (Object.hasOwn(farmPaths, path)) return farmPaths[path]
      throw new Error(`no stub for ${path}`)
    },
    farmConfigured: () => true,
    vcpus: () => 4,
    uptime: () => 3600,
    now: () => NOW,
    activeRuns: () => [],
    liveDeploysSince: () => [],
    serverBootedAt: () => '2026-12-07T09:30:00Z',
    deployTargets: () => [{ key: 'horizon', service: 'horizon-server', healthUrl: 'http://127.0.0.1:3001/api/health', healthCheckType: 'json-health' }],
    notDispatchedItems: () => [],
    designProjects: () => [],
    designRounds: () => [],
    ...over,
  }
}
