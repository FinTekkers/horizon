import { useCallback, useEffect, useState } from 'react'
import { PLAN_REVISION_FIELDS } from '../../../domain/js/planRevision.js'
import { parseStoredUtc } from '../../../domain/js/runTime.js'
import { createPlanRevision, getPlanRevisions } from '../api'

// HZ-988: a Plan's Revisions panel — every change of direction on its
// outcome, changes list, metric and guardrails, newest first, each with its
// author, time and the fields it changed against the revision before. The
// diff shown is the one stored with the revision (GET
// /api/items/:id/plan-revisions); nothing here works one out. Record
// revision sends {}, so it snapshots the Plan as it stands — it is never an
// edit form, and a revision never edits an item.

const FIELD_LABELS = { outcome: 'Outcome', changes: 'Changes list', metric: 'Metric', guardrails: 'Guardrails' }
const SUBTITLE = 'Every change of direction on this Plan, newest first.'
const RECORD_ERRORS = {
  pin_needed: 'Enter your gate PIN to record a revision.',
  human_gate_key_required: 'The gate PIN was not accepted — no revision was recorded.',
  network: 'The server did not answer, so no revision was recorded.',
}

const linesOf = (value) => (Array.isArray(value) ? value : String(value ?? '').split('\n').filter((line) => line.trim()))

// The rows of a line diff from `oldLines` to `newLines`, in order: each kept
// line once (' '), each removed one ('-') and each added one ('+').
export function lineDiff(oldLines, newLines) {
  const n = oldLines.length
  const m = newLines.length
  const lcs = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = oldLines[i] === newLines[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
    }
  }
  const rows = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      rows.push({ op: ' ', text: oldLines[i++] })
      j++
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) rows.push({ op: '-', text: oldLines[i++] })
    else rows.push({ op: '+', text: newLines[j++] })
  }
  while (i < n) rows.push({ op: '-', text: oldLines[i++] })
  while (j < m) rows.push({ op: '+', text: newLines[j++] })
  return rows
}

function initialsOf(name) {
  const words = String(name ?? '').trim().split(/\s+/).filter(Boolean)
  if (words.length === 0) return '?'
  return (words.length === 1 ? words[0].slice(0, 2) : words[0][0] + words[1][0]).toUpperCase()
}

const timeText = (stored) => {
  const ms = parseStoredUtc(stored)
  if (ms === null) return stored ?? ''
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(ms)
}

const OP_LABEL = { ' ': 'unchanged', '-': 'removed', '+': 'added' }
const OP_MARK = { ' ': '·', '-': '−', '+': '+' }

function DiffLines({ rows }) {
  return (
    <ul className="plan-revisions__lines">
      {rows.map((row, k) => (
        <li key={k} className={`plan-revisions__line plan-revisions__line--${OP_LABEL[row.op]}`}>
          <span className="plan-revisions__mark" aria-label={OP_LABEL[row.op]}>
            {OP_MARK[row.op]}
          </span>
          {row.op === '-' ? <del>{row.text}</del> : row.op === '+' ? <ins>{row.text}</ins> : <span>{row.text}</span>}
        </li>
      ))}
    </ul>
  )
}

function FieldDiff({ field, change, against }) {
  return (
    <div className="plan-revisions__field">
      <div className="plan-revisions__field-label">
        {FIELD_LABELS[field]} <span className="plan-revisions__against">against r{against}</span>
      </div>
      <DiffLines rows={lineDiff(linesOf(change.old), linesOf(change.new))} />
    </div>
  )
}

function FirstRevision({ revision }) {
  return (
    <>
      <p className="plan-revisions__note">Revision 1 records the Plan as it stood. It has no diff, and the Plan’s fields were not changed.</p>
      {PLAN_REVISION_FIELDS.map((field) => (
        <div className="plan-revisions__field" key={field}>
          <div className="plan-revisions__field-label">{FIELD_LABELS[field]}</div>
          <DiffLines rows={linesOf(revision[field]).map((text) => ({ op: ' ', text }))} />
        </div>
      ))}
    </>
  )
}

function RevisionRow({ revision, open }) {
  const changed = PLAN_REVISION_FIELDS.filter((field) => Object.hasOwn(revision.diff, field))
  const first = revision.revision === 1
  return (
    <li className="plan-revisions__item">
      <details className="plan-revisions__details" open={open}>
        <summary className="plan-revisions__summary">
          <span className="plan-revisions__num">r{revision.revision}</span>
          <span className="plan-revisions__avatar" aria-hidden="true">
            {initialsOf(revision.createdBy)}
          </span>
          <span className="plan-revisions__author">{revision.createdBy}</span>
          <time className="plan-revisions__time" dateTime={revision.createdAt}>
            {timeText(revision.createdAt)}
          </time>
          <span className="plan-revisions__chips">
            {first ? (
              <span className="plan-revisions__chip plan-revisions__chip--first">First revision · 4 fields recorded</span>
            ) : (
              changed.map((field) => (
                <span className="plan-revisions__chip" key={field}>
                  {FIELD_LABELS[field]}
                </span>
              ))
            )}
          </span>
        </summary>
        <div className="plan-revisions__body">
          {first ? (
            <FirstRevision revision={revision} />
          ) : (
            changed.map((field) => <FieldDiff key={field} field={field} change={revision.diff[field]} against={revision.revision - 1} />)
          )}
        </div>
      </details>
    </li>
  )
}

export default function PlanRevisions({ item }) {
  const [state, setState] = useState({ status: 'loading', revisions: [] })
  const [recording, setRecording] = useState(false)
  const [message, setMessage] = useState(null)

  const load = useCallback(() => {
    let live = true
    setState((s) => ({ ...s, status: 'loading' }))
    Promise.resolve()
      .then(() => getPlanRevisions(item.id))
      .then(
        (revisions) => live && setState({ status: 'loaded', revisions: revisions ?? [] }),
        () => live && setState({ status: 'error', revisions: [] }),
      )
    return () => {
      live = false
    }
  }, [item.id])

  useEffect(() => load(), [load])

  async function record() {
    setRecording(true)
    setMessage(null)
    try {
      const result = await createPlanRevision(item.id, {})
      setMessage(
        result.created
          ? { kind: 'status', text: `Revision ${result.revision} recorded. No item was edited.` }
          : { kind: 'status', text: `Nothing has changed since revision ${result.revision}, so no revision was recorded.` },
      )
      load()
    } catch (err) {
      setMessage({ kind: 'alert', text: RECORD_ERRORS[err.message] ?? 'No revision was recorded.' })
    } finally {
      setRecording(false)
    }
  }

  const { status, revisions } = state
  const titleId = `plan-revisions-title-${item.id}`
  const empty = status === 'loaded' && revisions.length === 0
  return (
    <section className="panel plan-revisions" aria-labelledby={titleId}>
      <div className="plan-revisions__head">
        <div>
          <h2 className="panel__title" id={titleId}>
            Revisions
          </h2>
          <p className="plan-revisions__subtitle">
            {SUBTITLE}
            {revisions.length > 0 && ' Revisions are append-only: none is edited or deleted, and none edits an item.'}
          </p>
        </div>
        {revisions.length > 0 && (
          <button type="button" className="btn-outline" onClick={record} disabled={recording}>
            Record revision
          </button>
        )}
      </div>
      {message && (
        <div role={message.kind} className={message.kind === 'alert' ? 'field__error' : 'field__help'}>
          {message.text}
        </div>
      )}
      {status === 'loading' && revisions.length === 0 && <p className="plan-revisions__note">Loading revisions…</p>}
      {status === 'error' && (
        <div className="plan-revisions__state">
          <p className="plan-revisions__note">The server did not answer, so revisions could not be loaded. The Plan itself is unaffected.</p>
          <button type="button" className="btn-outline" onClick={load}>
            Try again
          </button>
        </div>
      )}
      {empty && (
        <div className="plan-revisions__state">
          <p className="plan-revisions__empty-title">No revisions yet</p>
          <p className="plan-revisions__note">
            Record revision 1 to keep this Plan’s current outcome, changes list, metric and guardrails. Nothing on the Plan changes.
          </p>
          <button type="button" className="btn-outline" onClick={record} disabled={recording}>
            Record revision 1
          </button>
        </div>
      )}
      {revisions.length > 0 && (
        <>
          <ol className="plan-revisions__list" aria-label="Plan revisions">
            {revisions.map((revision, k) => (
              <RevisionRow key={revision.revision} revision={revision} open={k < 2} />
            ))}
          </ol>
          <p className="plan-revisions__info">
            Edits to the drafts in <strong>Items</strong> are versioned on their own and do not create a revision. A revision never files or
            edits an item; only an approved change set does.
          </p>
        </>
      )}
    </section>
  )
}
