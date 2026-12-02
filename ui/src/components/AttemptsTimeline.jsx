import { useEffect, useState } from 'react'
import { formatDuration, formatTurns } from '../../../domain/js/itemStats.js'
import { runTimeText } from '../../../domain/js/runTime.js'
import { getItemAttempts } from '../api'

// HZ-983: the implement step's attempts timeline — what started each attempt,
// what it was told that the one before it was not, what it did, what the
// automated review said, and whether it reverts or repeats an earlier one.
// Tracker.jsx mounts it on "Specialist agent implements" only once a second
// attempt exists (queued, running or done), so an item with no retries looks
// as it did. The rows are GET /api/items/:id/attempts
// (server/src/attemptTimeline.js): summaries, reasons and findings only.
// Laid out per the approved design canvas (HZ-983 design round 1).

const TRIGGER = {
  approval: { className: 'approval', text: 'Approval' },
  owner_send_back: { className: 'owner', text: 'Owner send-back' },
  review_send_back: { className: 'review', text: 'Automated review send-back' },
  retry: { className: 'retry', text: 'Retry' },
}
const VERDICT = {
  pass: { className: 'pass', text: 'Review passed' },
  fail: { className: 'fail', text: 'Review failed' },
  running: { className: 'running', text: 'Review running' },
  none: { className: 'none', text: 'no review' },
}
const STATE = { stopped: 'Stopped', running: 'Running', queued: 'Queued' }
const INPUT_KIND = { send_back_reason: 'Send-back reason', review_findings: 'Review findings', queued_feedback: 'Queued feedback' }
const own = (map, key) => (Object.hasOwn(map, key) ? map[key] : null)

// "28 Nov 09:12" in the viewer's (or the page's) timezone, without "· ago".
function whenText(stored, timeZone) {
  return runTimeText(stored, Date.now(), timeZone)?.split(' · ')[0] ?? null
}

function spanText(row, timeZone) {
  const start = whenText(row.startedAt, timeZone)
  if (!start) return null
  if (row.state === 'running') return `${start} →`
  const end = whenText(row.endedAt, timeZone)
  if (!end) return start
  const startDay = start.split(' ').slice(0, -1).join(' ')
  const endDay = end.split(' ').slice(0, -1).join(' ')
  return `${start} → ${startDay === endDay ? end.split(' ').at(-1) : end}`
}

function numClass(row) {
  if (row.state !== 'done') return row.state
  return row.review.verdict === 'pass' || row.review.verdict === 'fail' ? row.review.verdict : 'done'
}

function TriggerChip({ trigger }) {
  const view = own(TRIGGER, trigger.kind) ?? TRIGGER.retry
  const text = trigger.cycle ? `${view.text} · ${trigger.cycle}` : view.text
  const title = trigger.kind === 'approval' && trigger.label ? trigger.label : trigger.fixPass ? 'Fix pass' : undefined
  return (
    <span className={`attempts-timeline__trig attempts-timeline__trig--${view.className}`} title={title}>
      {text}
    </span>
  )
}

function Pill({ className, children }) {
  return (
    <span className={`attempts-timeline__pill attempts-timeline__pill--${className}`}>
      {className !== 'none' && <span className="attempts-timeline__dot" aria-hidden="true" />}
      {children}
    </span>
  )
}

function Inputs({ row, previous }) {
  const live = row.state === 'queued' || row.state === 'running'
  return (
    <div className={`attempts-timeline__inputs${live ? ' attempts-timeline__inputs--live' : ''}`}>
      <div className="attempts-timeline__inputs-title">{live ? `Inputs attempt ${previous.attempt} didn’t have` : 'New for this attempt'}</div>
      {row.noNewInput ? (
        <div className="attempts-timeline__none">
          {live ? `No new input. This attempt has the same instructions as attempt ${previous.attempt}.` : 'No new input.'}
        </div>
      ) : (
        row.inputs.map((input, i) => (
          <div key={i} className="attempts-timeline__input">
            <span className="attempts-timeline__input-kind">
              {own(INPUT_KIND, input.kind) ?? 'Input'}
              {input.kind === 'review_findings' && <small>Code + QA review of attempt {previous.attempt}</small>}
            </span>
            <span className="attempts-timeline__input-text">{input.text}</span>
          </div>
        ))
      )}
    </div>
  )
}

function filesText(diff) {
  if (diff.status === 'no_code') return 'no code pushed'
  if (diff.status !== 'ok') return 'diff unavailable'
  const added = diff.files.reduce((n, f) => n + f.additions, 0)
  const removed = diff.files.reduce((n, f) => n + f.deletions, 0)
  return `${diff.fileCount} file${diff.fileCount === 1 ? '' : 's'} +${added} −${removed}`
}

function Flags({ row }) {
  if (!row.reverts && !row.sameAs) return null
  return (
    <div className="attempts-timeline__flags">
      {row.reverts && (
        <span className="attempts-timeline__flag attempts-timeline__flag--revert">
          ⟲ Reverts attempt {row.reverts.attempt} · restores {row.reverts.restored} of {row.reverts.changed} lines
          {row.reverts.undoesSendBack && ' · undoes your send-back'}
        </span>
      )}
      {row.sameAs && <span className="attempts-timeline__flag attempts-timeline__flag--same">= Same result as attempt {row.sameAs.attempt}</span>}
    </div>
  )
}

// "Show what changed": the attempt's own files, and the measure behind each flag.
function WhatChanged({ row, since }) {
  if (row.diff.status !== 'ok' || row.diff.files.length === 0) return null
  const pct = row.reverts ? Math.round((row.reverts.restored / row.reverts.changed) * 100) : null
  return (
    <details className="attempts-timeline__more">
      <summary>{since ? `Show what changed since attempt ${since}` : 'Show what it changed'}</summary>
      {row.reverts && (
        <div className="attempts-timeline__cmp">
          <div className="attempts-timeline__meter" aria-hidden="true">
            <span style={{ width: `${pct}%` }} />
          </div>
          <div className="attempts-timeline__meter-label">
            restores {row.reverts.restored} / {row.reverts.changed} lines of attempt {row.reverts.attempt} · {pct}%
          </div>
        </div>
      )}
      <ul className="attempts-timeline__files">
        {row.diff.files.map((f) => (
          <li key={f.name}>
            <span className="attempts-timeline__file-name">{f.name}</span>
            <span>
              +{f.additions} −{f.deletions}
            </span>
          </li>
        ))}
      </ul>
      {row.sameAs && (
        <>
          <div className="attempts-timeline__cmp-title">Same final content as attempt {row.sameAs.attempt}</div>
          <ul className="attempts-timeline__files">
            {row.sameAs.files.map((name) => (
              <li key={name}>
                <span className="attempts-timeline__file-name">{name}</span>
                <span className="attempts-timeline__eq">identical</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </details>
  )
}

function Attempt({ row, previous, since, last, timeZone }) {
  const live = row.state === 'queued' || row.state === 'running'
  const verdict = own(VERDICT, row.review.verdict) ?? VERDICT.none
  const when = spanText(row, timeZone)
  const stats = [
    filesText(row.diff),
    row.diff.truncatedFiles > 0 ? 'some files too large to compare' : null,
    row.turns != null ? formatTurns(row.turns) : null,
    row.durationMs ? `${formatDuration(row.durationMs)}${row.state === 'running' ? ' so far' : ''}` : null,
  ].filter(Boolean)
  return (
    <li className="attempts-timeline__att" data-testid={`attempt-row-${row.attempt}`} aria-label={`Attempt ${row.attempt}`}>
      <div className="attempts-timeline__rail">
        <div className={`attempts-timeline__num attempts-timeline__num--${numClass(row)}`}>{row.attempt}</div>
        {!last && <div className="attempts-timeline__line" />}
      </div>
      <div className="attempts-timeline__body">
        <div className="attempts-timeline__top">
          <TriggerChip trigger={row.trigger} />
          {own(STATE, row.state) && <Pill className={row.state}>{STATE[row.state]}</Pill>}
          {!live && <Pill className={verdict.className}>{verdict.text}</Pill>}
          {when && <span className="attempts-timeline__when">{when}</span>}
        </div>
        {previous && <Inputs row={row} previous={previous} />}
        {!live && (
          <div className="attempts-timeline__result">
            <span className="attempts-timeline__k">Result</span>
            {row.result}
            {row.resumed && (row.result === 'Stopped by a guardrail rule' ? ', then resumed' : ' (after a guardrail stop, resumed)')}
          </div>
        )}
        {row.review.summary && <div className="attempts-timeline__review">Code + QA review: {row.review.summary}</div>}
        <Flags row={row} />
        {stats.length > 0 && (
          <div className="attempts-timeline__stats">
            {stats.map((s) => (
              <span key={s}>{s}</span>
            ))}
          </div>
        )}
        <WhatChanged row={row} since={since} />
      </div>
    </li>
  )
}

// The banner over the rows when an attempt undid the owner's own send-back.
function Banner({ rows }) {
  const row = rows.findLast((r) => r.reverts?.undoesSendBack)
  if (!row) return null
  const reverted = rows.find((r) => r.attempt === row.reverts.attempt)
  return (
    <div className="attempts-timeline__banner" role="note">
      <span aria-hidden="true">⚠</span>
      <div>
        <b>
          Attempt {row.attempt} undid your send-back in attempt {row.reverts.attempt}.
        </b>
        {row.sameAs && ` It ended with the same result as attempt ${row.sameAs.attempt}.`}
        {reverted?.trigger.reason && <p>You asked for “{reverted.trigger.reason}”.</p>}
      </div>
    </div>
  )
}

export default function AttemptsTimeline({ itemId, attemptHint, refreshKey, timeZone }) {
  const [state, setState] = useState({ status: 'loading', rows: [] })
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    let live = true
    setState((s) => (s.status === 'ok' ? s : { status: 'loading', rows: [] }))
    Promise.resolve()
      .then(() => getItemAttempts(itemId))
      .then((data) => live && setState({ status: 'ok', rows: Array.isArray(data?.attempts) ? data.attempts : [] }))
      .catch(() => live && setState({ status: 'error', rows: [] }))
    return () => {
      live = false
    }
  }, [itemId, refreshKey, retry])

  const head = (count, totals) => (
    <div className="attempts-timeline__head">
      <h4 className="attempts-timeline__title">Attempts ({count})</h4>
      {totals && <span className="attempts-timeline__totals">{totals}</span>}
    </div>
  )

  if (state.status === 'loading') {
    return (
      <section className="attempts-timeline" aria-label="Attempts" aria-busy="true">
        {head(attemptHint)}
        {[80, 62, 72].map((w) => (
          <div key={w} className="attempts-timeline__skel" style={{ width: `${w}%` }} />
        ))}
      </section>
    )
  }
  if (state.status === 'error') {
    return (
      <section className="attempts-timeline" aria-label="Attempts">
        <div className="attempts-timeline__err" role="alert">
          <span aria-hidden="true">✕</span>
          <div>
            <b>Couldn’t load earlier attempts.</b>
            <p>The current attempt is shown above. Earlier attempts are still stored.</p>
            <button type="button" className="btn-outline" onClick={() => setRetry((n) => n + 1)}>
              Try again
            </button>
          </div>
        </div>
      </section>
    )
  }

  const rows = state.rows
  if (rows.length < 2) return null
  const turns = rows.filter((r) => r.turns != null)
  const totalMs = rows.reduce((n, r) => n + (r.durationMs || 0), 0)
  const totals = [turns.length ? formatTurns(turns.reduce((n, r) => n + r.turns, 0)) : null, totalMs ? `${formatDuration(totalMs)} total` : null]
    .filter(Boolean)
    .join(' · ')
  return (
    <section className="attempts-timeline" aria-label="Attempts">
      {head(rows.length, totals)}
      <Banner rows={rows} />
      <ol className="attempts-timeline__list" aria-label="Implement attempts">
        {rows.map((row, i) => (
          <Attempt
            key={row.attempt}
            row={row}
            previous={i > 0 ? rows[i - 1] : null}
            since={rows.slice(0, i).findLast((r) => r.diff.status !== 'no_code')?.attempt ?? null}
            last={i === rows.length - 1}
            timeZone={timeZone}
          />
        ))}
      </ol>
    </section>
  )
}
