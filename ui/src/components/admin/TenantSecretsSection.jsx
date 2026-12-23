import { useCallback, useEffect, useState } from 'react'
import { listTenantSecrets, removeTenantSecret, setTenantSecret } from '../../api'

const PIN_NEEDED = 'Your gate PIN is needed. Find it in Your PIN and API tokens.'

function errorText(err) {
  if (err.message === 'pin_needed') return PIN_NEEDED
  return err.serverMessage || err.message
}

function when(iso) {
  const ms = Date.parse(iso)
  return Number.isNaN(ms) ? '' : `Updated ${new Date(ms).toLocaleString()}`
}

// HZ-1126: a member's own project's secrets (e.g. a customer API key), which
// Horizon passes to their project's agent steps, checks and jobs as
// environment variables. Write-only: the list shows names, and a value field
// is never filled in or shown again — Replace starts empty, and a save clears
// it. Every set, replace and remove asks for the gate PIN.
export default function TenantSecretsSection({ project }) {
  const projectId = project?.id ?? null
  const [secrets, setSecrets] = useState(null)
  const [loadError, setLoadError] = useState(null)
  // The open form: { name, replacing } — `replacing` locks the name.
  const [form, setForm] = useState({ name: '', replacing: false })
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [done, setDone] = useState(null)

  const reload = useCallback(() => {
    if (projectId == null) return Promise.resolve()
    return listTenantSecrets(projectId)
      .then((data) => {
        setSecrets(data.secrets ?? [])
        setLoadError(null)
      })
      .catch((err) => setLoadError(err.message))
  }, [projectId])

  useEffect(() => {
    reload()
  }, [reload])

  const save = async (e) => {
    e.preventDefault()
    if (busy) return
    const name = form.name.trim()
    setBusy(true)
    setError(null)
    setDone(null)
    try {
      await setTenantSecret(projectId, name, value)
      setValue('')
      setForm({ name: '', replacing: false })
      setDone(`${name} saved. The next run of this project gets it.`)
      await reload()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const remove = async (name) => {
    if (busy) return
    setBusy(true)
    setError(null)
    setDone(null)
    try {
      await removeTenantSecret(projectId, name)
      setDone(`${name} removed.`)
      await reload()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const replace = (name) => {
    setValue('')
    setError(null)
    setDone(null)
    setForm({ name, replacing: true })
  }

  return (
    <div className="panel admin__panel">
      <h2 className="panel__title admin__panel-title">Your project's secrets</h2>
      <div className="panel__subtitle">
        Named values, such as an API key, that your project's agent steps, checks and jobs get as environment variables.
        Only this project's runs get them. Once saved, a value is never shown again: you can replace or remove it.
      </div>

      {loadError && (
        <div className="gh-error" role="alert">
          {loadError}
        </div>
      )}
      {!loadError && secrets == null && <div className="gh-note">Loading your project's secrets…</div>}
      {secrets && secrets.length === 0 && <div className="gh-note">No secrets yet.</div>}
      {secrets && secrets.length > 0 && (
        <ul className="tenant-secrets__list" aria-label="Secrets">
          {secrets.map((secret) => (
            <li key={secret.name} className="api-token-row">
              <span className="api-token-row__name">{secret.name}</span>
              <span className="api-token-row__dates">{when(secret.updatedAt)}</span>
              <button
                type="button"
                className="api-token-row__revoke"
                aria-label={`Replace ${secret.name}`}
                onClick={() => replace(secret.name)}
                disabled={busy}
              >
                Replace
              </button>
              <button
                type="button"
                className="api-token-row__revoke"
                aria-label={`Remove ${secret.name}`}
                onClick={() => remove(secret.name)}
                disabled={busy}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}

      {projectId != null && (
        <form className="repo-checks__form" onSubmit={save}>
          <label className="field">
            <span className="field__label">Name</span>
            <input
              className="field__input"
              value={form.name}
              readOnly={form.replacing}
              placeholder="FINTEKKERS_API_KEY"
              maxLength={64}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setForm({ name: e.target.value.toUpperCase(), replacing: false })}
            />
          </label>
          <label className="field">
            <span className="field__label">{form.replacing ? `New value for ${form.name}` : 'Value'}</span>
            <input
              className="field__input"
              type="password"
              value={value}
              maxLength={4096}
              autoComplete="new-password"
              onChange={(e) => setValue(e.target.value)}
            />
          </label>
          <div className="gh-note">Letters A–Z, digits and _. Names Horizon sets itself, such as PATH or GITHUB_TOKEN, are refused.</div>
          {error && (
            <div className="gh-error" role="alert">
              {error}
            </div>
          )}
          {done && (
            <div className="gh-success" role="status">
              {done}
            </div>
          )}
          <div className="composer__actions">
            {form.replacing && (
              <button type="button" className="composer__cancel" onClick={() => setForm({ name: '', replacing: false })} disabled={busy}>
                Cancel
              </button>
            )}
            <button className="composer__submit" type="submit" disabled={busy || !form.name.trim() || !value}>
              {busy ? 'Saving…' : form.replacing ? 'Replace secret' : 'Save secret'}
            </button>
          </div>
        </form>
      )}
    </div>
  )
}
