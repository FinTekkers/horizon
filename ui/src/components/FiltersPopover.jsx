import { useEffect, useRef } from 'react'
import { PRIORITIES } from '../../../domain/js/priorities.js'
import { SHOW_ROWS } from '../domain/filterChips'
import { KIND_OPTIONS } from '../domain/narrowing'

// HZ-984: every board filter behind one Filters button. The "Show" checklist
// is ticked from filterChips' showState (true always means show), beside the
// Priority, Kind and Plan narrowing. Escape, a click outside and Done close it.
export default function FiltersPopover({
  show,
  counts,
  showSubstep,
  view,
  plan,
  planProgress,
  onToggleShow,
  onTogglePriority,
  onToggleKind,
  onSetPlan,
  onReset,
  onClose,
}) {
  const panel = useRef(null)
  // The latest onClose, so the effect below runs once: focus moves into the
  // panel on open, not again on every board re-render.
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    panel.current?.querySelector('input, button, select')?.focus()
    const onKeyDown = (e) => {
      if (e.key === 'Escape') close.current()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [])

  const rows = SHOW_ROWS.filter((r) => r.key !== 'substep' || showSubstep)
  const chip = (on, label, onClick) => (
    <button
      key={label}
      type="button"
      className={`board__narrow-chip${on ? ' board__narrow-chip--active' : ''}`}
      aria-pressed={on}
      onClick={onClick}
    >
      {label}
    </button>
  )
  const planLabel = plan && (plan.title ? `${plan.id} · ${plan.title}` : plan.id)

  return (
    <>
      <div className="filters-pop__scrim" onClick={onClose} />
      <div className="filters-pop" role="dialog" aria-label="Filters" ref={panel}>
        <div className="filters-pop__body">
          <fieldset className="filters-pop__show">
            <legend className="filters-pop__legend">Show</legend>
            {rows.map((r) => (
              <label key={r.key} className="filters-pop__row">
                <input type="checkbox" checked={show[r.key]} onChange={() => onToggleShow(r.key)} />
                <span className="filters-pop__row-label">{r.label}</span>{' '}
                <span className="filters-pop__count">{counts[r.key]}</span>
              </label>
            ))}
          </fieldset>
          <div className="filters-pop__side">
            <div className="filters-pop__group" role="group" aria-label="Priority">
              <span className="filters-pop__legend" aria-hidden="true">
                Priority
              </span>
              <div className="filters-pop__chips">
                {PRIORITIES.map((p) => chip(view.priorities.includes(p), p, () => onTogglePriority(p)))}
              </div>
            </div>
            <div className="filters-pop__group" role="group" aria-label="Kind">
              <span className="filters-pop__legend" aria-hidden="true">
                Kind
              </span>
              <div className="filters-pop__chips">
                {KIND_OPTIONS.map((k) => chip(view.kinds.includes(k.key), k.label, () => onToggleKind(k.key)))}
              </div>
            </div>
            {(plan != null || planProgress.length > 0) && (
              <div className="filters-pop__group" role="group" aria-label="Plan">
                <span className="filters-pop__legend" aria-hidden="true">
                  Plan
                </span>
                {plan == null ? (
                  <select
                    className="board__narrow-chip board__plan-select"
                    aria-label="Plan"
                    value=""
                    onChange={(e) => e.target.value && onSetPlan(e.target.value)}
                  >
                    <option value="">Any</option>
                    {planProgress.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.id} · {p.title}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className="board__plan-chip" title={planLabel}>
                    <span className="board__plan-chip-label">{planLabel}</span>{' '}
                    <button type="button" className="board__plan-clear" aria-label="Clear the Plan filter" onClick={() => onSetPlan(null)}>
                      ×
                    </button>
                  </span>
                )}
              </div>
            )}
          </div>
        </div>
        <div className="filters-pop__foot">
          <button type="button" className="filters-pop__reset" onClick={onReset}>
            Reset to open work
          </button>
          <button type="button" className="btn-new filters-pop__done" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </>
  )
}
