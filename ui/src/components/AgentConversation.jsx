import { useEffect, useRef, useState } from 'react'
import { createAgentPlan, getAgentHistory, getAgentTurn, sendAgentMessage } from '../api'
import { STEPS, gateStepIndexes } from '../../../domain/js/lifecycle.js'
import { ChangeSetDialog } from './ChangeSetDialog'
import { ChatIcon } from './icons'

// HZ-993: the Agent screen's conversation with the project's agent (HZ-992:
// one session per project, run by the farm). The owner's messages go through
// /api/project-agents/:id/messages and each reply is read back by its turn.
// HZ-1061: Horizon stores the thread, per project and channel, so every tab
// and device shows the same one — exactly the turns the agent gets as its
// history. It is loaded from /api/project-agents/:id/history; nothing of it
// is kept in sessionStorage, and the keys older builds wrote there
// (horizon.agent.<id>) are removed on load.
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
// HZ-1059: a message holds at most MESSAGE_LIMIT characters, the server's
// stated limit (server/src/projectAgent.js MESSAGE_TEXT_MAX). The composer's
// foot row shows a live count against it, turns amber from NEAR of it, and
// over it names the limit and keeps Send off. A refusal the page knows gets
// its own sentence; any other 4xx reason is shown in the server's words, and
// never a 5xx body, a stack trace or a multi-line string.

const FIRST_GATE = STEPS[gateStepIndexes(STEPS, 'plan')[0]].label
const POLL_MS = 2000
const LEGACY_KEY_PREFIX = 'horizon.agent.'
const HISTORY_ERROR = 'The conversation could not be loaded. Reload to try again.'
const MESSAGE_LIMIT = 20000
const NEAR = 0.9
const LONG_MESSAGE = 400
const REASON_MAX = 200

const fmt = (n) => n.toLocaleString('en-US')
const characters = (n) => `${fmt(n)} ${n === 1 ? 'character' : 'characters'}`
// Every sentence that names the limit, so the wording cannot split.
const LIMIT_COPY = {
  over: (count) => `Too long to send: messages are limited to ${fmt(MESSAGE_LIMIT)} characters. Remove ${characters(count - MESSAGE_LIMIT)}.`,
  overCompact: (count) => `Over the ${fmt(MESSAGE_LIMIT)}-character limit. Remove ${fmt(count - MESSAGE_LIMIT)}.`,
  left: (count) => `${characters(MESSAGE_LIMIT - count)} left`,
  refused: (limit) => `Not sent: the server counts this message as over the ${fmt(limit)}-character limit. Your text is back in the box below.`,
}

const SEND_ERRORS = {
  owner_required: 'Only the owner talks to the project agent. Nothing was sent.',
  project_disabled: 'This project is disabled, so its agent is not running. Nothing was sent.',
  'farm unavailable': 'The project agent is not running right now. Nothing was sent.',
  agent_unavailable: 'The project agent is not running right now. Nothing was sent.',
  network: 'The server did not answer. Nothing was sent.',
  invalid_body: 'The server could not read this message. Nothing was sent.',
}
const NOT_SENT = 'The message was not sent.'

// The banner for a refused send: { text, reason? }. A reason is the server's
// own 4xx code or sentence, only when it is one short plain line.
function sendError(err) {
  if (err.message === 'message_too_long') return { text: LIMIT_COPY.refused(Number.isInteger(err.limit) && err.limit > 0 ? err.limit : MESSAGE_LIMIT) }
  if (Object.hasOwn(SEND_ERRORS, err.message)) return { text: SEND_ERRORS[err.message] }
  const reason = err.message
  const stated =
    err.status >= 400 && err.status < 500 && typeof reason === 'string' && reason.length > 0 && reason.length <= REASON_MAX && !/^HTTP \d+$/.test(reason) && !/[\r\n]|Error:|\bat \S+:\d+/.test(reason)
  return stated ? { text: `${NOT_SENT} The server said:`, reason } : { text: NOT_SENT }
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

// The thread older builds kept per tab; the server holds it now.
function removeLegacyThreads() {
  try {
    for (const key of Object.keys(sessionStorage)) if (key.startsWith(LEGACY_KEY_PREFIX)) sessionStorage.removeItem(key)
  } catch {
    // Storage unavailable: there is nothing to remove.
  }
}

const paragraphs = (text) =>
  String(text ?? '')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)

function OwnerText({ text }) {
  const [open, setOpen] = useState(false)
  if (text.length <= LONG_MESSAGE) return <div className="msg__body">{text}</div>
  return (
    <>
      <div className={`msg__body msg__body--long${open ? ' is-open' : ''}`}>{text}</div>
      <button type="button" className="msg__more" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? 'Show less' : `Show all · ${characters(text.length)}`}
      </button>
    </>
  )
}

function AgentWho() {
  return (
    <div className="msg__who">
      <span className="msg__who-dot" aria-hidden="true" />
      Agent
    </div>
  )
}

function Reply({ turn }) {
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
  const [entries, setEntries] = useState([])
  const [turns, setTurns] = useState({})
  const [historyError, setHistoryError] = useState(false)
  const [threadProject, setThreadProject] = useState(project.id)
  const [text, setText] = useState('')
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState(null)
  const [applying, setApplying] = useState(false)
  const [applyMessage, setApplyMessage] = useState(null)
  const threadRef = useRef(null)

  // Another project: its thread replaces this one before anything renders.
  if (threadProject !== project.id) {
    setThreadProject(project.id)
    setEntries([])
    setTurns({})
    setHistoryError(false)
  }

  useEffect(removeLegacyThreads, [])

  // The stored thread, oldest first. Turns sent before it arrives stay after
  // it; a reply for another project, still on its way, is dropped.
  useEffect(() => {
    let live = true
    getAgentHistory(project.id).then(
      ({ turns: stored = [] }) => {
        if (!live) return
        const ids = new Set(stored.map((t) => t.turnId))
        setEntries((cur) => [...stored.map(({ turnId, text }) => ({ kind: 'turn', turnId, text })), ...cur.filter((e) => !ids.has(e.turnId))])
        setTurns((cur) => ({
          ...Object.fromEntries(stored.map(({ turnId, status, reply, notes, changeSetId, error }) => [turnId, { status, reply, notes, changeSetId, error }])),
          ...cur,
        }))
      },
      () => live && setHistoryError(true),
    )
    return () => {
      live = false
    }
  }, [project.id])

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

  const count = text.length
  const over = count > MESSAGE_LIMIT
  const near = !over && count >= MESSAGE_LIMIT * NEAR

  async function send() {
    const message = text.trim()
    if (!message || !isOwner || over) return
    const local = `local-${Date.now()}`
    setText('')
    setEntries((cur) => [...cur, { kind: 'turn', local, turnId: null, text: message }])
    try {
      const { turnId } = await sendAgentMessage(project.id, message)
      setEntries((cur) => cur.map((e) => (e.local === local ? { kind: 'turn', local, turnId, text: message } : e)))
    } catch (err) {
      setEntries((cur) => cur.map((e) => (e.local === local ? { ...e, error: sendError(err) } : e)))
      setText((cur) => cur || message)
    }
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
        {historyError && (
          <div className="banner banner--error" role="alert">
            {HISTORY_ERROR}
          </div>
        )}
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
            <div key={e.local ?? e.turnId ?? i} className="msg-pair">
              <div className="msg msg--owner">
                <OwnerText text={e.text} />
                {e.error && (
                  <div className="banner banner--error" role="alert">
                    {e.error.text}
                    {e.error.reason && <span className="banner__reason">{e.error.reason}</span>}
                  </div>
                )}
              </div>
              {e.turnId && (
                <div className="msg">
                  <AgentWho />
                  <Reply turn={turns[e.turnId]} />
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
        <div className={`compose__box${over ? ' compose__box--over' : ''}`}>
          <textarea
            className="compose__input"
            aria-label="Message the agent"
            placeholder={compact ? 'Message…' : 'Message the agent…'}
            rows={1}
            value={text}
            disabled={!isOwner}
            aria-invalid={over}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                send()
              }
            }}
          />
          <button type="submit" className="btn-primary" disabled={!isOwner || !text.trim() || over}>
            Send
          </button>
        </div>
        <div className="compose__foot">
          {over ? (
            <div className="compose__error" role="alert">
              {compact ? LIMIT_COPY.overCompact(count) : LIMIT_COPY.over(count)}
            </div>
          ) : near ? (
            <div className="compose__hint">{LIMIT_COPY.left(count)}</div>
          ) : (
            !compact && <div className="compose__hint">{isOwner ? 'Enter to send · Shift+Enter for a new line' : 'Only the owner talks to the project agent.'}</div>
          )}
          <div className={`compose__count${over ? ' compose__count--over' : near ? ' compose__count--near' : ''}`} aria-live="polite">
            {fmt(count)} / {fmt(MESSAGE_LIMIT)}
          </div>
        </div>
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
