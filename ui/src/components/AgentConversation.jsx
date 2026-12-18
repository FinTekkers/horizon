import { useEffect, useRef, useState } from 'react'
import { createAgentPlan, getAgentTurn, sendAgentMessage } from '../api'
import { STEPS, gateStepIndexes } from '../../../domain/js/lifecycle.js'
import { NO_REPLY, causeMessage } from '../domain/agentTurnCauses'
import { ChangeSetDialog } from './ChangeSetDialog'
import { ChatIcon } from './icons'

// HZ-993: the Agent screen's conversation with the project's agent (HZ-992:
// one session per project, run by the farm). The owner's messages go through
// /api/project-agents/:id/messages and each reply is read back by its turn.
// The thread this tab has had is kept per project in sessionStorage, so a
// reload shows it again; the farm keeps the replies.
//
// Two cards carry the thread's actions, one primary button each:
//   - Proposed Plan, while the conversation has no Plan: its title, outcome,
//     metric and guardrails, and Create Plan — the Plan is stored at revision
//     1 and runs to its first gate. Creating it files nothing; the request
//     goes through pinFetch, so the PIN dialog opens only if the session is
//     not PIN-verified.
//   - the Plan's change set while it waits (HZ-989/HZ-990), and Apply change
//     set…, which opens the existing one-PIN approval dialog.
//
// HZ-1057: a failed turn names its stored cause (turn.errorCode). A No reply
// turn offers Retry once: it sends the same text again as a new turn through
// the same send path, so it never calls an action route.

const FIRST_GATE = STEPS[gateStepIndexes(STEPS, 'plan')[0]].label
const POLL_MS = 2000
const KEEP = 50

const SEND_ERRORS = {
  owner_required: 'Only the owner talks to the project agent. Nothing was sent.',
  project_disabled: 'This project is disabled, so its agent is not running. Nothing was sent.',
  'farm unavailable': 'The project agent is not running right now. Nothing was sent.',
  agent_unavailable: 'The project agent is not running right now. Nothing was sent.',
  network: 'The server did not answer. Nothing was sent.',
}
const CREATE_ERRORS = {
  pin_needed: 'Enter your gate PIN to create the Plan.',
  human_gate_key_required: 'The gate PIN was not accepted.',
  network: 'the server did not answer',
  project_has_no_repo: 'this project has no repository to file it on',
  project_not_enabled: 'this project is disabled',
  scope_repo_not_in_project: 'that repository is not in this project',
}
const APPLY_ERROR = 'The change set was not applied.'

const storageKey = (projectId) => `horizon.agent.${projectId}`

function readThread(projectId) {
  try {
    const raw = JSON.parse(sessionStorage.getItem(storageKey(projectId)) ?? '[]')
    return Array.isArray(raw) ? raw.filter((e) => e && (e.kind === 'turn' || e.kind === 'created')) : []
  } catch {
    return []
  }
}

function writeThread(projectId, entries) {
  try {
    const kept = entries.filter((e) => (e.kind === 'turn' && e.turnId) || e.kind === 'created').slice(-KEEP)
    sessionStorage.setItem(
      storageKey(projectId),
      JSON.stringify(kept.map(({ kind, turnId, text, id, revision, retryOf, retried }) => ({ kind, turnId, text, id, revision, retryOf, retried }))),
    )
  } catch {
    // Storage unavailable: the thread lasts until the tab reloads.
  }
}

const paragraphs = (text) =>
  String(text ?? '')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)

function AgentWho() {
  return (
    <div className="msg__who">
      <span className="msg__who-dot" aria-hidden="true" />
      Agent
    </div>
  )
}

function RetryIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M13 8a5 5 0 1 1-1.6-3.7M11.6 1.8v2.8H8.8" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function TurnError({ code, cause, retried, onRetry }) {
  return (
    <div className="banner banner--error turn-error" role="alert">
      <div className="turn-error__head">
        <svg className="turn-error__icon" viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
          <path d="M8 4.6v4.2" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
          <circle cx="8" cy="11.2" r="0.95" fill="currentColor" />
        </svg>
        <div>
          <div className="turn-error__title">{cause.title}</div>
          <div className="turn-error__text">{cause.text}</div>
        </div>
      </div>
      <div className="turn-error__foot">
        <span className="turn-error__code" title="Stored cause code">
          {code}
        </span>
        <span className="turn-error__safe">Nothing was changed.</span>
        {code === NO_REPLY &&
          (retried ? (
            <span className="turn-error__retried">
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M8 3v10M4 9l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              Retried below
            </span>
          ) : (
            onRetry && (
              <button type="button" className="btn-outline" onClick={onRetry}>
                <RetryIcon />
                Retry
              </button>
            )
          ))}
      </div>
    </div>
  )
}

function Reply({ turn, retried, onRetry }) {
  if (!turn || turn.status === 'pending') {
    return (
      <div className="msg__body" aria-label="The agent is replying">
        <span className="msg__thinking" aria-hidden="true">
          <span />
          <span />
          <span />
        </span>
      </div>
    )
  }
  const cause = turn.status === 'failed' ? causeMessage(turn.errorCode) : null
  if (cause) {
    return (
      <div className="msg__body">
        <TurnError code={turn.errorCode} cause={cause} retried={retried} onRetry={onRetry} />
      </div>
    )
  }
  // A turn stored before HZ-1057 has no cause code: its own text, as before.
  if (turn.status === 'failed') {
    return (
      <div className="msg__body">
        <div className="banner banner--error" role="alert">
          No reply: {turn.error || 'the agent did not answer'}.
        </div>
      </div>
    )
  }
  return (
    <div className="msg__body">
      {paragraphs(turn.reply).map((p, i) => (
        <p key={i}>{p}</p>
      ))}
      {turn.notes?.length > 0 && (
        <ul className="msg__notes">
          {turn.notes.map((note, i) => (
            <li key={i}>{note}</li>
          ))}
        </ul>
      )}
    </div>
  )
}

function ProposedPlan({ fields, onChange, repos, busy, error, onCreate }) {
  const ready = fields.title.trim().length >= 3 && fields.outcome.trim().length >= 10 && fields.metric.trim().length >= 5 && (repos.length < 2 || fields.repo)
  const field = (name, label, { multiline = true, placeholder } = {}) => (
    <label className="propose__field">
      <span className="composer__field-label">{label}</span>
      {multiline ? (
        <textarea className="field__input field__textarea field__textarea--short" value={fields[name]} placeholder={placeholder} disabled={busy} onChange={(e) => onChange({ [name]: e.target.value })} />
      ) : (
        <input className="field__input" value={fields[name]} placeholder={placeholder} disabled={busy} onChange={(e) => onChange({ [name]: e.target.value })} />
      )}
    </label>
  )
  return (
    <div className="msg">
      <AgentWho />
      <div className="msg__body">
        <p>Here is the Plan as it stands. Change anything, then create it.</p>
        <section className="propose" aria-label="Proposed Plan">
          <div className="propose__title">Proposed Plan</div>
          {field('title', 'Title', { multiline: false, placeholder: 'One line naming the Plan' })}
          {field('outcome', 'Outcome', { placeholder: 'What is true once the Plan is done' })}
          {field('metric', 'Success metric', { placeholder: 'How you will know' })}
          {field('guardrails', 'Guardrails', { placeholder: 'What must not change (optional)' })}
          {repos.length > 1 && (
            <label className="propose__field">
              <span className="composer__field-label">Repository</span>
              <select className="composer__select" value={fields.repo} disabled={busy} onChange={(e) => onChange({ repo: e.target.value })}>
                <option value="">Choose a repository</option>
                {repos.map((r) => (
                  <option key={r.repo} value={r.repo}>
                    {r.repo}
                  </option>
                ))}
              </select>
            </label>
          )}
          {error && (
            <div className="banner banner--error" role="alert">
              Could not create the Plan: {error}. Nothing was stored.
            </div>
          )}
          <div className="propose__actions">
            <button type="button" className="btn-primary" disabled={!ready || busy} onClick={onCreate}>
              {busy ? 'Creating…' : error ? 'Try again' : 'Create Plan'}
            </button>
            <span className="agent__meta">Starts at revision 1, first gate: {FIRST_GATE}</span>
          </div>
        </section>
      </div>
    </div>
  )
}

function ChangeSetCard({ planId, set, message, onApply }) {
  return (
    <div className="msg">
      <AgentWho />
      <div className="msg__body">
        <section className="propose" aria-label="Change set">
          <div className="propose__title">
            Change set · {planId} revision {set.revision}
          </div>
          <ul className="propose__list">
            {set.lines.map((line) => (
              <li key={line.key}>
                <span className={`chg chg--${line.type === 'follow_up' ? 'add' : 'edit'}`}>{line.type === 'edit' ? 'Edit' : line.type === 'send_back' ? 'Send back' : 'Follow-up'}</span>
                <span>
                  {line.item}
                  {line.title ? `: ${line.title}` : ''}
                </span>
              </li>
            ))}
          </ul>
          {message && (
            <div className="banner banner--error" role="alert">
              {message}
            </div>
          )}
          <div className="propose__actions">
            <button type="button" className="btn-primary" onClick={onApply}>
              Apply change set…
            </button>
            <span className="agent__meta">Asks for your PIN</span>
          </div>
        </section>
      </div>
    </div>
  )
}

const EMPTY_FIELDS = { title: '', outcome: '', metric: '', guardrails: '', repo: '' }

export default function AgentConversation({ project, plan, pendingSet, drafting, fields, onFieldsChange, onStartDraft, onCreated, onPlanChanged, isOwner, compact = false }) {
  const [entries, setEntries] = useState(() => readThread(project.id))
  const [turns, setTurns] = useState({})
  const [text, setText] = useState('')
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState(null)
  const [applying, setApplying] = useState(false)
  const [applyMessage, setApplyMessage] = useState(null)
  const threadRef = useRef(null)
  // Turn ids already retried: a second click before the re-render sends nothing.
  const retriedRef = useRef(new Set())

  useEffect(() => writeThread(project.id, entries), [project.id, entries])

  // Every turn still waiting is read again every POLL_MS until it settles.
  const waiting = entries.filter((e) => e.kind === 'turn' && e.turnId && (!turns[e.turnId] || turns[e.turnId].status === 'pending')).map((e) => e.turnId)
  const waitingKey = waiting.join(',')
  useEffect(() => {
    if (!waitingKey) return undefined
    let live = true
    const read = () =>
      waitingKey.split(',').forEach((turnId) =>
        getAgentTurn(project.id, turnId).then(
          (turn) => {
            if (!live) return
            setTurns((cur) => ({ ...cur, [turnId]: turn }))
            if (turn.status === 'done' && turn.changeSetId != null) onPlanChanged()
          },
          (err) => live && err.status === 404 && setTurns((cur) => ({ ...cur, [turnId]: { status: 'failed', error: 'the farm no longer has this reply' } })),
        ),
      )
    read()
    const timer = setInterval(read, POLL_MS)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [project.id, waitingKey, onPlanChanged])

  useEffect(() => {
    const el = threadRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [entries.length, turns, drafting, pendingSet])

  async function sendText(message, retryOf) {
    const local = `local-${Date.now()}`
    const extra = retryOf ? { retryOf } : {}
    setEntries((cur) => [...cur, { kind: 'turn', local, turnId: null, text: message, ...extra }])
    try {
      const { turnId } = await sendAgentMessage(project.id, message)
      setEntries((cur) => cur.map((e) => (e.local === local ? { kind: 'turn', turnId, text: message, ...extra } : e)))
    } catch (err) {
      setEntries((cur) => cur.map((e) => (e.local === local ? { ...e, error: SEND_ERRORS[err.message] ?? 'The message was not sent.' } : e)))
    }
  }

  function send() {
    const message = text.trim()
    if (!message || !isOwner) return
    setText('')
    sendText(message)
  }

  // Retry sends the failed turn's own text as a new turn, once.
  function retry(entry) {
    if (!isOwner || retriedRef.current.has(entry.turnId)) return
    retriedRef.current.add(entry.turnId)
    setEntries((cur) => cur.map((e) => (e.kind === 'turn' && e.turnId === entry.turnId ? { ...e, retried: true } : e)))
    sendText(entry.text, entry.turnId)
  }

  async function create() {
    setCreating(true)
    setCreateError(null)
    const body = {
      title: fields.title.trim(),
      outcome: fields.outcome.trim(),
      metric: fields.metric.trim(),
      ...(fields.guardrails.trim() ? { guardrails: fields.guardrails.trim() } : {}),
      ...(fields.repo ? { repo: fields.repo } : {}),
    }
    try {
      const { id, revision } = await createAgentPlan(project.id, body)
      setEntries((cur) => [...cur, { kind: 'created', id, revision }])
      onFieldsChange(EMPTY_FIELDS)
      onCreated(id)
    } catch (err) {
      setCreateError(Object.hasOwn(CREATE_ERRORS, err.message) ? CREATE_ERRORS[err.message] : err.message || 'the server refused it')
    } finally {
      setCreating(false)
    }
  }

  const lastOwnerText = [...entries].reverse().find((e) => e.kind === 'turn')?.text ?? ''
  const startDraft = () => {
    if (!fields.outcome && lastOwnerText) onFieldsChange({ ...fields, outcome: lastOwnerText })
    onStartDraft()
  }
  const empty = entries.length === 0 && !drafting && !pendingSet
  const meta = plan ? `${plan.title} · ${plan.id}` : drafting ? 'Drafting a Plan' : 'New conversation'

  return (
    <section className="agent__chat" aria-label="Conversation">
      {!compact && (
        <div className="agent__chat-head">
          <h2 className="agent__h">Agent</h2>
          <span className="agent__meta">{meta}</span>
        </div>
      )}
      <div className="agent__thread" ref={threadRef}>
        {empty && (
          <div className="empty">
            <div className="empty__icon" aria-hidden="true">
              <ChatIcon size={22} />
            </div>
            <div className="empty__title">{plan ? `Talk to the agent about ${plan.id}` : `What should ${project.name} do next?`}</div>
            <div className="empty__text">
              {plan
                ? 'It proposes changes to this Plan as a change set. You apply them with your PIN.'
                : 'Ask the project’s agent about its work, or draft a Plan here and create it when it looks right.'}
            </div>
            <div className="suggest">
              {!plan && (
                <button type="button" className="suggest__chip" onClick={startDraft}>
                  Draft a Plan
                </button>
              )}
              <button type="button" className="suggest__chip" onClick={() => setText(plan ? `What should change in ${plan.id}?` : 'What is blocked right now?')}>
                {plan ? `What should change in ${plan.id}?` : 'What is blocked right now?'}
              </button>
            </div>
          </div>
        )}
        {entries.map((e, i) =>
          e.kind === 'created' ? (
            <div className="msg" key={`created-${e.id}`}>
              <AgentWho />
              <div className="msg__body">
                <div className="propose propose--done">
                  <div className="propose__title">Proposed Plan</div>
                  <span className="propose__done" role="status">
                    Created as {e.id}
                    {e.revision ? ` · revision ${e.revision}` : ''}
                  </span>
                </div>
              </div>
            </div>
          ) : (
            <div key={e.turnId ?? e.local ?? i} className="msg-pair">
              <div className="msg msg--owner">
                {e.retryOf && (
                  <span className="msg__retry-of">
                    <RetryIcon />
                    Retry
                  </span>
                )}
                <div className="msg__body">{e.text}</div>
                {e.error && (
                  <div className="banner banner--error" role="alert">
                    {e.error}
                  </div>
                )}
              </div>
              {e.turnId && (
                <div className="msg">
                  <AgentWho />
                  <Reply turn={turns[e.turnId]} retried={e.retried} onRetry={isOwner ? () => retry(e) : null} />
                </div>
              )}
            </div>
          ),
        )}
        {!plan && !empty && !drafting && (
          <div className="suggest suggest--start">
            <button type="button" className="suggest__chip" onClick={startDraft}>
              Draft a Plan from this conversation
            </button>
          </div>
        )}
        {drafting && !plan && (
          <ProposedPlan
            fields={fields}
            onChange={(change) => onFieldsChange({ ...fields, ...change })}
            repos={project.repos ?? []}
            busy={creating}
            error={createError}
            onCreate={create}
          />
        )}
        {plan && pendingSet && <ChangeSetCard planId={plan.id} set={pendingSet} message={applyMessage} onApply={() => setApplying(true)} />}
      </div>
      <form
        className="compose"
        onSubmit={(e) => {
          e.preventDefault()
          send()
        }}
      >
        <div className="compose__box">
          <textarea
            className="compose__input"
            aria-label="Message the agent"
            placeholder={compact ? 'Message…' : 'Message the agent…'}
            rows={1}
            value={text}
            disabled={!isOwner}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                send()
              }
            }}
          />
          <button type="submit" className="btn-primary" disabled={!isOwner || !text.trim()}>
            Send
          </button>
        </div>
        {!compact && (
          <div className="compose__hint">{isOwner ? 'Enter to send · Shift+Enter for a new line' : 'Only the owner talks to the project agent.'}</div>
        )}
      </form>
      {applying && pendingSet && (
        <ChangeSetDialog
          planId={plan.id}
          setHash={pendingSet.setHash}
          sheet={compact}
          onClose={() => setApplying(false)}
          onApplied={({ error }) => {
            setApplying(false)
            setApplyMessage(error ? `${APPLY_ERROR} ${error}` : null)
            onPlanChanged()
          }}
        />
      )}
    </section>
  )
}
