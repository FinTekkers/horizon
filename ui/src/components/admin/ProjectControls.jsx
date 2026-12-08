import { Fragment, useEffect, useState } from 'react'
import {
  setProjectEnabled,
  setProjectAutopilot,
  setProjectDefinitionsEnabled,
  setProjectRunsOn,
  setProjectStepProvider,
  setProjectVisualPagesEnabled,
} from '../../api'
import { ITEM_KINDS, STEPS, itemKindInfo } from '../../../../domain/js/lifecycle.js'
import { DEFAULT_PROVIDER, PROVIDERS, choiceLabel, modelLabel as modelLabelOf, parseChoice } from '../../../../domain/js/providers.js'
import { PinField } from '../PinDialog'

// HZ-208: a project's dispatch on/off switch. Every flip, both ways, is
// confirmed here; HZ-704: the PIN dialog asks for the gate PIN only when the
// session is not PIN-verified. The switch shows the server's state from the
// snapshot — never an optimistic guess — so a refused change leaves it
// exactly as it was.
export function ProjectEnabledToggle({ project }) {
  const [asking, setAsking] = useState(false)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const next = !project.enabled
  const verb = next ? 'Enable' : 'Disable'

  const cancel = () => {
    setAsking(false)
    setError(null)
  }

  const submit = async (e) => {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await setProjectEnabled(project.id, next)
      setAsking(false)
    } catch (err) {
      setError(err.message === 'pin_needed' ? 'Gate PIN needed — nothing was saved' : err.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div className="project-enabled">
        <span>{project.enabled ? 'Enabled' : 'Disabled'}</span>
        <button
          type="button"
          role="switch"
          aria-checked={!!project.enabled}
          aria-label={`${project.name} enabled`}
          className="theme-switch"
          onClick={() => (asking ? cancel() : setAsking(true))}
        >
          <span className="theme-switch__thumb" />
        </button>
      </div>
      {asking && (
        <form className="project-block__add" style={{ flexBasis: '100%' }} onSubmit={submit}>
          <button type="submit" className="composer__submit" style={{ background: 'var(--primary)' }} disabled={busy}>
            {busy ? `${verb.replace(/e$/, '')}ing…` : verb}
          </button>
          <button type="button" className="composer__cancel" onClick={cancel}>
            Cancel
          </button>
        </form>
      )}
      {error && <div className="gh-error" style={{ flexBasis: '100%' }}>{error}</div>}
    </>
  )
}

// HZ-535: the switch for the project's own definitions
// (farm/projects/<slug>/personas.json), next to Autopilot. The box shows the
// server's value: a click asks to save, and only a saved change moves it.
export function ProjectDefinitions({ project }) {
  const [asking, setAsking] = useState(false)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const enabled = project.definitionsEnabled !== false
  const next = enabled ? 'off' : 'on'

  const cancel = () => {
    setAsking(false)
    setError(null)
  }

  const submit = async (e) => {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await setProjectDefinitionsEnabled(project.id, !enabled)
      setAsking(false)
    } catch (err) {
      setError(err.message === 'pin_needed' ? 'Gate PIN needed — nothing was saved' : err.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="project-definitions" style={{ marginBottom: 8 }}>
      <label className="project-autopilot__row">
        <input
          type="checkbox"
          aria-label={`${project.name} project definitions`}
          checked={enabled}
          onChange={() => (asking ? cancel() : setAsking(true))}
        />
        <span>Project definitions</span>
      </label>
      {asking && (
        <form className="project-block__add" onSubmit={submit}>
          <button type="submit" className="composer__submit" style={{ background: 'var(--primary)' }} disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </button>
          <button type="button" className="composer__cancel" onClick={cancel}>
            Cancel
          </button>
        </form>
      )}
      {error && <div className="gh-error">{error}</div>}
    </div>
  )
}

// HO-862: the switch for the project's web-page visuals — agents on the
// options and plan steps may return a self-contained page, opened from the
// item page. Off by default; PIN-gated like the definitions switch. A tenant
// project's steps run as another user whose files the farm cannot serve, so
// there the switch is shown unavailable.
export function ProjectVisualPages({ project }) {
  const [asking, setAsking] = useState(false)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const tenant = project.isolation === 'tenant'
  const enabled = project.visualPagesEnabled === true

  const cancel = () => {
    setAsking(false)
    setError(null)
  }

  const submit = async (e) => {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await setProjectVisualPagesEnabled(project.id, !enabled)
      setAsking(false)
    } catch (err) {
      setError(err.message === 'pin_needed' ? 'Gate PIN needed — nothing was saved' : err.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="project-visual-pages" style={{ marginBottom: 8 }}>
      <label className="project-autopilot__row">
        <input
          type="checkbox"
          aria-label={`${project.name} web-page visuals`}
          checked={enabled && !tenant}
          disabled={tenant}
          onChange={() => (asking ? cancel() : setAsking(true))}
        />
        <span>Web-page visuals</span>
      </label>
      {tenant && <div className="gh-note">Unavailable for tenant projects</div>}
      {asking && !tenant && (
        <form className="project-block__add" onSubmit={submit}>
          <button type="submit" className="composer__submit" style={{ background: 'var(--primary)' }} disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </button>
          <button type="button" className="composer__cancel" onClick={cancel}>
            Cancel
          </button>
        </form>
      )}
      {error && <div className="gh-error">{error}</div>}
    </div>
  )
}

// HZ-270: a project's Autopilot mode. Picking a mode asks to save, exactly
// like ProjectEnabledToggle; the select always shows the server's value, so a
// refused change leaves it as it was. The last few changes show
// underneath, from the project_event audit trail.
const AUTOPILOT_MODES = ['off', 'shadow', 'on']

export function ProjectAutopilot({ project }) {
  const [pending, setPending] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)

  const cancel = () => {
    setPending(null)
    setError(null)
  }

  const submit = async (e) => {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await setProjectAutopilot(project.id, pending)
      setPending(null)
    } catch (err) {
      setError(err.message === 'pin_needed' ? 'Gate PIN needed — nothing was saved' : err.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="project-autopilot">
      <label className="project-autopilot__row">
        <span>Autopilot</span>
        <select
          className="field__input"
          aria-label={`${project.name} Autopilot`}
          value={project.autopilot || 'off'}
          onChange={(e) => (e.target.value === (project.autopilot || 'off') ? cancel() : setPending(e.target.value))}
        >
          {AUTOPILOT_MODES.map((mode) => (
            <option key={mode} value={mode}>
              {mode}
            </option>
          ))}
        </select>
      </label>
      {pending && (
        <form className="project-block__add" onSubmit={submit}>
          <button type="submit" className="composer__submit" style={{ background: 'var(--primary)' }} disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </button>
          <button type="button" className="composer__cancel" onClick={cancel}>
            Cancel
          </button>
        </form>
      )}
      {error && <div className="gh-error">{error}</div>}
      {(project.autopilotEvents || []).length > 0 && (
        <ul className="gh-note project-autopilot__history" aria-label={`${project.name} Autopilot history`}>
          {project.autopilotEvents.map((ev) => (
            <li key={`${ev.at}-${ev.old}-${ev.new}`}>
              {ev.old} → {ev.new} · {ev.who} · {ev.at}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

// HZ-370: the project's default "Runs on" per step, for items with no choice
// of their own — steps 0-2 run before anyone opens a new item. Only steps
// domain/steps.json marks providerOverrideEligible get a select, so deploy
// has none (and the server refuses it anyway). Saving works like Autopilot;
// the select shows the server's value, so a refused change leaves it as it
// was.
const STEP_PROVIDER_OPTIONS = [
  { value: 'default', label: 'Default' },
  { value: 'claude', label: 'Claude' },
  { value: 'muse', label: 'Muse' },
]
const PROVIDER_ELIGIBLE_STEPS = STEPS.map((step, index) => ({ ...step, index })).filter(
  (step) => step.kind === 'agent' && step.providerOverrideEligible,
)
// HZ-413: a Task's steps 0-2 take a default too, under their own heading. The
// two kinds' first steps share a label, so a Task select's label names the kind;
// the change selects keep their labels as they were.
const PROVIDER_STEP_GROUPS = ITEM_KINDS.map((kind) => ({
  kind,
  steps: PROVIDER_ELIGIBLE_STEPS.filter((step) => (step.itemKind ?? 'change') === kind),
})).filter((group) => group.steps.length > 0)
const providerSelectName = (project, step) =>
  step.itemKind ? `${project.name} ${itemKindInfo(step.itemKind).label} ${step.label}` : `${project.name} ${step.label}`

// HZ-764: `onlyOverrides` (the Agents tab) lists only the steps whose saved
// value is not Default. HZ-1035: the Settings tab uses ProjectRunsOn below.
export function ProjectStepProviders({ project, onlyOverrides = false }) {
  const [pending, setPending] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const savedFor = (index) => project.providerDefaults?.[index] ?? 'default'
  const groups = onlyOverrides
    ? PROVIDER_STEP_GROUPS.map((group) => ({
        ...group,
        steps: group.steps.filter((step) => savedFor(step.index) !== 'default'),
      })).filter((group) => group.steps.length > 0)
    : PROVIDER_STEP_GROUPS

  const cancel = () => {
    setPending(null)
    setError(null)
  }

  const submit = async (e) => {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await setProjectStepProvider(project.id, pending.index, pending.provider)
      setPending(null)
    } catch (err) {
      setError(err.message === 'pin_needed' ? 'Gate PIN needed — nothing was saved' : err.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="project-autopilot">
      <div>Runs on</div>
      {onlyOverrides && groups.length === 0 && <div className="gh-note">Every step uses the default.</div>}
      {groups.map((group) => (
        <Fragment key={group.kind}>
          {group.steps[0].itemKind && <div>{itemKindInfo(group.kind).label} steps</div>}
          {group.steps.map((step) => (
            <label key={step.index} className="project-autopilot__row">
              <span>{step.label}</span>
              <select
                className="field__input"
                aria-label={`${providerSelectName(project, step)} Runs on`}
                value={savedFor(step.index)}
                onChange={(e) =>
                  e.target.value === savedFor(step.index) ? cancel() : setPending({ index: step.index, provider: e.target.value })
                }
              >
                {STEP_PROVIDER_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
          ))}
        </Fragment>
      ))}
      {pending && (
        <form className="project-block__add" onSubmit={submit}>
          <button type="submit" className="composer__submit" style={{ background: 'var(--primary)' }} disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </button>
          <button type="button" className="composer__cancel" onClick={cancel}>
            Cancel
          </button>
        </form>
      )}
      {error && <div className="gh-error">{error}</div>}
    </div>
  )
}

// ---- HZ-1035: Settings → Runs on ----
// One short form: the project default (provider + model) at the top, a list
// of only the steps that override it, and one Save. Edits stay in a local
// draft; the summary and the request body are built from the same `changes`
// array (diffRunsOn), so the one gate PIN the save dialog takes covers exactly
// what the summary lists. Nothing applies partially: the server refuses the
// whole save, and the draft stays so it can be fixed.

const providerLabelOf = (name) => PROVIDERS.find((p) => p.name === name)?.label ?? name
const selectableModels = (name) => PROVIDERS.find((p) => p.name === name)?.models.filter((m) => m.selectable) ?? []
// A stored value as { provider, model }: 'default' (or anything unreadable)
// is provider 'default'; a bare provider has model null.
const splitChoice = (value) => parseChoice(value) ?? { provider: 'default', model: null }
const joinChoice = (provider, model) => (provider === 'default' ? 'default' : model ? `${provider}:${model}` : provider)
// "Guardrails" for a change step; a Task or Plan step names its kind, since
// the kinds' first steps share labels.
const runsOnStepName = (step) => (step.itemKind ? `${itemKindInfo(step.itemKind).label} ${step.label}` : step.label)
const runsOnSummaryName = (step) => (step.itemKind ? `${itemKindInfo(step.itemKind).label} · ${step.label}` : step.label)
const STEP_BY_INDEX = new Map(PROVIDER_ELIGIBLE_STEPS.map((step) => [step.index, step]))

function savedRunsOn(project) {
  return { default: project.runsOnDefault ?? 'default', overrides: { ...(project.providerDefaults ?? {}) } }
}

// The changes from `saved` to `draft`, default first, then steps in table order.
function diffRunsOn(saved, draft) {
  const changes = []
  if (draft.default !== saved.default) changes.push({ target: 'default', from: saved.default, to: draft.default })
  for (const step of PROVIDER_ELIGIBLE_STEPS) {
    const from = saved.overrides[step.index] ?? 'default'
    const to = draft.overrides[step.index] ?? 'default'
    if (from !== to) changes.push({ target: step.index, from, to })
  }
  return changes
}

function changeLine(change) {
  if (change.target === 'default') {
    const label = (value) => (value === 'default' ? 'Farm default' : choiceLabel(value))
    return { name: 'Default', text: `${label(change.from)} → ${label(change.to)}` }
  }
  const name = runsOnSummaryName(STEP_BY_INDEX.get(change.target))
  if (change.from === 'default') return { name, text: `override added (${choiceLabel(change.to)})` }
  if (change.to === 'default') return { name, text: 'override removed, uses project default' }
  return { name, text: `${choiceLabel(change.from)} → ${choiceLabel(change.to)}` }
}

function ChangeSummary({ changes }) {
  return (
    <ul>
      {changes.map((change) => {
        const { name, text } = changeLine(change)
        return (
          <li key={change.target}>
            <b>{name}:</b> {text}
          </li>
        )
      })}
    </ul>
  )
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

function LockIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" />
      <path d="M5.5 7V5a2.5 2.5 0 015 0v2" />
    </svg>
  )
}

// One provider + model pair. `farm` adds the "Farm default" provider (the
// project default's unset value); an override always names a provider.
function ProviderModelFields({ value, onChange, providerLabel, modelLabel, farm = null, savedValue = null }) {
  const { provider, model } = splitChoice(value)
  const changed = savedValue !== null && savedValue !== value
  const saved = splitChoice(savedValue)
  const modelText = (choice) =>
    choice.provider === 'default' ? 'Farm default' : choice.model ? modelLabelOf(choice.provider, choice.model) : 'Provider default'
  const providerSelect = (
    <select className="field__input" aria-label={providerLabel} value={provider} onChange={(e) => onChange(joinChoice(e.target.value, null))}>
      {farm && <option value="default">Farm default ({farm.providerLabel})</option>}
      {PROVIDERS.map((p) => (
        <option key={p.name} value={p.name}>
          {p.label}
        </option>
      ))}
    </select>
  )
  const modelSelect =
    provider === 'default' ? (
      <select className="field__input" aria-label={modelLabel} value="" disabled>
        <option value="">{farm?.modelLabel ? `Farm default (${farm.modelLabel})` : 'Farm default'}</option>
      </select>
    ) : (
      <select className="field__input" aria-label={modelLabel} value={model ?? ''} onChange={(e) => onChange(joinChoice(provider, e.target.value || null))}>
        <option value="">Provider default</option>
        {selectableModels(provider).map((m) => (
          <option key={m.id} value={m.id}>
            {m.label}
          </option>
        ))}
      </select>
    )
  if (!farm) {
    return (
      <>
        <span className="project-runs-on__prov">{providerSelect}</span>
        <span className="project-runs-on__model">{modelSelect}</span>
      </>
    )
  }
  return (
    <>
      <label className="project-runs-on__field">
        <span className="field__label">
          Provider {changed && saved.provider !== provider && <span className="project-runs-on__tag project-runs-on__tag--changed">changed</span>}
        </span>
        {providerSelect}
        {changed && (
          <span className="project-runs-on__meta">
            was <b>{saved.provider === 'default' ? 'Farm default' : providerLabelOf(saved.provider)}</b>
          </span>
        )}
      </label>
      <label className="project-runs-on__field">
        <span className="field__label">
          Model{' '}
          {changed && saved.provider === provider && saved.model !== model && (
            <span className="project-runs-on__tag project-runs-on__tag--changed">changed</span>
          )}
        </span>
        {modelSelect}
        {changed && (
          <span className="project-runs-on__meta">
            was <b>{modelText(saved)}</b>
          </span>
        )}
      </label>
    </>
  )
}

// The save dialog: the summary word for word, and the one gate PIN, sent on
// the one request (pinFetch's `pin`). A wrong PIN writes nothing and keeps
// the draft, so the admin just types it again.
function RunsOnSaveDialog({ project, changes, onClose, onSaved, onRefused }) {
  const [pin, setPin] = useState('')
  const [busy, setBusy] = useState(false)
  const [wrongPin, setWrongPin] = useState(false)

  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && !busy) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose, busy])

  const submit = async (e) => {
    e.preventDefault()
    if (busy || !pin) return
    setBusy(true)
    setWrongPin(false)
    try {
      const result = await setProjectRunsOn(project.id, changes, { pin })
      onSaved(result)
    } catch (err) {
      setBusy(false)
      setPin('')
      if (err.status === 401) setWrongPin(true)
      else onRefused(err)
    }
  }

  const titleId = `runs-on-save-${project.id}`
  const saveLabel = `Save ${plural(changes.length, 'change')}`
  return (
    <div className="composer">
      <div className="composer__scrim" onClick={busy ? undefined : onClose} />
      <form className="composer__panel" role="dialog" aria-modal="true" aria-labelledby={titleId} onSubmit={submit}>
        <div className="composer__title" id={titleId}>
          Save Runs on for {project.name}
        </div>
        <div className="composer__sub">
          {changes.length === 1 ? 'Your gate PIN applies this change.' : `Your gate PIN applies these ${changes.length} changes together.`}
        </div>
        <div className="project-runs-on__draft">
          <ChangeSummary changes={changes} />
        </div>
        <PinField value={pin} onChange={setPin} error={wrongPin} disabled={busy} />
        {wrongPin && (
          <div className="gh-error" role="alert">
            <span>
              <b>Wrong gate PIN. Nothing was saved.</b>{' '}
              {changes.length === 1 ? 'Your change is still in your draft.' : `All ${changes.length} changes are still in your draft.`}
            </span>
          </div>
        )}
        <div className="composer__actions">
          <button type="button" className="composer__cancel" onClick={onClose} disabled={busy}>
            Back to edit
          </button>
          <button type="submit" className="composer__submit composer__submit--primary" disabled={busy || !pin}>
            {busy ? 'Saving…' : wrongPin ? 'Try again' : saveLabel}
          </button>
        </div>
      </form>
    </div>
  )
}

const REFUSALS = {
  provider_not_eligible: 'the server refused an override for this step',
  bad_provider: 'the server refused this provider or model',
  duplicate_target: 'this step was listed twice',
  no_change: 'this change sets the value it already has',
}

export function ProjectRunsOn({ project }) {
  const fromProps = savedRunsOn(project)
  const propsKey = JSON.stringify(fromProps)
  // What the last Save stored, shown until the board carries it back.
  const [committed, setCommitted] = useState(null)
  const [draft, setDraft] = useState(null)
  const [picking, setPicking] = useState(false)
  const [saving, setSaving] = useState(false)
  const [refusal, setRefusal] = useState(null)
  const [savedNote, setSavedNote] = useState(null)

  useEffect(() => setCommitted(null), [propsKey])
  useEffect(() => {
    if (!picking) return undefined
    const onKeyDown = (e) => {
      if (e.key === 'Escape') setPicking(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [picking])

  const saved = committed ?? fromProps
  const current = draft ?? saved
  const changes = diffRunsOn(saved, current)
  const farm = project.runsOnFarmDefault ?? { value: DEFAULT_PROVIDER, label: providerLabelOf(DEFAULT_PROVIDER), providerLabel: providerLabelOf(DEFAULT_PROVIDER), modelLabel: null }

  const edit = (next) => {
    setDraft(next)
    setRefusal(null)
    setSavedNote(null)
  }
  const setDefault = (value) => edit({ ...current, default: value })
  const setOverride = (index, value) => {
    const overrides = { ...current.overrides }
    if (value === 'default') delete overrides[index]
    else overrides[index] = value
    edit({ ...current, overrides })
  }
  const addOverride = (index) => {
    setPicking(false)
    // A new override starts on what the step runs on now.
    setOverride(index, current.default === 'default' ? DEFAULT_PROVIDER : current.default)
  }
  const cancel = () => {
    setDraft(null)
    setRefusal(null)
    setPicking(false)
  }

  // Every step with a saved or a draft override, in table order.
  const rows = PROVIDER_ELIGIBLE_STEPS.filter((step) => Object.hasOwn(saved.overrides, step.index) || Object.hasOwn(current.overrides, step.index))
  const active = PROVIDER_ELIGIBLE_STEPS.filter((step) => Object.hasOwn(current.overrides, step.index))
  const total = PROVIDER_ELIGIBLE_STEPS.length
  const onDefault = total - active.length

  return (
    <section className="project-runs-on" aria-labelledby={`runs-on-title-${project.id}`}>
      <h3 className="project-runs-on__title" id={`runs-on-title-${project.id}`}>
        Runs on
      </h3>
      <p className="project-runs-on__hint">The provider and model this project’s agent steps use when an item has not picked its own.</p>

      <div className="project-runs-on__section">Project default</div>
      <div className={`project-runs-on__default${current.default !== saved.default ? ' project-runs-on__default--changed' : ''}`}>
        <ProviderModelFields
          value={current.default}
          savedValue={saved.default}
          onChange={setDefault}
          providerLabel="Project default provider"
          modelLabel="Project default model"
          farm={farm}
        />
        <div className="project-runs-on__farm">
          {current.default === 'default' ? (
            <>
              Not set, so steps use the farm default: <b>{farm.label}</b>.
            </>
          ) : (
            <>For reference, the farm default is {farm.label}.</>
          )}
        </div>
      </div>

      <div className="project-runs-on__section">
        Step overrides{active.length > 0 ? ` · ${active.length} of ${total}` : ''}
      </div>
      {rows.length === 0 ? (
        <div className="project-runs-on__empty">No overrides. All {total} steps use the project default.</div>
      ) : (
        <ul className="project-runs-on__list" aria-label="Step overrides">
          {rows.map((step) => {
            const name = runsOnStepName(step)
            const kind = itemKindInfo(step.itemKind ?? 'change').label
            const was = Object.hasOwn(saved.overrides, step.index) ? saved.overrides[step.index] : null
            const now = Object.hasOwn(current.overrides, step.index) ? current.overrides[step.index] : null
            const state = now === null ? 'removed' : was === null ? 'added' : now !== was ? 'changed' : null
            const refused = refusal?.target === step.index
            return (
              <li
                key={step.index}
                className={`project-runs-on__row${state ? ` project-runs-on__row--${state}` : ''}${refused ? ' project-runs-on__row--invalid' : ''}`}
              >
                <div className="project-runs-on__step">
                  <div className="project-runs-on__name">{step.label}</div>
                  <div className="project-runs-on__kind">
                    {kind}
                    {state === 'added' && <span className="project-runs-on__tag project-runs-on__tag--added">new</span>}
                    {state === 'removed' && <span className="project-runs-on__tag">removing</span>}
                    {state === 'changed' && <span className="project-runs-on__tag project-runs-on__tag--changed">changed</span>}
                    {refused && <span className="project-runs-on__tag project-runs-on__tag--error">refused</span>}
                  </div>
                </div>
                {now === null ? (
                  <div className="project-runs-on__note">will use project default</div>
                ) : (
                  <ProviderModelFields
                    value={now}
                    onChange={(value) => setOverride(step.index, value)}
                    providerLabel={`${name} provider`}
                    modelLabel={`${name} model`}
                  />
                )}
                <div className="project-runs-on__rm">
                  {now === null ? (
                    <button type="button" className="project-runs-on__icon" aria-label={`Undo remove ${name}`} title="Undo" onClick={() => setOverride(step.index, was)}>
                      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                        <path d="M5 6h5a3 3 0 010 6H7" />
                        <path d="M7 3.5L4.5 6 7 8.5" />
                      </svg>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="project-runs-on__icon"
                      aria-label={`Remove ${name} override`}
                      title="Remove override"
                      onClick={() => setOverride(step.index, 'default')}
                    >
                      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                        <path d="M4 4l8 8M12 4l-8 8" />
                      </svg>
                    </button>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}

      <div className="project-runs-on__add">
        <button type="button" className="btn-outline" aria-expanded={picking} onClick={() => setPicking(!picking)}>
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
            <path d="M8 3v10M3 8h10" />
          </svg>
          Add override
        </button>
        {picking && (
          <div className="project-runs-on__picker" role="listbox" aria-label="Pick a step to override">
            {PROVIDER_STEP_GROUPS.map((group) => (
              <div key={group.kind} role="group" aria-label={itemKindInfo(group.kind).label}>
                <div className="project-runs-on__group" aria-hidden="true">
                  {itemKindInfo(group.kind).label}
                </div>
                {group.steps.map((step) => {
                  const taken = rows.includes(step)
                  return (
                    <button
                      key={step.index}
                      type="button"
                      role="option"
                      aria-selected="false"
                      aria-disabled={taken}
                      aria-label={runsOnStepName(step)}
                      className={`project-runs-on__option${taken ? ' project-runs-on__option--taken' : ''}`}
                      onClick={taken ? undefined : () => addOverride(step.index)}
                    >
                      <span>{step.label}</span>
                      <small>{taken ? 'overridden' : 'uses project default'}</small>
                    </button>
                  )
                })}
              </div>
            ))}
          </div>
        )}
      </div>

      <details className="project-runs-on__effective">
        <summary>
          What each step runs on ({onDefault} use the {current.default === 'default' ? 'farm' : 'project'} default)
        </summary>
        <table className="project-runs-on__table">
          <thead>
            <tr>
              <th>Step</th>
              <th>Runs on</th>
              <th>From</th>
            </tr>
          </thead>
          <tbody>
            {PROVIDER_STEP_GROUPS.map((group) => (
              <Fragment key={group.kind}>
                <tr className="project-runs-on__table-group">
                  <td colSpan={3}>{itemKindInfo(group.kind).label}</td>
                </tr>
                {group.steps.map((step) => {
                  const override = Object.hasOwn(current.overrides, step.index) ? current.overrides[step.index] : null
                  const source = override ? 'override' : current.default === 'default' ? 'farm default' : 'project default'
                  const value = override ?? (current.default === 'default' ? null : current.default)
                  return (
                    <tr key={step.index}>
                      <td>{step.label}</td>
                      <td>{value ? choiceLabel(value) : farm.label}</td>
                      <td>
                        <span className={`project-runs-on__src project-runs-on__src--${override ? 'override' : 'default'}`}>{source}</span>
                      </td>
                    </tr>
                  )
                })}
              </Fragment>
            ))}
          </tbody>
        </table>
      </details>

      {changes.length > 0 && (
        <div className="project-runs-on__draft" aria-live="polite">
          <div className="project-runs-on__draft-title">{plural(changes.length, 'unsaved change')}</div>
          <ChangeSummary changes={changes} />
        </div>
      )}
      {refusal && (
        <div className="gh-error" role="alert">
          <span>
            <b>Nothing was saved.</b> {refusal.text}
          </span>
        </div>
      )}
      {savedNote && (
        <div className="project-runs-on__ok" role="status">
          {savedNote}
        </div>
      )}
      <div className="project-runs-on__foot">
        <span className="project-runs-on__foot-note">{changes.length > 0 ? 'All saved together, or none' : 'No changes'}</span>
        <button type="button" className="composer__cancel" onClick={cancel} disabled={changes.length === 0}>
          Cancel
        </button>
        <button type="button" className="composer__submit composer__submit--primary" onClick={() => setSaving(true)} disabled={changes.length === 0}>
          {changes.length > 0 && <LockIcon />}
          {changes.length > 0 ? `Save ${plural(changes.length, 'change')}` : 'Save'}
        </button>
      </div>

      {saving && (
        <RunsOnSaveDialog
          project={project}
          changes={changes}
          onClose={() => setSaving(false)}
          onSaved={(result) => {
            setSaving(false)
            setCommitted({ default: result.runsOnDefault ?? 'default', overrides: { ...(result.providerDefaults ?? {}) } })
            setDraft(null)
            setSavedNote(`Saved ${plural(changes.length, 'change')}.`)
          }}
          onRefused={(err) => {
            setSaving(false)
            const target = err.target
            const name = target === 'default' ? 'Default' : STEP_BY_INDEX.has(target) ? runsOnSummaryName(STEP_BY_INDEX.get(target)) : null
            const others = changes.length - 1
            const text =
              err.message === 'stale'
                ? 'Someone else changed Runs on — reload to see their change, then save again.'
                : name && Object.hasOwn(REFUSALS, err.message)
                  ? `${name}: ${REFUSALS[err.message]}. Fix or remove that row, then save again. Your other ${plural(others, 'change')} ${others === 1 ? 'is' : 'are'} still in the draft.`
                  : `${err.message}. Your changes are still in the draft.`
            setRefusal({ target, text })
          }}
        />
      )}
    </section>
  )
}
