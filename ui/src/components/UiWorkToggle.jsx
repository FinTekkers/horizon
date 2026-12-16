import { useEffect, useRef, useState } from 'react'
import { setItemUi } from '../api'
import { STEPS, firstStepIndex, gateStepIndexes, itemKindOf } from '../../../domain/js/lifecycle.js'

// HZ-1045: "Changes screens (UI work)" on the item page — adds or removes the
// issue's `ui` label, so projects that design their screens give the item a
// design step. Like "Turn off Autopilot" the box shows the server's item,
// never an optimistic flip. Ticking needs only the login; unticking skips a
// design the first gate would otherwise check, so it asks for a reason, then
// the gate PIN (the route's 401). Frozen once the item is past its first
// gate. Shown only for an item with a GitHub issue.

export const UI_TOGGLE_LABEL = 'Changes screens (UI work)'
export const UI_FROZEN_NOTE = 'Frozen after the first gate'

const ERRORS = {
  reason_required: 'Say why it is not UI work.',
  past_first_gate: `${UI_FROZEN_NOTE}. Nothing changed.`,
  pin_needed: 'Marking it as not UI work needs your gate PIN.',
  human_gate_key_required: 'Gate PIN incorrect — nothing changed.',
}
const FALLBACK_ERROR = 'GitHub would not change the ui label. Nothing changed. Try again.'

export function uiFrozen(item) {
  return item.cursor > gateStepIndexes(STEPS, itemKindOf(item))[0]
}

// Who set the flag, and why when a reason was given: { who, why }, or null
// when nothing set it.
export function uiProvenance(item) {
  const why = item.uiReason || null
  if (item.ui) {
    if (item.uiSource === 'intake') return { who: 'Ticked when filed', why: null }
    if (item.uiSource === 'agent') return { who: 'Marked by the PM agent', why }
    if (item.uiSource === 'owner') return { who: 'Marked by you', why: null }
    if (item.uiSource === 'github') return { who: 'Marked by the ui label on GitHub', why: null }
    return null
  }
  if (item.uiSource === 'owner') return { who: 'Unmarked by you', why }
  if (item.uiSource === 'github') return { who: 'Unmarked: the ui label was removed on GitHub', why: null }
  return null
}

export function UiWorkReasonDialog({ itemId, onSubmit, onClose }) {
  const [reason, setReason] = useState('')
  const panelRef = useRef(null)
  const ready = reason.trim() !== ''

  useEffect(() => {
    panelRef.current?.focus()
  }, [])

  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  const submit = (e) => {
    e.preventDefault()
    if (ready) onSubmit(reason.trim())
  }

  return (
    <div className="composer">
      <div className="composer__scrim" onClick={onClose} />
      <form
        className="composer__panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ui-work-reason-title"
        ref={panelRef}
        tabIndex={-1}
        onSubmit={submit}
      >
        <div className="composer__title" id="ui-work-reason-title">
          Not UI work?
        </div>
        <div className="composer__sub">
          <strong>{itemId}</strong> · removes the <code>ui</code> label. “Design the screens” is skipped, and the first gate
          approves without a design.
        </div>
        <label className="composer__field">
          <span className="composer__field-label">Why · required</span>
          <textarea
            className="composer__input"
            aria-label="Why it is not UI work"
            placeholder="For example: only the API changes"
            value={reason}
            maxLength={500}
            onChange={(e) => setReason(e.target.value)}
          />
        </label>
        <div className="composer__actions">
          <button type="button" className="composer__cancel" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="composer__submit" style={{ background: 'var(--danger)' }} disabled={!ready}>
            Unmark · needs PIN
          </button>
        </div>
      </form>
    </div>
  )
}

export default function UiWorkToggle({ item }) {
  const [pending, setPending] = useState(null)
  const [error, setError] = useState(null)
  const [asking, setAsking] = useState(false)
  const inFlight = useRef(false)
  if (item.issue == null) return null
  const frozen = uiFrozen(item)
  const send = (ui, reason) => {
    if (inFlight.current) return
    inFlight.current = true
    const id = item.id
    setPending(id)
    setError(null)
    new Promise((resolve) => resolve(setItemUi(id, ui, reason)))
      .then(
        () => null,
        (err) => ERRORS[err?.message] || FALLBACK_ERROR,
      )
      .then((message) => {
        inFlight.current = false
        setPending(null)
        if (message) setError({ id, message })
      })
  }
  const onChange = (e) => {
    if (e.target.checked) send(true)
    else setAsking(true)
  }
  const provenance = uiProvenance(item)
  return (
    <div className="ui-work">
      <label className={`autopilot-off-toggle${frozen ? ' ui-work__toggle--frozen' : ''}`}>
        <input
          type="checkbox"
          checked={!!item.ui}
          disabled={frozen || pending === item.id}
          aria-busy={pending === item.id || undefined}
          onChange={onChange}
        />
        {UI_TOGGLE_LABEL}
      </label>
      {error?.id === item.id && (
        <p className="autopilot-off-toggle__error" role="alert">
          {error.message}
        </p>
      )}
      <p className="ui-work__note">
        {provenance ? <strong>{provenance.who}</strong> : `Not marked. The PM agent decides at “${STEPS[firstStepIndex('change')].label}”.`}
        {provenance?.why && `: ${provenance.why}`}
        {frozen && <span className="ui-work__frozen">{UI_FROZEN_NOTE}</span>}
      </p>
      {asking && (
        <UiWorkReasonDialog
          itemId={item.id}
          onClose={() => setAsking(false)}
          onSubmit={(reason) => {
            setAsking(false)
            send(false, reason)
          }}
        />
      )}
    </div>
  )
}
