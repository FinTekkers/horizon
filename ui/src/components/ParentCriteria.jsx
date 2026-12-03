// HZ-987: the item page's Plan column — the parent Plan's current success
// metric and guardrails beside the item's own tiles. Read live from the Plan
// (GET /api/items/:id/parent-criteria), so an edit to the Plan shows here; the
// item's own guardrails keep the frozen copy filing made. Only the item page
// asks: the board feed never carries a Plan's text. On an error the item's
// own tiles still show, and no stale Plan text takes this column's place.

import { useCallback, useEffect, useState } from 'react'
import { isItemKind, itemKindInfo } from '../../../domain/js/lifecycle.js'
import { getParentCriteria } from '../api'
import Markdown from './Markdown'

export default function ParentCriteria({ item, parentKind = 'plan', linkContext }) {
  const parentId = item.spawnedBy?.id ?? null
  const [state, setState] = useState({ status: 'loading', criteria: null })

  const load = useCallback(() => {
    let live = true
    setState({ status: 'loading', criteria: null })
    getParentCriteria(item.id).then(
      (data) => live && setState({ status: 'ok', criteria: data.parentCriteria ?? null }),
      () => live && setState({ status: 'error', criteria: null }),
    )
    return () => {
      live = false
    }
  }, [item.id])
  // Again whenever the live parent changes (a link or an unlink).
  useEffect(() => load(), [load, parentId])

  const label = itemKindInfo(isItemKind(parentKind) ? parentKind : 'plan').label
  const { status, criteria } = state
  const empty = criteria && !criteria.metric.trim() && !criteria.guardrails.trim()
  return (
    <section className="parent-criteria" aria-label={`${label} ${parentId} criteria`}>
      <div className="tracker__criteria-head">
        {label} {parentId} · current
      </div>
      {status === 'loading' && <div className="parent-criteria__note">Loading the {label}'s criteria…</div>}
      {status === 'error' && (
        <div className="parent-criteria__note" role="alert">
          The {label}'s criteria could not be loaded.{' '}
          <button type="button" className="btn-outline" onClick={load}>
            Try again
          </button>
        </div>
      )}
      {status === 'ok' && !criteria && <div className="parent-criteria__note">This item no longer belongs to a {label}.</div>}
      {status === 'ok' && empty && (
        <div className="parent-criteria__note">
          {criteria.id} has no success metric or guardrails yet.
        </div>
      )}
      {status === 'ok' && criteria && !empty && (
        <>
          <div className="tile parent-criteria__tile">
            <div className="tile__label">{label} success metric</div>
            <Markdown className="tile__value md-body--tile" text={criteria.metric} linkContext={linkContext} />
          </div>
          <div className="tile parent-criteria__tile">
            <div className="tile__label">{label} guardrails</div>
            <Markdown className="tile__value md-body--tile" text={criteria.guardrails} linkContext={linkContext} />
          </div>
        </>
      )}
    </section>
  )
}
