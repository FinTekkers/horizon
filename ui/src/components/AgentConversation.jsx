import { useEffect, useRef, useState } from 'react'
import { approveGate, createAgentPlan, getAgentHistory, getAgentTurn, sendAgentMessage, sendItemFeedback, setItemPriority, startNewAgentConversation } from '../api'
import { STEPS, gateStepIndexes } from '../../../domain/js/lifecycle.js'
import { NO_REPLY, causeMessage } from '../domain/agentTurnCauses'
import { ChangeSetDialog } from './ChangeSetDialog'
import ConfirmGateDialog from './ConfirmGateDialog'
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
// HZ-1060: New conversation, in the chat head, asks the farm to start the
// project's next turn in a fresh model session. Only that session changes.
// The thread keeps every earlier entry, faded above a marker that Horizon
// stores with the thread (the history's `resets`), so it is still there
// after a reload, on every tab; the agent gets only the turns after it. A turn the farm ran
// in a rolled-over session (it neared the context limit) gets a lighter
// marker before it.
//
// HZ-1059: a message holds at most MESSAGE_LIMIT characters, the server's
// stated limit (server/src/projectAgent.js MESSAGE_TEXT_MAX). The composer's
// foot row shows a live count against it, turns amber from NEAR of it, and
// over it names the limit and keeps Send off. A refusal the page knows gets
// its own sentence; any other 4xx reason is shown in the server's words, and
// never a 5xx body, a stack trace or a multi-line string.
//
// HZ-1057: a failed turn names its stored cause (turn.errorCode, kept in the
// stored thread too). A No reply turn offers Retry once: it sends the same
// text again as a new turn through the same send path, so it never calls an
// action route. A later turn with the same text marks it retried, so a
// reload shows the same.
//
// HZ-1055: a reply's proposed actions — set a priority, send feedback, open
// a gate's approval — show on the reply as one row and button each. The agent
// never acts; only the owner's click does, through the item's own owner route.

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
const RESET_ERRORS = {
  owner_required: 'Only the owner can start a new conversation.',
  project_disabled: 'This project is disabled, so its agent is not running.',
  'farm unavailable': 'The project agent is not running right now.',
  network: 'The server did not answer.',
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

// HZ-1055: the proposal types this screen acts on, by their row's chip. Any
// other type is not shown. A proposal is data: every string in it renders as
// text, and proposalRequest sends only the fields its route already takes.
const PROPOSAL_CHIPS = { set_priority: 'Priority', feedback: 'Feedback', open_gate: 'Gate' }
// The route's refusal, read for the owner; an unread one shows word for word.
const ACTION_REASONS = {
  item_changed: (id) => `${id} changed after this was proposed`,
  stale_step: (id) => `${id} is no longer waiting at that gate`,
  closed: (id) => `${id} is closed`,
  abandoned: (id) => `${id} was abandoned`,
  not_found: (id) => `${id} no longer exists`,
  project_not_active: () => 'its project is disabled',
  route_retired: (id) => `${id}’s agent step is running — retry it with the note from the item’s page`,
  human_gate_key_required: () => 'the gate PIN was not accepted',
  pin_needed: () => 'no gate PIN was entered',
  not_in_view: (id) => `open ${id} to approve this gate`,
}
// A missing or wrong gate PIN refuses only that attempt: the row stays open
// for the right PIN. Every other refusal locks it — the proposal is spent.
const PIN_REFUSALS = new Set(['human_gate_key_required', 'pin_needed'])
const OFFLINE = 'Not sent: Horizon could not be reached. Nothing was changed.'

const isText = (value) => typeof value === 'string' && value.length > 0

// The turn's proposals this screen can act on, in order.
export function shownProposals(turn) {
  const list = Array.isArray(turn?.proposals) ? turn.proposals : []
  return list.filter(
    (p) =>
      p &&
      Object.hasOwn(PROPOSAL_CHIPS, p.type) &&
      [p.id, p.itemId, p.label, p.basis?.updatedAt].every(isText) &&
      (p.type !== 'set_priority' || isText(p.priority)) &&
      (p.type !== 'feedback' || isText(p.message)) &&
      (p.type !== 'open_gate' || isText(p.stepKey)),
  )
}

// The one request a priority or feedback click makes: the route's own
// fields, and the basis the route checks. Nothing else in the proposal goes.
export function proposalRequest(p, ifUpdatedAt = p.basis.updatedAt) {
  if (p.type === 'set_priority') return () => setItemPriority(p.itemId, p.priority, { ifUpdatedAt })
  if (p.type === 'feedback') return () => sendItemFeedback(p.itemId, p.message, { ifUpdatedAt })
  return null
}

const clock = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

function doneText(p, at) {
  if (p.type === 'set_priority') return `Priority is ${p.priority} · set by you at ${clock(at)}`
  if (p.type === 'feedback') return `Feedback sent · by you at ${clock(at)}`
  return `Approved · by you at ${clock(at)}`
}

function refusalReason(p, code) {
  return Object.hasOwn(ACTION_REASONS, code) ? ACTION_REASONS[code](p.itemId) : code
}

function ProposalRow({ proposal: p, basis, done, onDone }) {
  const [state, setState] = useState({ busy: false, refused: null, locked: false, offline: false })
  const [confirming, setConfirming] = useState(false)

  async function act(run) {
    const refuse = (code) => setState({ busy: false, refused: refusalReason(p, code), locked: !PIN_REFUSALS.has(code), offline: false })
    setState({ busy: true, refused: null, locked: false, offline: false })
    try {
      // approveGate answers rather than rejects: { ok: true } is the move; an
      // error code is /move's refusal; neither is an item this tab has not loaded.
      const result = await run()
      if (result?.ok !== true) return refuse(isText(result?.error) ? result.error : 'not_in_view')
      setState({ busy: false, refused: null, locked: false, offline: false })
      onDone(p, result)
    } catch (err) {
      if (err.message === 'network') setState({ busy: false, refused: null, locked: false, offline: true })
      else refuse(err.message)
    }
  }

  const click = () => {
    if (p.type === 'open_gate') setConfirming(true)
    else act(proposalRequest(p, basis))
  }
  const approve = () => {
    setConfirming(false)
    act(() => approveGate(p.itemId, '', { from: p.stepKey }))
  }
  const working = p.type === 'set_priority' ? 'Setting…' : p.type === 'feedback' ? 'Sending…' : 'Approving…'
  const chip = p.type === 'set_priority' ? 'priority' : p.type === 'feedback' ? 'feedback' : 'gate'

  return (
    <li className={`propose__act${done ? ' propose__act--done' : state.refused ? ' propose__act--refused' : ''}`} aria-label={`${PROPOSAL_CHIPS[p.type]} ${p.itemId}`}>
      <div className="propose__act-row">
        <div className="propose__act-what">
          <div className="propose__act-line">
            <span className={`chg chg--${chip}`}>{PROPOSAL_CHIPS[p.type]}</span>
            <span className="propose__act-key">{p.itemId}</span>
            {isText(p.title) ? p.title : null}
          </div>
          {done ? (
            <div className="propose__act-status propose__act-status--done" role="status">
              {doneText(p, done.at)}
            </div>
          ) : p.type === 'set_priority' ? (
            <div className="propose__act-detail">
              {isText(p.fromPriority) ? `${p.fromPriority} → ` : 'To '}
              <b>{p.priority}</b>
            </div>
          ) : p.type === 'feedback' ? (
            <div className="propose__act-quote">{p.message}</div>
          ) : (
            <div className="propose__act-detail">
              Waiting at <b>{isText(p.gateLabel) ? p.gateLabel : p.stepKey}</b> · your PIN if the gate asks for it
            </div>
          )}
        </div>
        {!done && (
          <button
            type="button"
            className={`btn-outline${p.type === 'open_gate' ? ' btn-outline--gate' : ''} propose__act-btn`}
            disabled={state.busy || state.locked}
            onClick={click}
          >
            {state.busy ? working : state.offline ? 'Try again' : p.label}
          </button>
        )}
      </div>
      {state.refused && (
        <div className="banner banner--error" role="alert">
          Not done: the server refused it. {p.itemId} is unchanged. <span className="banner__reason">{state.refused}</span>
        </div>
      )}
      {state.offline && (
        <div className="banner banner--error" role="alert">
          {OFFLINE}
        </div>
      )}
      {confirming && <ConfirmGateDialog itemId={p.itemId} gateLabel={isText(p.gateLabel) ? p.gateLabel : p.stepKey} onConfirm={approve} onCancel={() => setConfirming(false)} />}
    </li>
  )
}

// A reply that proposes nothing shows no card. `acted` holds the proposals
// this tab already acted on, so they show done rather than offered again.
// Horizon's stored thread keeps no proposal, so a reply read back from it
// after a reload shows none. A click that wrote moves its item's updatedAt:
// the card's other proposals for that item are rebased on the route's answer,
// so the owner's own click never makes them stale. Any other change still does.
function ProposedActions({ turn, acted, onActed }) {
  const [rebased, setRebased] = useState({})
  const proposals = shownProposals(turn)
  if (proposals.length === 0) return null
  const done = (p, result) => {
    if (isText(result?.updatedAt)) setRebased((cur) => ({ ...cur, [p.itemId]: result.updatedAt }))
    onActed(p.id)
  }
  return (
    <section className="propose" aria-label="Proposed actions">
      <div className="propose__title">
        Proposed actions <span className="propose__sub">· {proposals.length}</span>
      </div>
      <ul className="propose__acts">
        {proposals.map((p) => (
          <ProposalRow
            key={p.id}
            proposal={p}
            basis={Object.hasOwn(rebased, p.itemId) ? rebased[p.itemId] : p.basis.updatedAt}
            done={acted && Object.hasOwn(acted, p.id) ? acted[p.id] : null}
            onDone={done}
          />
        ))}
      </ul>
      <div className="propose__foot">Each button acts as you, through the item’s own route.</div>
    </section>
  )
}

// The thread older builds kept per tab; the server holds it now.
function removeLegacyThreads() {
  try {
    for (const key of Object.keys(sessionStorage)) if (key.startsWith(LEGACY_KEY_PREFIX)) sessionStorage.removeItem(key)
  } catch {
    // Storage unavailable: there is nothing to remove.
  }
}

// HZ-1060: the stored thread as entries — each turn, with each stored New
// conversation marker after the turn it followed (before every turn when it
// follows none). A marker's `at` is the server's UTC "YYYY-MM-DD HH:MM:SS".
function storedEntries(stored, resets) {
  const mark = (r) => ({ kind: 'reset', at: Date.parse(`${String(r.at).replace(' ', 'T')}Z`) || null })
  const after = new Map()
  for (const r of resets) if (r.afterTurnId != null) after.set(r.afterTurnId, [...(after.get(r.afterTurnId) ?? []), mark(r)])
  return [
    ...resets.filter((r) => r.afterTurnId == null).map(mark),
    ...stored.flatMap(({ turnId, text }) => [{ kind: 'turn', turnId, text }, ...(after.get(turnId) ?? [])]),
  ]
}

const paragraphs = (text) =>
  String(text ?? '')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)

const when = (ms) => new Date(ms).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

function PlusIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      <path d="M8 3v10M3 8h10" />
    </svg>
  )
}

function RolloverIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      <path d="M3 8a5 5 0 1 0 1.5-3.5M3 3v2.5h2.5" />
    </svg>
  )
}

function ConversationMark({ at }) {
  const label = `New conversation · started by you${at ? ` · ${when(at)}` : ''}`
  return (
    <div className="convo-mark" role="separator" aria-label={label}>
      <span className="convo-mark__pill">
        <PlusIcon />
        New conversation <span className="convo-mark__time">· started by you{at ? ` · ${when(at)}` : ''}</span>
      </span>
    </div>
  )
}

function RolloverMark({ at }) {
  return (
    <>
      <div className="convo-mark convo-mark--rollover" role="separator" aria-label={`Conversation carried over · ${when(at)}`}>
        <span className="convo-mark__pill">
          <RolloverIcon />
          Conversation carried over <span className="convo-mark__time">· {when(at)}</span>
        </span>
      </div>
      <div className="convo-mark__detail">The session neared its size limit, so the agent continued in a fresh one with the last few turns of the conversation so far.</div>
    </>
  )
}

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

function NewConversationDialog({ projectName, busy, sheet, onConfirm, onCancel }) {
  const panelRef = useRef(null)
  useEffect(() => {
    panelRef.current?.focus()
  }, [])
  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onCancel()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onCancel])
  return (
    <div className={`composer${sheet ? ' composer--sheet' : ''}`}>
      <div className="composer__scrim" onClick={onCancel} />
      <div className="composer__panel" role="dialog" aria-modal="true" aria-labelledby="new-conversation-title" ref={panelRef} tabIndex={-1}>
        <div className="composer__title" id="new-conversation-title">
          Start a new conversation?
        </div>
        <div className="composer__sub">The agent starts fresh for {projectName}. This thread stays on the page above a marker, but the agent no longer remembers it.</div>
        <ul className="keep-list">
          <li className="keep-list__reset">
            <RolloverIcon />
            <span>
              <b>Resets:</b> {projectName}’s Agent-screen session.
            </span>
          </li>
          <li>
            <CheckIcon />
            <span>
              <b>Unchanged:</b> every Plan, change set and item.
            </span>
          </li>
          <li>
            <CheckIcon />
            <span>
              <b>Unchanged:</b> other projects’ conversations, and {projectName}’s WhatsApp conversation.
            </span>
          </li>
        </ul>
        <div className="composer__actions">
          <button type="button" className="composer__cancel" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button type="button" className="composer__submit composer__submit--primary" onClick={onConfirm} disabled={busy}>
            {busy ? 'Starting…' : 'Start new conversation'}
          </button>
        </div>
      </div>
    </div>
  )
}

function CheckIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 8.5l3 3 7-7" />
    </svg>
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

function Reply({ turn, acted, onActed, retried, onRetry }) {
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
      <ProposedActions turn={turn} acted={acted} onActed={onActed} />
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
  const [confirmingReset, setConfirmingReset] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [resetError, setResetError] = useState(null)
  const threadRef = useRef(null)
  // Turn ids already retried: a second click before the re-render sends nothing.
  const retriedRef = useRef(new Set())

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
      ({ turns: stored = [], resets = [] }) => {
        if (!live) return
        const ids = new Set(stored.map((t) => t.turnId))
        setEntries((cur) => [...storedEntries(stored, resets), ...cur.filter((e) => !ids.has(e.turnId))])
        setTurns((cur) => ({
          ...Object.fromEntries(stored.map(({ turnId, status, reply, notes, changeSetId, error, errorCode }) => [
            turnId,
            { status, reply, notes, changeSetId, error, errorCode },
          ])),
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
  }, [entries.length, turns, drafting, pendingSet, resetError])

  const count = text.length
  const over = count > MESSAGE_LIMIT
  const near = !over && count >= MESSAGE_LIMIT * NEAR

  // One owner message as a new turn; true once queued. A refused composer
  // send puts its text back in the box; a refused Retry leaves the box as it is.
  async function sendText(message, { fromComposer = false } = {}) {
    const local = `local-${Date.now()}`
    setEntries((cur) => [...cur, { kind: 'turn', local, turnId: null, text: message }])
    try {
      const { turnId } = await sendAgentMessage(project.id, message)
      setEntries((cur) => cur.map((e) => (e.local === local ? { kind: 'turn', local, turnId, text: message } : e)))
      return true
    } catch (err) {
      setEntries((cur) => cur.map((e) => (e.local === local ? { ...e, error: sendError(err) } : e)))
      if (fromComposer) setText((cur) => cur || message)
      return false
    }
  }

  function send() {
    const message = text.trim()
    if (!message || !isOwner || over) return
    setText('')
    sendText(message, { fromComposer: true })
  }

  // Retry sends the failed turn's own text as a new turn, once. A Retry the
  // server refused can be clicked again.
  async function retry(entry) {
    if (!isOwner || retriedRef.current.has(entry.turnId)) return
    retriedRef.current.add(entry.turnId)
    if (!(await sendText(entry.text))) retriedRef.current.delete(entry.turnId)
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

  // The marker goes in only once the farm has reset the session: a failed
  // reset leaves the thread as it was, with the reason and a Retry.
  async function startNewConversation() {
    setResetting(true)
    setResetError(null)
    try {
      const { resetAt } = await startNewAgentConversation(project.id)
      setEntries((cur) => [...cur, { kind: 'reset', at: typeof resetAt === 'number' ? Math.round(resetAt * 1000) : Date.now() }])
    } catch (err) {
      setResetError(Object.hasOwn(RESET_ERRORS, err.message) ? RESET_ERRORS[err.message] : 'The server refused it.')
    } finally {
      setResetting(false)
      setConfirmingReset(false)
    }
  }

  // Entries before the latest New conversation are out of the agent's memory.
  const lastReset = entries.findLastIndex((e) => e.kind === 'reset')
  const earlier = lastReset < 0 ? [] : entries.slice(0, lastReset)
  const current = lastReset < 0 ? entries : entries.slice(lastReset + 1)
  const resetAt = lastReset < 0 ? null : entries[lastReset].at
  const inFlight = waiting.length > 0 || entries.some((e) => e.kind === 'turn' && !e.turnId && !e.error)
  const justReset = lastReset >= 0 && current.length === 0
  const resetTitle = inFlight ? 'Wait for the reply to finish' : justReset ? 'Already a new conversation' : 'Start a new conversation'

  const lastOwnerText = [...current].reverse().find((e) => e.kind === 'turn')?.text ?? ''
  const startDraft = () => {
    if (!fields.outcome && lastOwnerText) onFieldsChange({ ...fields, outcome: lastOwnerText })
    onStartDraft()
  }
  const empty = current.length === 0 && !drafting && !pendingSet
  const meta = plan
    ? `${plan.title} · ${plan.id}`
    : drafting
      ? 'Drafting a Plan'
      : resetAt
        ? justReset
          ? `${compact ? 'New' : 'New conversation'} · ${when(resetAt)}`
          : `Conversation since ${when(resetAt)}`
        : 'Conversation'

  // A No reply turn followed by a turn with the same text was retried; that
  // later turn is its Retry.
  const retriedIds = new Set()
  const retries = new Set()
  const noReplyByText = new Map()
  for (const e of entries) {
    if (e.kind !== 'turn' || e.error) continue
    const key = e.turnId ?? e.local
    if (noReplyByText.has(e.text)) {
      retriedIds.add(noReplyByText.get(e.text))
      retries.add(key)
      noReplyByText.delete(e.text)
    }
    if (e.turnId && turns[e.turnId]?.status === 'failed' && turns[e.turnId]?.errorCode === NO_REPLY) noReplyByText.set(e.text, e.turnId)
  }

  const renderEntry = (e, i) => {
    if (e.kind === 'reset') return <ConversationMark key={`reset-${e.at ?? i}`} at={e.at} />
    if (e.kind === 'created') {
      return (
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
      )
    }
    const rolledOverAt = e.turnId ? turns[e.turnId]?.rolledOverAt : null
    return (
      <div key={e.local ?? e.turnId ?? i} className="msg-pair">
        {typeof rolledOverAt === 'number' && <RolloverMark at={rolledOverAt * 1000} />}
        <div className="msg msg--owner">
          {retries.has(e.turnId ?? e.local) && (
            <span className="msg__retry-of">
              <RetryIcon />
              Retry
            </span>
          )}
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
            <Reply
              turn={turns[e.turnId]}
              acted={e.acted}
              onActed={(proposalId) =>
                setEntries((cur) => cur.map((x) => (x.kind === 'turn' && x.turnId === e.turnId ? { ...x, acted: { ...x.acted, [proposalId]: { at: Date.now() } } } : x)))
              }
              retried={retriedIds.has(e.turnId) || retriedRef.current.has(e.turnId)}
              onRetry={isOwner ? () => retry(e) : null}
            />
          </div>
        )}
      </div>
    )
  }

  return (
    <section className="agent__chat" aria-label="Conversation">
      <div className={`agent__chat-head${compact ? ' agent__chat-head--compact' : ''}`}>
        <h2 className="agent__h">Agent</h2>
        <span className="agent__meta">{meta}</span>
        {isOwner && (
          <>
            <span className="agent__head-spacer" />
            <button
              type="button"
              className={compact ? 'btn-icon' : 'btn-outline'}
              aria-label={compact ? 'New conversation' : undefined}
              title={resetTitle}
              disabled={inFlight || justReset || resetting}
              onClick={() => setConfirmingReset(true)}
            >
              <PlusIcon />
              {!compact && 'New conversation'}
            </button>
          </>
        )}
      </div>
      <div className="agent__thread" ref={threadRef}>
        {historyError && (
          <div className="banner banner--error" role="alert">
            {HISTORY_ERROR}
          </div>
        )}
        {earlier.length > 0 && (
          <div className="thread-earlier" aria-label="Earlier conversation, no longer in the agent’s memory">
            {earlier.map(renderEntry)}
          </div>
        )}
        {resetAt != null && <ConversationMark at={resetAt} />}
        {empty && (
          <div className="empty">
            <div className="empty__icon" aria-hidden="true">
              <ChatIcon size={22} />
            </div>
            <div className="empty__title">{plan ? `Talk to the agent about ${plan.id}` : `What should ${project.name} do next?`}</div>
            <div className="empty__text">
              {plan
                ? 'It proposes changes to this Plan as a change set. You apply them with your PIN.'
                : resetAt
                  ? 'The agent starts from the current project snapshot, with no memory of the turns above.'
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
        {current.map(renderEntry)}
        {resetError && (
          <div className="banner banner--error banner--action" role="alert">
            <span>
              <b>The conversation was not reset.</b> {resetError} The current conversation is kept and nothing else was changed.
            </span>
            <button type="button" className="btn-link banner__action" disabled={resetting || inFlight} onClick={startNewConversation}>
              Retry
            </button>
          </div>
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
            !compact && (
              <div className="compose__hint">
                {!isOwner ? 'Only the owner talks to the project agent.' : inFlight ? 'New conversation is available once this reply arrives.' : 'Enter to send · Shift+Enter for a new line'}
              </div>
            )
          )}
          <div className={`compose__count${over ? ' compose__count--over' : near ? ' compose__count--near' : ''}`} aria-live="polite">
            {fmt(count)} / {fmt(MESSAGE_LIMIT)}
          </div>
        </div>
      </form>
      {confirmingReset && (
        <NewConversationDialog projectName={project.name} busy={resetting} sheet={compact} onConfirm={startNewConversation} onCancel={() => setConfirmingReset(false)} />
      )}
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
