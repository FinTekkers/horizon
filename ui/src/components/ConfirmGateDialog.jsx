import { useEffect, useRef } from 'react'

// The explicit ceremony for a plain Approve (HZ-38): with the gate PIN
// already cached in localStorage, clicking Approve used to hit the server
// instantly with zero confirmation. HZ-704: a PIN-verified session is the same
// case now, so the dialog still stands. This dialog is the one thing standing
// between the click and the request — it must always name the real decision
// (item + gate), never a generic "Are you sure?".
//
// HZ-991: at Approve & file with drafts held (`filedChoice`, from
// PlanItemsTable), it also lists the drafts filed now and what stays held,
// and the button names the count — one PIN for the chosen set.
export function filedChoiceLabel(choice) {
  if (!choice) return null
  return choice.file.length === 0 ? 'Approve & hold all' : `Approve & file ${choice.file.length}`
}

export default function ConfirmGateDialog({ itemId, gateLabel, filedChoice = null, onConfirm, onCancel }) {
  const panelRef = useRef(null)

  useEffect(() => {
    panelRef.current?.focus()
  }, [])

  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        onConfirm()
      } else if (e.key === 'Escape') {
        e.preventDefault()
        onCancel()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onConfirm, onCancel])

  return (
    <div className="composer">
      <div className="composer__scrim" onClick={onCancel} />
      <div
        className="composer__panel"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-gate-title"
        aria-describedby="confirm-gate-sub"
        ref={panelRef}
        tabIndex={-1}
      >
        <div className="composer__title" id="confirm-gate-title">
          Approve this gate?
        </div>
        <div className="composer__sub" id="confirm-gate-sub">
          <strong>{itemId}</strong> · {gateLabel}
        </div>
        {filedChoice && (
          <div className="confirm-gate__choice">
            {filedChoice.file.length > 0 ? (
              <>
                <div>
                  Files {filedChoice.file.length === 1 ? 'this draft' : `these ${filedChoice.file.length} drafts`} as items now:
                </div>
                <ul className="confirm-gate__drafts">
                  {filedChoice.file.map((d) => (
                    <li key={d.id}>
                      <code>{d.id}</code> {d.title}
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <div>Approving files nothing now.</div>
            )}
            {filedChoice.heldCount > 0 && (
              <div>
                {filedChoice.heldCount} draft{filedChoice.heldCount === 1 ? '' : 's'} stay{filedChoice.heldCount === 1 ? 's' : ''} held on this Plan.
              </div>
            )}
            {filedChoice.other.map((o) => (
              <div key={o.id}>
                <code>{o.id}</code> is held for {o.projectName ?? 'another project'}. Nothing is filed in that project.
              </div>
            ))}
          </div>
        )}
        <div className="composer__actions">
          <button className="composer__cancel" onClick={onCancel}>
            Cancel
          </button>
          <button className="composer__submit" style={{ background: 'var(--success)' }} onClick={onConfirm}>
            {filedChoiceLabel(filedChoice) ?? 'Approve'}
          </button>
        </div>
      </div>
    </div>
  )
}
