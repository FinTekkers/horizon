import { useEffect, useState } from 'react'
import { approveGate, fileHeldDrafts } from '../api'
import { PinField } from './PinDialog'

// HZ-993: the Agent screen's File items — the existing composer dialog, docked
// to the bottom as a sheet on a phone. The owner ticks the drafts to file and
// types the gate PIN here; it goes in that one request only (pinFetch's `pin`).
// Two existing PIN flows, never a new one: at Approve & file it is that gate's
// approval with the ticked subset (HZ-991: the rest are held); after it, File
// held files ticked held drafts. A wrong PIN writes nothing and keeps the
// ticks, so the owner just types it again.

const FILE_ERRORS = {
  human_gate_key_required: 'That PIN did not match. Nothing was filed.',
  pin_needed: 'Enter your gate PIN. Nothing was filed.',
  network: 'The server did not answer. Check the Plan before you try again.',
  stale_step: 'The Plan moved on since. Nothing was filed.',
  run_active: 'The Plan is busy filing. Try again in a moment.',
  not_filed_yet: 'Approve & file has not run yet. Nothing was filed.',
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

// `drafts` are the fileable drafts: [{ seq, id: '#n', title }]. `mode` is
// 'approve' (the Plan sits at Approve & file) or 'held'.
export default function FileItemsSheet({ planId, drafts, mode, sheet = false, onClose, onFiled }) {
  const [chosen, setChosen] = useState(() => new Set(drafts.map((d) => d.seq)))
  const [pin, setPin] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && !busy) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose, busy])

  const toggle = (seq) =>
    setChosen((cur) => {
      const next = new Set(cur)
      if (next.has(seq)) next.delete(seq)
      else next.add(seq)
      return next
    })

  const seqs = drafts.map((d) => d.seq).filter((seq) => chosen.has(seq))
  const wrongPin = error === FILE_ERRORS.human_gate_key_required

  async function submit(e) {
    e.preventDefault()
    if (busy || !pin || seqs.length === 0) return
    setBusy(true)
    setError(null)
    let failure = null
    try {
      if (mode === 'approve') {
        const result = await approveGate(planId, '', { filedSubset: seqs, pin })
        if (!result?.ok) failure = typeof result?.error === 'string' ? Object.assign(new Error(result.error), { serverMessage: result.message }) : new Error('network')
      } else {
        await fileHeldDrafts(planId, seqs, { pin })
      }
    } catch (err) {
      failure = err
    }
    setBusy(false)
    if (failure) {
      setPin('')
      setError(Object.hasOwn(FILE_ERRORS, failure.message) ? FILE_ERRORS[failure.message] : failure.serverMessage || 'Nothing was filed.')
      return
    }
    onFiled({ filed: seqs, held: drafts.filter((d) => !chosen.has(d.seq)).map((d) => d.seq) })
  }

  const titleId = `file-items-title-${planId}`
  return (
    <div className={`composer file-sheet${sheet ? ' composer--sheet' : ''}`}>
      <div className="composer__scrim" onClick={busy ? undefined : onClose} />
      <form className="composer__panel file-sheet__panel" role="dialog" aria-modal="true" aria-labelledby={titleId} onSubmit={submit}>
        {sheet && <div className="composer__grab" aria-hidden="true" />}
        <div className="composer__title" id={titleId}>
          File items from {planId}
        </div>
        <div className="composer__sub">Filed items go on the Board. Unticked items stay held on the Plan.</div>
        <fieldset className="composer__field file-sheet__items">
          <legend className="composer__field-label">
            Items · {seqs.length} of {drafts.length}
          </legend>
          {drafts.map((d) => (
            <label key={d.seq} className="composer__check file-sheet__check">
              <input type="checkbox" checked={chosen.has(d.seq)} disabled={busy} onChange={() => toggle(d.seq)} aria-label={`File ${d.id}`} />
              <span className="pitem__key">{d.id}</span>
              <span className="pitem__title">{d.title}</span>
            </label>
          ))}
        </fieldset>
        <PinField value={pin} onChange={setPin} error={wrongPin} disabled={busy} />
        {error && (
          <div className="field__error" role="alert">
            {error}
          </div>
        )}
        <div className="composer__actions">
          <button type="button" className="composer__cancel" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="composer__submit composer__submit--primary" disabled={busy || !pin || seqs.length === 0}>
            {busy ? 'Filing…' : `File ${plural(seqs.length, 'item')}`}
          </button>
        </div>
      </form>
    </div>
  )
}
