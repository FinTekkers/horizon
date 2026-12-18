import { useEffect, useRef, useState } from 'react'
import { approveGate, createAgentPlan, getAgentTurn, sendAgentMessage, sendItemFeedback, setItemPriority } from '../api'
import { STEPS, gateStepIndexes } from '../../../domain/js/lifecycle.js'
import { ChangeSetDialog } from './ChangeSetDialog'
import ConfirmGateDialog from './ConfirmGateDialog'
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
// HZ-1055: a reply's proposed actions — set a priority, send feedback, open
// a gate's approval — show on the reply as one row and button each. The agent
// never acts; only the owner's click does, through the item's own owner route.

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
// this tab already acted on (kept with the thread), so a reload shows them
// done rather than offering them again. A click that wrote moves its item's
// updatedAt: the card's other proposals for that item are rebased on the
// route's answer, so the owner's own click never makes them stale. Any other
// change still does.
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
    sessionStorage.setItem(storageKey(projectId), JSON.stringify(kept.map(({ kind, turnId, text, id, revision, acted }) => ({ kind, turnId, text, id, revision, acted }))))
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

function Reply({ turn, acted, onActed }) {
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
  const [entries, setEntries] = useState(() => readThread(project.id))
  const [turns, setTurns] = useState({})
  const [text, setText] = useState('')
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState(null)
  const [applying, setApplying] = useState(false)
  const [applyMessage, setApplyMessage] = useState(null)
  const threadRef = useRef(null)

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

  async function send() {
    const message = text.trim()
    if (!message || !isOwner) return
    const local = `local-${Date.now()}`
    setText('')
    setEntries((cur) => [...cur, { kind: 'turn', local, turnId: null, text: message }])
    try {
      const { turnId } = await sendAgentMessage(project.id, message)
      setEntries((cur) => cur.map((e) => (e.local === local ? { kind: 'turn', turnId, text: message } : e)))
    } catch (err) {
      setEntries((cur) => cur.map((e) => (e.local === local ? { ...e, error: SEND_ERRORS[err.message] ?? 'The message was not sent.' } : e)))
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
                  <Reply
                    turn={turns[e.turnId]}
                    acted={e.acted}
                    onActed={(proposalId) =>
                      setEntries((cur) => cur.map((x) => (x.turnId === e.turnId ? { ...x, acted: { ...x.acted, [proposalId]: { at: Date.now() } } } : x)))
                    }
                  />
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
