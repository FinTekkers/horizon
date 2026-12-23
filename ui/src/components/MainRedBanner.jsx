// HZ-1074: one line per repo whose main is red, in the farm banner slot above
// the Board — the breaking commit, its first failing test (or command) and
// how many implement steps it holds. Gone once the repo's main is green
// (GET /api/main-health lists red repos only).

import { mainRedHoldOf } from '../domain/hold'

function sinceText(since) {
  const ms = Date.parse(since || '')
  if (!Number.isFinite(ms)) return null
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

export default function MainRedBanner({ repos = [], items = [], onOpenFarmHealth = null }) {
  if (!Array.isArray(repos) || repos.length === 0) return null
  return repos.map((r) => {
    const tests = Array.isArray(r.failingTests) ? r.failingTests : []
    const first = tests[0] ?? (r.failingCheck ? `${r.failingCheck} fails` : null)
    const held = items.filter((it) => mainRedHoldOf(it)?.repo === r.repo).length
    const since = sinceText(r.since)
    return (
      <div key={r.repo} className="farm-banner farm-banner--main-red" role="status" data-testid="main-red-banner">
        <strong>main is red on {r.repo}</strong> at <code className="farm-banner__sha">{String(r.sha || '').slice(0, 7)}</code>
        {since && `, since ${since}`}
        {first && <span className="farm-banner__detail"> · {first}</span>}
        {tests.length > 1 && ` +${tests.length - 1} more`}
        {` · ${held} implement ${held === 1 ? 'step' : 'steps'} held`}
        {onOpenFarmHealth && (
          <>
            {' · '}
            <button type="button" className="farm-banner__dismiss" onClick={onOpenFarmHealth}>
              Farm health
            </button>
          </>
        )}
      </div>
    )
  })
}
