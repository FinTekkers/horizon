import { Fragment, useEffect, useRef, useState } from 'react'
import { PRIORITIES } from '../../../domain/js/priorities.js'
import { ITEM_KIND_INFO, LANES, laneOf } from '../../../domain/js/lifecycle.js'
import { unmetRefs } from '../../../domain/js/planDraft.js'
import { getPlanDraft, savePlanDraft } from '../api'
import { itemHref } from './DependencyBadge'

// HZ-449: a Plan's one items table, in both of its states. Before filing it
// is the Approve & file card's editable table: each row's Edit opens its
// draft for editing, and every save sends the whole draft to the server
// (PUT /api/items/:id/plan-draft), which re-validates it. After filing the
// same table is read-only, and its last column is "Filed as": each draft's
// real key. The server is the only judge of both: `editable` and `filed`
// come from GET /plan-draft, never from the item's cursor.
//
// HZ-991: at the gate (`choosing`) each row has a File box, ticked by
// default; unticking holds the draft on the Plan with its text. A draft
// outside the Plan's scope (`outside`) can't be ticked: it is held for its
// project. Unticking reports `choice` up (App sends its subset with the
// approval): { held, subset, file, heldCount, other, blocked } — null while
// every in-scope draft is ticked. After filing, a held draft's "Filed as"
// reads `held` (`held` from GET /plan-draft).

const STALE_NOTE = 'Draft changed in another tab — reloaded'
const SAVE_ERRORS = {
  pin_needed: 'Enter your gate PIN to save the draft.',
  human_gate_key_required: 'The gate PIN was not accepted — the draft was not saved.',
  not_editable: 'The draft can no longer be edited.',
  run_active: 'A step is running on this Plan — try again when it finishes.',
  network: 'The server did not answer — the draft was not saved.',
}

const short = (repo) => repo.split('/').pop()
const toLines = (text) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
const toList = (text) =>
  text
    .split(',')
    .map((dep) => dep.trim())
    .filter(Boolean)

// The form's text for one draft.
function formOf(d) {
  return {
    title: d.title,
    outcome: d.outcome,
    metric: d.metric.join('\n'),
    guardrails: d.guardrails.join('\n'),
    must_also_cover: d.must_also_cover.join('\n'),
    depends_on: d.depends_on.join(', '),
    priority: d.priority ?? '',
    kind: d.kind ?? '',
    trivial: d.lane !== undefined,
  }
}

// The draft the form describes. Optional fields left empty stay absent.
function draftOf(d, form) {
  const { priority: _p, kind: _k, lane: _l, ...rest } = d
  const lane = form.trivial ? LANES[0] : null
  return {
    ...rest,
    title: form.title.trim(),
    outcome: form.outcome.trim(),
    metric: toLines(form.metric),
    guardrails: toLines(form.guardrails),
    must_also_cover: toLines(form.must_also_cover),
    depends_on: toList(form.depends_on),
    ...(form.priority ? { priority: form.priority } : {}),
    ...(form.kind ? { kind: form.kind } : {}),
    ...(lane ? { lane } : {}),
  }
}

// The whole draft without row `id`, and without it in any other row's
// dependencies.
export function dropRow(doc, id) {
  return {
    ...doc,
    items: doc.items.filter((d) => d.id !== id).map((d) => ({ ...d, depends_on: d.depends_on.filter((dep) => dep !== id) })),
  }
}

function Field({ label, children }) {
  return (
    <label className="field" style={{ display: 'block' }}>
      <div className="field__label">{label}</div>
      {children}
    </label>
  )
}

// The approval's choice when the drafts in `heldIds` are unticked, or null
// when none is: what App sends and the gate's button and dialog show.
export function choiceOf(doc, outside, filed, heldIds) {
  if (heldIds.size === 0) return null
  const inScope = doc.items.filter((d) => !Object.hasOwn(outside, d.id))
  const file = inScope.filter((d) => !heldIds.has(d.id))
  const filedIds = new Set(Object.keys(filed).filter((id) => filed[id].key))
  const [blocked = null] = unmetRefs(doc, new Set(file.map((d) => d.id)), filedIds)
  return {
    held: [...heldIds],
    subset: file.map((d) => Number(d.id.slice(1))),
    file: file.map(({ id, title }) => ({ id, title })),
    heldCount: inScope.length - file.length,
    other: Object.entries(outside).map(([id, o]) => ({ id, projectName: o.projectName })),
    blocked,
  }
}

const heldFor = (o) => (o?.projectName ? `Held for ${o.projectName}` : 'Held — not in this Plan’s scope')

function EditRow({ draft, busy, colSpan, onSave, onDrop, onCancel }) {
  const [form, setForm] = useState(() => formOf(draft))
  const set = (name) => (e) => setForm({ ...form, [name]: e.target.type === 'checkbox' ? e.target.checked : e.target.value })
  // The trivial lane is a change's only: offered for a change, kept off otherwise.
  const laneKind = laneOf({ kind: form.kind || 'change', lane: LANES[0] })
  return (
    <tr>
      <td colSpan={colSpan}>
        <form
          aria-label={`Edit ${draft.id}`}
          onSubmit={(e) => {
            e.preventDefault()
            onSave(draftOf(draft, laneKind ? form : { ...form, trivial: false }))
          }}
        >
          <Field label="Title">
            <input className="field__input" value={form.title} onChange={set('title')} />
          </Field>
          <Field label="Outcome">
            <textarea className="field__input field__textarea" value={form.outcome} onChange={set('outcome')} />
          </Field>
          <Field label="Success metric (one per line)">
            <textarea className="field__input field__textarea field__textarea--short" value={form.metric} onChange={set('metric')} />
          </Field>
          <Field label="Guardrails (one per line)">
            <textarea className="field__input field__textarea field__textarea--short" value={form.guardrails} onChange={set('guardrails')} />
          </Field>
          <Field label="Must also cover (one per line)">
            <textarea className="field__input field__textarea field__textarea--short" value={form.must_also_cover} onChange={set('must_also_cover')} />
          </Field>
          <Field label="Depends on (#n or an existing key, comma-separated)">
            <input className="field__input" value={form.depends_on} onChange={set('depends_on')} />
          </Field>
          <Field label="Priority">
            <select className="field__input" value={form.priority} onChange={set('priority')}>
              <option value="">The Plan's priority</option>
              {PRIORITIES.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Kind">
            <select className="field__input" value={form.kind} onChange={set('kind')}>
              <option value="">{ITEM_KIND_INFO[0].label} (default)</option>
              {ITEM_KIND_INFO.map((k) => (
                <option key={k.kind} value={k.kind}>
                  {k.label}
                </option>
              ))}
            </select>
          </Field>
          {laneKind && (
            <label className="field" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <input type="checkbox" checked={form.trivial} onChange={set('trivial')} />
              <span className="field__label" style={{ margin: 0 }}>
                {laneKind} lane
              </span>
            </label>
          )}
          <div className="step-card__actions">
            <button type="submit" className="btn-gate-approve" disabled={busy} aria-busy={busy || undefined}>
              Save
            </button>
            <button type="button" className="btn-gate-feedback" disabled={busy} onClick={onCancel}>
              Cancel
            </button>
            <button type="button" className="btn-gate-reject" disabled={busy} onClick={onDrop}>
              Drop row
            </button>
          </div>
        </form>
      </td>
    </tr>
  )
}

export default function PlanItemsTable({ item, choosing = false, choice = null, onChoice }) {
  const [draft, setDraft] = useState(null)
  const [editing, setEditing] = useState(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState(null)
  const saving = useRef(false)
  const { id, cursor, paused } = item

  const load = () =>
    getPlanDraft(id).then(
      (next) => setDraft(next),
      () => setDraft(null),
    )
  // Again whenever the item moves, so the table turns read-only once filed.
  useEffect(() => {
    let open = true
    getPlanDraft(id).then(
      (next) => open && setDraft(next),
      () => open && setDraft(null),
    )
    return () => {
      open = false
    }
  }, [id, cursor, paused])

  if (!draft) return null
  const filed = draft.filed ?? {}
  const outside = draft.outside ?? {}
  const held = draft.held ?? {}
  // HZ-991: an approval that held every draft filed none, and is filed all the same.
  const isFiled = Object.keys(filed).length > 0 || Object.keys(held).length > 0
  const keyOf = (ref) => (Object.hasOwn(filed, ref) && filed[ref].key) || ref
  const choose = choosing && !isFiled && typeof onChoice === 'function'
  const heldIds = new Set(choose ? (choice?.held ?? []) : [])
  const inScope = draft.doc.items.filter((d) => !Object.hasOwn(outside, d.id))
  const fileCount = inScope.filter((d) => !heldIds.has(d.id)).length
  const otherCount = Object.values(outside).filter((o) => o.reason === 'other_project').length
  const awayCount = draft.doc.items.length - inScope.length - otherCount
  const report = (ids) => onChoice(choiceOf(draft.doc, outside, filed, ids))
  const toggle = (id) => {
    const next = new Set(heldIds)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    report(next)
  }
  const columns = choose ? 8 : 6

  const save = (doc) => {
    if (saving.current) return
    saving.current = true
    setBusy(true)
    setMessage(null)
    savePlanDraft(id, draft.version, doc)
      .then(
        (saved) => {
          setDraft({ ...draft, version: saved.version, doc: saved.doc })
          setEditing(null)
          // A changed draft starts the choice over: every in-scope draft ticked.
          if (choose) onChoice(null)
        },
        (err) => {
          if (err?.message === 'stale_version') {
            setEditing(null)
            setMessage({ kind: 'status', text: STALE_NOTE })
            return load()
          }
          const detail = err?.errors?.[0]?.message
          setMessage({ kind: 'alert', text: detail || SAVE_ERRORS[err?.message] || 'The draft was not saved — try again.' })
          return undefined
        },
      )
      .finally(() => {
        saving.current = false
        setBusy(false)
      })
  }

  return (
    <div style={{ marginTop: 12 }}>
      {message && (
        <div role={message.kind} className={message.kind === 'alert' ? 'field__error' : 'field__help'} style={{ marginBottom: 8 }}>
          {message.text}
        </div>
      )}
      <div style={{ overflowX: 'auto' }}>
        <table className="data-table" aria-label="Plan items">
          <thead>
            <tr>
              {choose && <th scope="col">File</th>}
              <th scope="col">#</th>
              <th scope="col">Repo</th>
              <th scope="col">Title</th>
              <th scope="col">Depends on</th>
              <th scope="col">Must also cover</th>
              {choose && <th scope="col">On approval</th>}
              <th scope="col">{isFiled ? 'Filed as' : 'Edit'}</th>
            </tr>
          </thead>
          <tbody>
            {draft.doc.items.map((d) => {
              const away = Object.hasOwn(outside, d.id) ? outside[d.id] : null
              const isHeld = !away && heldIds.has(d.id)
              return (
                <Fragment key={d.id}>
                  <tr className={away || isHeld ? 'plan-items__row--held' : undefined}>
                    {choose && (
                      <td>
                        <input
                          type="checkbox"
                          className="plan-items__file"
                          aria-label={`File ${d.id}`}
                          checked={!away && !isHeld}
                          disabled={!!away || busy}
                          onChange={() => toggle(d.id)}
                        />
                      </td>
                    )}
                    <td>
                      <code>{d.id}</code>
                    </td>
                    <td title={d.repo}>
                      {short(d.repo)}
                      {away && <div className="plan-items__sub">Not in this Plan’s scope</div>}
                    </td>
                    <td>{d.title}</td>
                    <td>
                      <code>{d.depends_on.length ? d.depends_on.map(isFiled ? keyOf : (dep) => dep).join(', ') : '—'}</code>
                    </td>
                    <td>{d.must_also_cover.length ? d.must_also_cover.join('; ') : '—'}</td>
                    {choose && (
                      <td>
                        {away ? (
                          <>
                            {heldFor(away)}
                            {away.projectName && <div className="plan-items__sub">Offered to {away.projectName}’s agent</div>}
                          </>
                        ) : isHeld ? (
                          'Held'
                        ) : (
                          'File now'
                        )}
                      </td>
                    )}
                    <td>
                      {isFiled ? (
                        filed[d.id]?.key ? (
                          <a href={itemHref(filed[d.id].key)}>{filed[d.id].key}</a>
                        ) : Object.hasOwn(held, d.id) ? (
                          <span className="plan-members__chip plan-members__chip--held">
                            held{held[d.id].projectName ? ` · ${held[d.id].projectName}` : ''}
                          </span>
                        ) : (
                          <span className="field__error" style={{ margin: 0 }}>
                            {filed[d.id]?.error || 'Not filed yet'}
                          </span>
                        )
                      ) : (
                        <button
                          type="button"
                          className="btn-step-feedback"
                          disabled={!draft.editable || busy || editing !== null}
                          aria-label={`Edit ${d.id}`}
                          onClick={() => {
                            setMessage(null)
                            setEditing(d.id)
                          }}
                        >
                          Edit
                        </button>
                      )}
                    </td>
                  </tr>
                  {editing === d.id && !isFiled && (
                    <EditRow
                      draft={d}
                      busy={busy}
                      colSpan={columns}
                      onSave={(next) => save({ ...draft.doc, items: draft.doc.items.map((x) => (x.id === d.id ? next : x)) })}
                      onDrop={() => save(dropRow(draft.doc, d.id))}
                      onCancel={() => setEditing(null)}
                    />
                  )}
                </Fragment>
              )
            })}
          </tbody>
        </table>
      </div>
      {choose && (
        <div className="plan-items__choice">
          <div className="plan-items__counts">
            <strong>
              File {fileCount} of {inScope.length} in scope
            </strong>
            {inScope.length - fileCount > 0 && ` · ${inScope.length - fileCount} held`}
            {otherCount > 0 && ` · ${otherCount} held for another project`}
            {awayCount > 0 && ` · ${awayCount} held outside this Plan’s scope`}
          </div>
          <div className="plan-items__choice-actions">
            <button type="button" className="btn-outline" disabled={busy || heldIds.size === 0} onClick={() => onChoice(null)}>
              Choose all in scope
            </button>
            <button
              type="button"
              className="btn-outline"
              disabled={busy || fileCount === 0}
              onClick={() => report(new Set(inScope.map((d) => d.id)))}
            >
              Hold all
            </button>
          </div>
          {choice?.blocked && (
            <div role="alert" className="field__error">
              {choice.blocked.id} needs {choice.blocked.needs.join(', ')}, which would be held. File it too, or hold {choice.blocked.id}.
            </div>
          )}
          {fileCount === 0 && inScope.length > 0 && (
            <div className="field__help">Every in-scope draft is held. Approving files nothing now and keeps all {draft.doc.items.length} on the Plan.</div>
          )}
          <div className="field__help">A held draft keeps its text on the Plan. File it later from the Plan’s item list.</div>
        </div>
      )}
    </div>
  )
}
