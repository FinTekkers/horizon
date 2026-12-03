// HZ-987: a Plan page's Items panel — every member of the Plan with its state
// (item.spawned: item_spawn's filed rows and plan_member's rows, joined
// server-side, one row per key). `filed` was spawned by the Plan's filing,
// `linked` added by hand, `unlinked` left the Plan (still listed, greyed, and
// not counted); `held` is a draft held back at filing. The done/total numbers
// are the server's planProgress for this Plan, never counted here.
//
// Link item and Unlink go through the gate PIN (linkPlanMember /
// unlinkPlanMember). Neither changes anything here on success: the board feed
// brings the new list and total.

import { useState } from 'react'
import { getItems, linkPlanMember, unlinkPlanMember } from '../api'
import { itemHref } from './DependencyBadge'

export const MEMBER_STATES = {
  filed: "spawned by this Plan's filing",
  held: 'a draft held back at filing, no key yet',
  linked: 'added by hand after filing',
  unlinked: 'left the Plan; the item is unchanged',
}

// The dialogs' words for each refusal; anything else is shown as its code.
export function memberError(err, { planId, itemId }) {
  switch (err?.message) {
    case 'not_found':
      return `No item ${itemId} in this project.`
    case 'has_parent':
      return `${itemId} already belongs to Plan ${err.parentId ?? 'another Plan'}. Unlink it there first.`
    case 'member_is_plan':
    case 'self_link':
      return `${itemId} is a Plan; a Plan can't be a member.`
    case 'not_member':
      return `${itemId} is not a member of ${planId}.`
    case 'pin_needed':
    case 'human_gate_key_required':
      return 'The gate PIN was not accepted, so nothing was changed.'
    case 'network':
      return 'The server did not answer.'
    default:
      return `Couldn't change the member: ${err?.message ?? 'unknown error'}`
  }
}

function statusOf(child) {
  if (child.abandoned) return 'Abandoned'
  if (child.closed) return 'Done'
  return 'In progress'
}

function StateChip({ state }) {
  return <span className={`plan-members__chip plan-members__chip--${state}`}>{state}</span>
}

function LinkDialog({ plan, onClose }) {
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)
  const itemId = key.trim().toUpperCase()
  // The board's copy, for a preview only: the server decides.
  const preview = itemId ? getItems().find((it) => it.id === itemId) : null

  const submit = async (e) => {
    e.preventDefault()
    if (!itemId || busy) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const res = await linkPlanMember(plan.id, itemId)
      if (res?.alreadyMember) setNotice(`${itemId} is already linked here.`)
      else onClose()
    } catch (err) {
      setError(memberError(err, { planId: plan.id, itemId }))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="composer">
      <div className="composer__scrim" onClick={onClose} />
      <form className="composer__panel" role="dialog" aria-modal="true" aria-labelledby="link-item-title" onSubmit={submit}>
        <div className="composer__title" id="link-item-title">
          Link an item to {plan.id}
        </div>
        <div className="composer__sub">The item will be listed and counted under this Plan. The item itself is not changed.</div>
        <div className="composer__field">
          <label htmlFor="link-item-key" className="composer__field-label">
            Item key
          </label>
          <input
            id="link-item-key"
            className="plan-members__key"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder="HZ-123"
            autoComplete="off"
            autoFocus
          />
        </div>
        {preview && (
          <div className="plan-members__preview">
            <span className="plan-members__key-text">{preview.id}</span> {preview.title}
          </div>
        )}
        {error && (
          <span className="dep-detail__error" role="alert">
            {error}
          </span>
        )}
        {notice && <span role="status">{notice}</span>}
        <div className="composer__actions">
          <button type="button" className="composer__cancel" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="composer__submit composer__submit--primary" disabled={!itemId || busy} aria-busy={busy || undefined}>
            Link to {plan.id}
          </button>
        </div>
      </form>
    </div>
  )
}

function UnlinkDialog({ plan, child, total, onClose }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  const submit = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await unlinkPlanMember(plan.id, child.id)
      onClose()
    } catch (err) {
      const message = memberError(err, { planId: plan.id, itemId: child.id })
      setError(err?.message === 'network' ? `${message} ${child.id} is still a member.` : message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="composer">
      <div className="composer__scrim" onClick={onClose} />
      <div className="composer__panel" role="dialog" aria-modal="true" aria-labelledby="unlink-item-title">
        <div className="composer__title" id="unlink-item-title">
          Unlink {child.id} from {plan.id}?
        </div>
        <div className="composer__sub">
          <strong>{child.title}</strong> stays in this Plan's list as <StateChip state="unlinked" />
          {total > 0 && `, and the progress total goes from ${total} to ${total - 1}`}.
        </div>
        <div className="plan-members__note">The item is not closed, abandoned or edited. Its steps keep running as they are.</div>
        {error && (
          <span className="dep-detail__error" role="alert">
            {error}
          </span>
        )}
        <div className="composer__actions">
          <button type="button" className="composer__cancel" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="composer__submit composer__submit--danger" onClick={submit} disabled={busy} aria-busy={busy || undefined}>
            {error ? 'Try again' : 'Unlink'}
          </button>
        </div>
      </div>
    </div>
  )
}

export default function PlanMembers({ item, planProgress = [] }) {
  const members = item.spawned || []
  const progress = planProgress.find((p) => p.id === item.id)
  const total = progress?.total ?? 0
  const done = progress?.done ?? 0
  const unlinked = members.filter((c) => c.memberState === 'unlinked').length
  const [dialog, setDialog] = useState(null)
  const [relinkError, setRelinkError] = useState(null)
  const [relinking, setRelinking] = useState(null)

  const relink = async (child) => {
    setRelinking(child.id)
    setRelinkError(null)
    try {
      await linkPlanMember(item.id, child.id)
    } catch (err) {
      setRelinkError(memberError(err, { planId: item.id, itemId: child.id }))
    } finally {
      setRelinking(null)
    }
  }

  const counts = members.length === 0 ? 'No members yet' : [`${members.length} listed`, `${total} counted`, unlinked > 0 && `${unlinked} unlinked`].filter(Boolean).join(' · ')

  return (
    <section className="panel plan-members" aria-labelledby={`plan-members-${item.id}`}>
      <div className="plan-members__head">
        <div>
          <h2 className="plan-members__title" id={`plan-members-${item.id}`}>
            Items
          </h2>
          <div className="plan-members__counts">{counts}</div>
        </div>
        {members.length > 0 && (
          <button type="button" className="composer__submit composer__submit--primary plan-members__link" onClick={() => setDialog({ kind: 'link' })}>
            Link item
          </button>
        )}
      </div>
      {members.length === 0 ? (
        <div className="plan-members__empty">
          <div className="plan-members__empty-title">Nothing belongs to this Plan yet</div>
          <p>Link hand-filed items to {item.id} to list and count them here.</p>
          <button type="button" className="composer__submit composer__submit--primary plan-members__link" onClick={() => setDialog({ kind: 'link' })}>
            Link item
          </button>
        </div>
      ) : (
        <>
          <div className="plan-members__progress">
            <div
              className="plan-members__bar"
              role="progressbar"
              aria-label={`${item.id} progress`}
              aria-valuemin={0}
              aria-valuemax={total}
              aria-valuenow={done}
            >
              <span className="plan-members__bar-fill" style={{ width: total ? `${(done / total) * 100}%` : 0 }} />
            </div>
            <span className="plan-members__done" data-testid="plan-members-total">
              {done} of {total} done
            </span>
            {unlinked > 0 && <span className="plan-members__muted">{unlinked} unlinked, not counted</span>}
          </div>
          <div className="plan-members__scroll">
            <table className="plan-members__table">
              <thead>
                <tr>
                  <th scope="col">Key</th>
                  <th scope="col">Title</th>
                  <th scope="col">Member</th>
                  <th scope="col">Item status</th>
                  <th scope="col">Progress</th>
                  <th scope="col">Action</th>
                </tr>
              </thead>
              <tbody>
                {members.map((child) => {
                  const state = child.memberState ?? 'filed'
                  const out = state === 'unlinked'
                  return (
                    <tr key={child.id} className={`plan-members__row plan-members__row--${state}`}>
                      <td>
                        <a className="plan-members__key-text" href={itemHref(child.id)}>
                          {child.id}
                        </a>
                      </td>
                      <td className="plan-members__row-title">{child.title}</td>
                      <td>
                        <StateChip state={state} />
                      </td>
                      <td>{statusOf(child)}</td>
                      <td className={out ? 'plan-members__muted' : 'plan-members__counted'}>{out ? 'Not counted' : 'Counted'}</td>
                      <td>
                        {out ? (
                          <button
                            type="button"
                            className="btn-outline plan-members__action"
                            disabled={relinking === child.id}
                            aria-busy={relinking === child.id || undefined}
                            aria-label={`Re-link ${child.id}`}
                            onClick={() => relink(child)}
                          >
                            Re-link
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn-outline plan-members__action"
                            aria-label={`Unlink ${child.id}`}
                            onClick={() => setDialog({ kind: 'unlink', child })}
                          >
                            Unlink
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          {relinkError && (
            <span className="dep-detail__error" role="alert">
              {relinkError}
            </span>
          )}
          <ul className="plan-members__legend">
            {Object.entries(MEMBER_STATES).map(([state, text]) => (
              <li key={state}>
                <StateChip state={state} /> {text}
              </li>
            ))}
          </ul>
        </>
      )}
      {dialog?.kind === 'link' && <LinkDialog plan={item} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'unlink' && <UnlinkDialog plan={item} child={dialog.child} total={total} onClose={() => setDialog(null)} />}
    </section>
  )
}
