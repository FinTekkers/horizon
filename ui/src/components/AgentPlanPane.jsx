import { useEffect, useState } from 'react'
import { getChangeSet, getPlanChangeSets, getPlanDraft, getPlanRevisions } from '../api'
import { APPROVE_FILE_GATE_INDEX, STEPS, gateStepIndexes } from '../../../domain/js/lifecycle.js'
import FileItemsSheet from './FileItemsSheet'

// HZ-993: the Agent screen's live Plan — its revision, where it is in its
// gates, and every draft item with its state and proposed change. Read from
// the Plan's own routes (plan-draft, plan-revisions, plan-change-sets), so it
// shows exactly what the Plan page shows. Its one primary action is File
// items…, which opens the PIN sheet; the ⋯ menu holds the rest.
//
// An item's state: Filed once it is on the Board — filed from this draft, or
// the member the draft revises — else Held, until it is filed. Its proposed
// change: the latest unapplied change set's line for it, New for a draft not
// filed yet, else No change.

const PLAN_GATES = gateStepIndexes(STEPS, 'plan')
const CHANGE_LABEL = { edit: 'Edit', send_back: 'Send back', follow_up: 'Follow-up' }
const FIELD_LABEL = { desc: 'outcome', metric: 'success metric', guardrails: 'guardrails' }
const FILEABLE_HOLDS = new Set(['not_chosen', 'needs_held'])

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

// The latest change set while it still waits for the owner, else null.
export function pendingChangeSet(set) {
  if (!set || !set.latest || set.lines.length === 0 || set.approval?.state === 'consumed') return null
  return set
}

// The Plan's draft, revisions and latest change set, read again whenever
// `refreshKey` changes. { status: 'none' } with no Plan.
export function useLivePlan(planId, refreshKey) {
  const [state, setState] = useState({ status: 'loading', planId })
  useEffect(() => {
    if (!planId) return undefined
    let live = true
    Promise.all([
      getPlanDraft(planId),
      getPlanRevisions(planId),
      getPlanChangeSets(planId).then((sets) => (sets?.length ? getChangeSet(planId, sets[0].contentHash).catch(() => null) : null)),
    ]).then(
      ([draft, revisions, latestSet]) => live && setState({ status: 'loaded', planId, draft, revisions, latestSet }),
      () => live && setState({ status: 'error', planId }),
    )
    return () => {
      live = false
    }
  }, [planId, refreshKey])
  if (!planId) return { status: 'none', planId: null }
  return state.planId === planId ? state : { status: 'loading', planId }
}

// One row per draft: { id, key, title, state, change }.
export function planRows(draft, pending, items) {
  if (!draft) return []
  const lines = new Map((pending?.lines ?? []).map((line) => [line.item, line]))
  const byId = new Map(items.map((it) => [it.id, it]))
  return draft.doc.items.map((d) => {
    const filedKey = draft.filed?.[d.id]?.status === 'filed' ? draft.filed[d.id].key : null
    const key = filedKey ?? d.revises ?? null
    const line = key ? lines.get(key) : null
    const onBoard = key ? byId.get(key) : null
    let change
    if (line) {
      const detail = line.type === 'edit' ? line.fields.map((f) => FIELD_LABEL[f] ?? f).join(', ') : line.type === 'send_back' ? `to ${line.target}` : 'a follow-up item'
      change = { kind: line.type === 'follow_up' ? 'add' : 'edit', label: CHANGE_LABEL[line.type], text: detail }
    } else if (key) {
      change = { kind: 'keep', label: 'No change', text: onBoard?.currentStep?.label ? `On the Board · ${onBoard.currentStep.label}` : 'On the Board' }
    } else {
      change = { kind: 'add', label: 'New', text: d.depends_on?.length ? `Waits on ${d.depends_on.join(', ')}.` : d.outcome }
    }
    return { id: d.id, key, title: d.title, state: key ? 'filed' : 'held', change }
  })
}

// What File items… files now: 'approve' at Approve & file (every in-scope
// draft not filed), 'held' after it (the held drafts it may file), or null.
export function fileableDrafts(plan, draft) {
  if (!draft) return { mode: null, drafts: [] }
  const titleOf = new Map(draft.doc.items.map((d) => [d.id, d.title]))
  const asDraft = (id) => ({ id, seq: Number(id.slice(1)), title: titleOf.get(id) ?? '' })
  if (plan.cursor === APPROVE_FILE_GATE_INDEX) {
    const ids = draft.doc.items
      .map((d) => d.id)
      .filter((id) => draft.filed?.[id]?.status !== 'filed' && !Object.hasOwn(draft.outside ?? {}, id))
    return { mode: ids.length ? 'approve' : null, drafts: ids.map(asDraft) }
  }
  const held = Object.entries(draft.held ?? {})
    .filter(([id, h]) => FILEABLE_HOLDS.has(h.reason) && draft.filed?.[id]?.status !== 'filed')
    .map(([id]) => id)
  return { mode: held.length ? 'held' : null, drafts: held.map(asDraft) }
}

function GateProgress({ plan }) {
  const at = PLAN_GATES.indexOf(plan.cursor)
  const passed = PLAN_GATES.filter((g) => g < plan.cursor).length
  return (
    <div className="plan__gates-wrap">
      <div className="plan__gates" aria-hidden="true">
        {PLAN_GATES.map((g, i) => (
          <span key={g} className={`plan__gate${i < passed || i === at ? ' plan__gate--on' : ''}`} />
        ))}
      </div>
      <div className="plan__gate-labels">
        {PLAN_GATES.map((g) => (g === plan.cursor ? <b key={g}>{STEPS[g].label}</b> : <span key={g}>{STEPS[g].label}</span>))}
      </div>
    </div>
  )
}

function PlanMenu({ planId, onOpenItem }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="usermenu">
      <button type="button" className="btn-dots" aria-label="Plan actions" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        ⋯
      </button>
      {open && (
        <>
          <div className="usermenu__scrim" onClick={() => setOpen(false)} />
          <div className="usermenu__menu" role="menu" aria-label="Plan actions">
            <button
              type="button"
              role="menuitem"
              className="usermenu__item"
              onClick={() => {
                setOpen(false)
                onOpenItem(planId)
              }}
            >
              Open the Plan page
            </button>
          </div>
        </>
      )}
    </div>
  )
}

// A stored Plan. `plan` is its board item, `live` its useLivePlan reading and
// `items` every board item, for the filed items' steps.
function StoredPlan({ plan, live, items, compact, openSheet, onSheetChange, onRefresh, onOpenItem }) {
  const [notice, setNotice] = useState(null)
  const loaded = live.status === 'loaded'
  const revision = loaded ? (live.revisions[0]?.revision ?? null) : null
  const pending = loaded ? pendingChangeSet(live.latestSet) : null
  const rows = loaded ? planRows(live.draft, pending, items) : []
  const fileable = loaded ? fileableDrafts(plan, live.draft) : { mode: null, drafts: [] }
  const gateNo = PLAN_GATES.indexOf(plan.cursor)
  const held = rows.filter((r) => r.state === 'held').length

  return (
    <>
      <div className="plan__head">
        <div className="plan__top">
          <div className="plan__name">{plan.title}</div>
          {!compact && <span className="plan__id">{plan.id}</span>}
          <PlanMenu planId={plan.id} onOpenItem={onOpenItem} />
        </div>
        <div className="plan__chips">
          {loaded && <span className="status-pill status-pill--rev">{revision ? `Revision ${revision}` : 'No revision yet'}</span>}
          {gateNo >= 0 ? (
            <span className="status-pill status-pill--gate">
              <span className="status-pill__dot" />
              Gate {gateNo + 1} of {PLAN_GATES.length} · {STEPS[plan.cursor].label}
            </span>
          ) : (
            <span className="status-pill status-pill--none">{plan.currentStep?.label ?? 'Closed'}</span>
          )}
          {pending && <span className="status-pill status-pill--draft">{plural(pending.lines.length, 'proposed change')}</span>}
        </div>
        {!compact && <GateProgress plan={plan} />}
      </div>
      <div className="plan__body">
        {notice && (
          <div className="banner banner--ok" role="status">
            {notice}
          </div>
        )}
        {live.status === 'loading' && <p className="agent__meta">Loading the Plan…</p>}
        {live.status === 'error' && (
          <div className="banner banner--error" role="alert">
            The Plan could not be loaded. Reload to try again.
          </div>
        )}
        {loaded && !live.draft && (
          <div className="empty">
            <div className="empty__title">No items drafted yet</div>
            <div className="empty__text">The Plan drafts its items at its Draft items step. They appear here with their state.</div>
          </div>
        )}
        {rows.length > 0 && (
          <>
            <div className="plan__section">
              <span>Items</span>
              <span>
                {held} held · {rows.length - held} filed
              </span>
            </div>
            <ul className="plan__items" aria-label="Plan items">
              {rows.map((row) => (
                <li key={row.id} className="pitem">
                  <div className="pitem__row">
                    <span className="pitem__key">{row.key ?? row.id}</span>
                    <span className="pitem__title">{row.title}</span>
                    <span className={`status-pill status-pill--${row.state}`}>
                      <span className="status-pill__dot" />
                      {row.state === 'filed' ? 'Filed' : 'Held'}
                    </span>
                  </div>
                  <div className="pitem__change">
                    <span className={`chg chg--${row.change.kind}`}>{row.change.label}</span>
                    <span className="pitem__change-text">{row.change.text}</span>
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
      <div className="plan__foot">
        {!compact && (
          <span className="plan__foot-note">{fileable.mode || !loaded ? 'Filing asks for your PIN.' : 'Filing opens at Approve & file.'}</span>
        )}
        <button type="button" className="btn-primary" disabled={!fileable.mode} onClick={() => onSheetChange(true)}>
          File items…
        </button>
      </div>
      {openSheet && fileable.mode && (
        <FileItemsSheet
          planId={plan.id}
          drafts={fileable.drafts}
          mode={fileable.mode}
          sheet={compact}
          onClose={() => onSheetChange(false)}
          onFiled={({ filed, held: kept }) => {
            onSheetChange(false)
            const ids = (seqs) => seqs.map((n) => `#${n}`).join(', ')
            setNotice(`Filed ${ids(filed)}.${kept.length ? ` ${ids(kept)} ${kept.length === 1 ? 'stays' : 'stay'} held.` : ''}`)
            onRefresh()
          }}
        />
      )}
    </>
  )
}

// The pane: a stored Plan, one just created that the board has not sent yet,
// the unsaved preview of the one being drafted in the conversation, or the
// empty state (`note` says why a Plan named in the URL is not shown).
export default function AgentPlanPane({ plan, live, waitingFor = null, note = null, preview, items, compact = false, openSheet, onSheetChange, onRefresh, onOpenItem }) {
  return (
    <aside className="agent__plan" aria-label="Plan">
      {plan ? (
        <StoredPlan
          plan={plan}
          live={live}
          items={items}
          compact={compact}
          openSheet={openSheet}
          onSheetChange={onSheetChange}
          onRefresh={onRefresh}
          onOpenItem={onOpenItem}
        />
      ) : waitingFor ? (
        <>
          <div className="plan__head">
            <div className="plan__top">
              <div className="plan__name">Plan {waitingFor}</div>
            </div>
          </div>
          <div className="plan__body">
            <p className="agent__meta">Loading the Plan…</p>
          </div>
        </>
      ) : preview ? (
        <>
          <div className="plan__head">
            <div className="plan__top">
              <div className="plan__name">{preview.title.trim() || 'New Plan'}</div>
              <span className="status-pill status-pill--none">Not saved</span>
            </div>
            <div className="agent__meta">Preview from the conversation. Nothing is stored until you create the Plan.</div>
          </div>
          <div className="plan__body">
            {[
              ['Outcome', preview.outcome],
              ['Success metric', preview.metric],
              ['Guardrails', preview.guardrails],
            ].map(([label, text]) => (
              <div key={label} className="pitem">
                <div className="plan__section">
                  <span>{label}</span>
                </div>
                <div className="pitem__change pitem__change--block">{text.trim() || 'Not written yet.'}</div>
              </div>
            ))}
          </div>
        </>
      ) : (
        <>
          <div className="plan__head">
            <div className="plan__top">
              <div className="plan__name">Plan</div>
              <span className="status-pill status-pill--none">None yet</span>
            </div>
          </div>
          <div className="plan__body">
            <div className="empty">
              <div className="empty__title">No Plan in this conversation</div>
              <div className="empty__text">{note ?? 'The live Plan appears here once you create it from the conversation.'}</div>
            </div>
          </div>
        </>
      )}
    </aside>
  )
}
