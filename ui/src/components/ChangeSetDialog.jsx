import { useCallback, useEffect, useState } from 'react'
import { applyChangeSet, approveChangeSet, getChangeSet, getPlanChangeSets } from '../api'

// HZ-990: a Plan's latest change set (HZ-989) — the panel under Revisions and
// the one-PIN approval dialog (a bottom sheet on a phone). The dialog loads
// the set itself, so the content-loss flags are on screen before the PIN field
// takes input: the field stays disabled while they load, when they fail to
// load, and until the owner ticks that they have read them. "Apply N changes"
// approves with the PIN (sent in that one request, never kept) and applies at
// once; a retry after a partial failure needs no PIN while the approval is live.

const TYPE_LABEL = { edit: 'Edit', send_back: 'Send back', follow_up: 'Follow-up' }
const FIELD_LABEL = { desc: 'outcome', metric: 'success metric', guardrails: 'guardrails' }
const FLAG_TEXT = { table: 'loses a table', reference: 'loses a reference value', owner_ruling: 'loses an owner ruling' }

const APPROVE_ERRORS = {
  human_gate_key_required: 'PIN incorrect. Nothing was approved.',
  set_pin_required: 'Enter your gate PIN. A 12h gate session does not cover change sets.',
  set_changed: 'The set changed after it was proposed. Nothing was approved.',
  approval_consumed: 'This set has already been applied.',
  cross_site_refused: 'This request was refused. Reload Horizon and try again.',
  network: 'The server did not answer. Nothing was approved.',
}
const APPLY_ERRORS = {
  approval_expired: 'The approval expired before the set was applied. Nothing more was applied.',
  approval_consumed: 'This set has already been applied.',
  no_approval: 'There is no live approval of yours for this set.',
  set_changed: 'The set changed after it was approved. Nothing was applied.',
  apply_in_progress: 'This set is being applied right now.',
  network: 'The server did not answer. Check the result before retrying.',
}

const shortHash = (hash) => `${hash.slice(0, 4)}…${hash.slice(-4)}`
const clock = (iso) => new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso))
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

function countsText(lines) {
  const n = (type) => lines.filter((l) => l.type === type).length
  return [
    n('edit') && plural(n('edit'), 'edit'),
    n('send_back') && plural(n('send_back'), 'send-back'),
    n('follow_up') && plural(n('follow_up'), 'follow-up'),
  ]
    .filter(Boolean)
    .join(' · ')
}

const lineDetail = (line) =>
  line.type === 'edit' ? line.fields.map((f) => FIELD_LABEL[f] ?? f).join(', ') : line.type === 'send_back' ? `to ${line.target}` : 'file a follow-up item'

function ChangeLine({ line, flags, skipped }) {
  return (
    <li className="change-set__line">
      <span className={`change-set__type change-set__type--${line.type}`}>{TYPE_LABEL[line.type]}</span>
      <span className="change-set__item">
        <span className="change-set__key">{line.item}</span> {line.title}
        <span className="change-set__detail"> — {lineDetail(line)}</span>
        {flags.map((f) => (
          <span className="change-set__flag" key={`${f.field}-${f.kind}`}>
            Content loss: {FIELD_LABEL[f.field] ?? f.field} {FLAG_TEXT[f.kind] ?? f.kind}
          </span>
        ))}
        {skipped && <span className="change-set__skip">Will be skipped: edited by hand since the proposal</span>}
      </span>
    </li>
  )
}

// HZ-993: `sheet` docks it to the bottom, as the Agent screen's phone sheet.
export function ChangeSetDialog({ planId, setHash, sheet = false, onClose, onApplied }) {
  const [state, setState] = useState({ status: 'loading', set: null })
  const [read, setRead] = useState(false)
  const [pin, setPin] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  useEffect(() => {
    let live = true
    Promise.resolve()
      .then(() => getChangeSet(planId, setHash))
      .then(
        (set) => live && setState({ status: 'loaded', set }),
        () => live && setState({ status: 'error', set: null }),
      )
    return () => {
      live = false
    }
  }, [planId, setHash])

  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && !busy) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose, busy])

  const { status, set } = state
  const flags = set?.flags ?? []
  const handEdited = new Set(set?.handEdited ?? [])
  const toApply = (set?.lines ?? []).filter((l) => !handEdited.has(l.item)).length
  const pinOpen = status === 'loaded' && (flags.length === 0 || read) && !busy

  async function submit(e) {
    e.preventDefault()
    if (!pinOpen || !pin) return
    setBusy(true)
    setError(null)
    try {
      await approveChangeSet(planId, setHash, { revision: set.revision, pin }).catch((err) => {
        // Approved already by this owner and still live: the apply decides.
        if (err.message !== 'already_approved') throw err
      })
    } catch (err) {
      setPin('')
      setBusy(false)
      setError(APPROVE_ERRORS[err.message] ?? 'Nothing was approved.')
      return
    }
    setPin('')
    let result = null
    let applyError = null
    try {
      result = await applyChangeSet(planId, setHash)
    } catch (err) {
      applyError = APPLY_ERRORS[err.message] ?? 'The set was not applied.'
    }
    setBusy(false)
    onApplied({ result, error: applyError })
  }

  const titleId = `change-set-title-${setHash.slice(0, 8)}`
  return (
    <div className={`composer change-set-dialog${sheet ? ' composer--sheet' : ''}`}>
      <div className="composer__scrim" onClick={busy ? undefined : onClose} />
      <form className="composer__panel change-set-dialog__panel" role="dialog" aria-modal="true" aria-labelledby={titleId} onSubmit={submit}>
        {sheet && <div className="composer__grab" aria-hidden="true" />}
        <div className="composer__title" id={titleId}>
          Approve change set
        </div>
        <div className="composer__sub">
          Plan {planId}
          {set && ` revision ${set.revision}`} · set <span className="change-set__hash">{shortHash(setHash)}</span>
        </div>

        {status === 'loading' && <p className="change-set__note">Loading the change set and its content-loss flags…</p>}
        {status === 'error' && (
          <div className="gh-error" role="alert">
            The content-loss flags could not be loaded, so this set cannot be approved. Close and try again.
          </div>
        )}
        {status === 'loaded' && (
          <>
            <p className="change-set__counts">
              {countsText(set.lines)}
              {handEdited.size > 0 && <span className="change-set__pill change-set__pill--skip">{plural(handEdited.size, 'item')} will be skipped</span>}
            </p>
            <ul className="change-set__lines" aria-label="Changes">
              {set.lines.map((line) => (
                <ChangeLine
                  key={line.key}
                  line={line}
                  flags={line.type === 'edit' ? flags.filter((f) => f.item === line.item) : []}
                  skipped={handEdited.has(line.item)}
                />
              ))}
            </ul>
            {set.leftForLater > 0 && (
              <p className="change-set__note">{plural(set.leftForLater, 'new item or unlink', 'new items or unlinks')} in this revision are not applied here.</p>
            )}
            {flags.length > 0 ? (
              <section className="change-set__flags" aria-label="Content-loss flags">
                <div className="change-set__flags-title">{plural(flags.length, 'content-loss flag')}</div>
                <ul>
                  {flags.map((f) => (
                    <li key={`${f.item}-${f.field}-${f.kind}`}>
                      <span className="change-set__key">{f.item}</span> {FIELD_LABEL[f.field] ?? f.field} {FLAG_TEXT[f.kind] ?? f.kind}
                      {handEdited.has(f.item) && ' (skipped: hand-edited)'}
                    </li>
                  ))}
                </ul>
              </section>
            ) : (
              <p className="change-set__no-flags">No content-loss flags in this set.</p>
            )}
            {flags.length > 0 && (
              <label className="composer__check change-set__read">
                <input type="checkbox" checked={read} onChange={(e) => setRead(e.target.checked)} disabled={busy} />
                I have read the {plural(flags.length, 'content-loss flag')}
              </label>
            )}
          </>
        )}

        <label className="composer__field">
          <span className="composer__field-label">Gate PIN</span>
          <input
            className="field__input"
            type="password"
            autoComplete="one-time-code"
            value={pin}
            disabled={!pinOpen}
            placeholder={status === 'loaded' && !pinOpen && !busy ? 'Read the flags first' : undefined}
            onChange={(e) => setPin(e.target.value)}
          />
        </label>
        {error && (
          <div className="field__error" role="alert">
            {error}
          </div>
        )}
        <ul className="change-set__promises">
          <li>This PIN applies this one set, once. It is never a standing approval.</li>
          <li>If the set is not applied within {set?.ttlMinutes ?? 15} min, the approval expires.</li>
          <li>Items edited by hand since the proposal are skipped and named, never overwritten.</li>
        </ul>
        <div className="composer__actions">
          <button type="button" className="composer__cancel" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="composer__submit composer__submit--primary" disabled={!pinOpen || !pin || toApply === 0}>
            {busy ? 'Applying…' : `Apply ${plural(toApply, 'change')}`}
          </button>
        </div>
      </form>
    </div>
  )
}

const STEP_STATUS = { done: 'Done', skipped: 'Skipped', failed: 'Failed', pending: 'Pending', running: 'Pending' }

function ResultList({ result }) {
  return (
    <ul className="change-set__lines change-set__result" aria-label="Apply result">
      {result.steps.map((s) => (
        <li className={`change-set__line change-set__line--${s.status}`} key={s.key}>
          <span className={`change-set__type change-set__type--${s.type}`}>{TYPE_LABEL[s.type]}</span>
          <span className="change-set__item">
            <span className="change-set__key">{s.item}</span>
            <span className="change-set__status"> {STEP_STATUS[s.status] ?? s.status}</span>
            {s.status === 'skipped' && <span className="change-set__detail"> — edited by hand after the proposal. Left unchanged.</span>}
            {s.status === 'failed' && s.detail && <span className="change-set__detail"> — {s.detail}</span>}
            {s.childId && <span className="change-set__detail"> — filed {s.childId}</span>}
          </span>
        </li>
      ))}
    </ul>
  )
}

function statusText(set) {
  const { approval, result } = set
  if (!set.latest) return 'Superseded by a newer revision'
  if (approval?.state === 'consumed') return `Applied · approved by ${approval.approver} at ${clock(approval.approvedAt)}`
  if (result && !result.done && approval?.state === 'live') return `Stopped · approval valid until ${clock(approval.expiresAt)}`
  if (approval?.state === 'expired') return `Approval expired at ${clock(approval.expiresAt)}`
  return 'Awaiting approval'
}

// The panel: the latest set's state, its apply result, and the one action
// that state offers (review, retry, or approve again).
export default function ChangeSetPanel({ planId, refreshKey }) {
  const [set, setSet] = useState(null)
  const [open, setOpen] = useState(false)
  const [message, setMessage] = useState(null)
  const [retrying, setRetrying] = useState(false)

  const load = useCallback(() => {
    let live = true
    Promise.resolve()
      .then(() => getPlanChangeSets(planId))
      .then((sets) => (sets?.length ? getChangeSet(planId, sets[0].contentHash) : null))
      .then(
        (latest) => live && setSet(latest),
        () => live && setSet(null),
      )
    return () => {
      live = false
    }
  }, [planId])

  useEffect(() => load(), [load, refreshKey])

  if (!set) return null
  const failed = set.result && !set.result.done
  const canRetry = failed && set.approval?.state === 'live' && set.approval.mine
  const canReview = set.latest && set.lines.length > 0 && set.approval?.state !== 'consumed' && !canRetry
  const remaining = failed ? set.result.steps.filter((s) => s.status !== 'done' && s.status !== 'skipped').length : 0

  async function retry() {
    setRetrying(true)
    setMessage(null)
    try {
      await applyChangeSet(planId, set.setHash)
    } catch (err) {
      setMessage(APPLY_ERRORS[err.message] ?? 'The set was not applied.')
    } finally {
      setRetrying(false)
      load()
    }
  }

  return (
    <div className="change-set">
      <div className="change-set__head">
        <div>
          <div className="plan-revisions__field-label">Change set · revision {set.revision}</div>
          <div className="change-set__status-line">{statusText(set)}</div>
          {set.lines.length > 0 && (
            <div className="change-set__meta">
              {countsText(set.lines)}
              {set.flags.length > 0 && ` · ${plural(set.flags.length, 'content-loss flag')}`}
              {set.handEdited.length > 0 && ` · ${plural(set.handEdited.length, 'item')} hand-edited since the proposal`}
            </div>
          )}
        </div>
        {canReview && (
          <button type="button" className="btn-outline" onClick={() => setOpen(true)}>
            {set.approval?.state === 'expired' ? 'Approve again with PIN…' : 'Review change set'}
          </button>
        )}
        {canRetry && (
          <button type="button" className="btn-outline" onClick={retry} disabled={retrying}>
            Retry remaining {remaining}
          </button>
        )}
      </div>
      {set.lines.length === 0 && (
        <p className="plan-revisions__note">This revision edits no existing item, so there is nothing to approve here.</p>
      )}
      {message && (
        <div className="field__error" role="alert">
          {message}
        </div>
      )}
      {set.result && <ResultList result={set.result} />}
      {open && (
        <ChangeSetDialog
          planId={planId}
          setHash={set.setHash}
          onClose={() => setOpen(false)}
          onApplied={({ error }) => {
            setOpen(false)
            setMessage(error)
            load()
          }}
        />
      )}
    </div>
  )
}
