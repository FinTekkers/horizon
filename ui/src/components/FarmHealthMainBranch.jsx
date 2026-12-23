import { useState } from 'react'
import { dayTime } from './farmHealthFormat'

// HZ-1074: Farm health's Main branch card, from the snapshot's `mainBranches`
// (server/src/mainHealth.js mainStates): one row per connected GitHub repo —
// its newest finished main check, the breaking commit and failing tests when
// red, how many implement steps that holds, and the commit being checked now.
// A red repo also turns the overall strip red (server/src/farmHealth.js).
// The owner can release a red repo's hold until its next red commit.

export const MAIN_BRANCH_LABELS = { green: 'Green', red: 'Red', error: 'Not checked', unchecked: 'Not checked yet' }
const TONES = { green: 'green', red: 'red', error: 'amber', unchecked: 'muted' }

const short = (sha) => String(sha || '').slice(0, 7)

function minutesAgo(iso, now) {
  const ms = now - Date.parse(iso || '')
  if (!Number.isFinite(ms)) return null
  const min = Math.max(0, Math.floor(ms / 60_000))
  if (min < 60) return `${min} min ago`
  return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min ago`
}

// "1 red · 2 green"
function countsText(rows) {
  const n = (state) => rows.filter((r) => r.state === state).length
  return [
    [n('red'), 'red'],
    [n('error') + n('unchecked'), 'not checked'],
    [n('green'), 'green'],
  ]
    .filter(([count]) => count > 0)
    .map(([count, word]) => `${count} ${word}`)
    .join(' · ')
}

function ReleaseRepo({ repo, onRelease }) {
  const [state, setState] = useState({ busy: false, error: null })
  const click = () => {
    if (state.busy) return
    setState({ busy: true, error: null })
    Promise.resolve()
      .then(() => onRelease(repo))
      .then(
        () => setState({ busy: false, error: null }),
        (err) => setState({ busy: false, error: err?.message === 'main_not_red' ? 'main is no longer red.' : 'That did not go through — try again.' }),
      )
  }
  return (
    <>
      <button type="button" className="btn-outline farm-health__release" onClick={click} disabled={state.busy}>
        Release repo
      </button>
      {state.error && (
        <span className="farm-health__error" role="alert">
          {' '}
          {state.error}
        </span>
      )}
    </>
  )
}

export function MainBranchCard({ branches, now = Date.now(), onReleaseRepo = null }) {
  const rows = Array.isArray(branches) ? branches : []
  return (
    <section aria-labelledby="farm-health-main" className="farm-health__card" data-testid="farm-health-main-branch">
      <div className="farm-health__card-head">
        <h2 id="farm-health-main" className="farm-health__h2">
          Main branch
        </h2>
        {rows.length > 0 && <span className="farm-health__count">{countsText(rows)}</span>}
      </div>
      {rows.length === 0 ? (
        <p className="farm-health__empty">No GitHub repo is connected, so no main branch is checked.</p>
      ) : (
        <table className="farm-health__table">
          <thead>
            <tr>
              <th>Repo</th>
              <th>State</th>
              <th>Commit</th>
              <th className="farm-health__num">Held</th>
              <th>Since</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.repo} data-repo={r.repo} data-state={r.state}>
                <td>{r.repo}</td>
                <td data-label="State">
                  <span className={`farm-health__tag farm-health__tag--${TONES[r.state] || 'muted'}`}>{MAIN_BRANCH_LABELS[r.state] || r.state}</span>
                </td>
                <td data-label="Commit">
                  {r.sha && r.commitUrl ? (
                    <a className="farm-health__item" href={r.commitUrl} target="_blank" rel="noreferrer">
                      {short(r.sha)}
                    </a>
                  ) : r.sha ? (
                    <code>{short(r.sha)}</code>
                  ) : (
                    '—'
                  )}
                  {r.state === 'red' && (
                    <ul className="farm-health__main-tests" aria-label={`Failing on ${r.repo}`}>
                      {(r.failingTests?.length > 0 ? r.failingTests : [`${r.failingCheck || 'its checks'} fails`]).map((t) => (
                        <li key={t}>
                          <code>{t}</code>
                        </li>
                      ))}
                    </ul>
                  )}
                  {r.state === 'error' && (
                    <div className="farm-health__muted">
                      The check run did not finish{r.reason ? ` (${r.reason})` : ''}. Nothing is held for it.
                    </div>
                  )}
                  {r.checking && (
                    <div className="farm-health__muted">
                      Checking <code>{short(r.checking.sha)}</code>
                      {minutesAgo(r.checking.startedAt, now) && `, started ${minutesAgo(r.checking.startedAt, now)}`}
                    </div>
                  )}
                  {r.state === 'red' && r.released && <div className="farm-health__muted">Released by the owner: held steps run.</div>}
                  {r.state === 'red' && !r.released && onReleaseRepo && <ReleaseRepo repo={r.repo} onRelease={onReleaseRepo} />}
                </td>
                <td className="farm-health__num" data-label="Held">
                  {r.state === 'red' ? r.held : '—'}
                </td>
                <td data-label="Since">{dayTime(r.checkedAt) || '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="farm-health__foot">
        Checks run once on each new main commit, whether it was merged or pushed directly. While a repo is red, its new implement steps
        wait. Running steps and other repos are not affected. Only failing tests hold work; a check that cannot run holds nothing.
      </p>
    </section>
  )
}
