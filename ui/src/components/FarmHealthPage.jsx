import { useClockTick } from '../useClockTick'
import { DETECT_TIMEOUT_MS, REASON_RAISED, reasonSlow } from '../../../domain/js/features.js'
import { DESIGN_WATERFALL, SKIP_TEXT, STUDIO_LIVENESS_TEXT, STUDIO_NOT_ANSWERING } from '../../../domain/js/designCanvas.js'
import { dayTime } from './farmHealthFormat'
import { AgentModels } from './FarmHealthAgentModels'
import { MainBranchCard } from './FarmHealthMainBranch'

// HZ-563: Farm health, for admins — the farm's slots, what is running and
// waiting, the box and its services, and recent deploys and restarts. Laid
// out from the approved design (~/designs/horizon-farm-health-2026-10-23/).
// Read-only: the page only ever GETs /api/admin/farm-health; App.jsx owns the
// 10 s poll so this page and the account menu's dot read the same reading.

// The overall state's word, shared with the account menu's dot.
export const HEALTH_LABELS = { green: 'Healthy', amber: 'Busy', red: 'Unhealthy' }

const PREFIX = import.meta.env.BASE_URL.replace(/\/$/, '')
const GIB = 1024 ** 3

const SLOT_NAMES = { agent: 'Agent', pm: 'PM lane', check: 'Capacity', server: 'Server' }
const SLOT_NEEDS = { agent: 'an agent slot', pm: 'the PM lane', check: 'a capacity slot', server: 'the server' }
// HZ-574: a run whose agent session waits for a capacity slot keeps its agent
// slot, so it counts toward Agent slots busy while it waits.
const HOLDING_AGENT = 'holding an agent slot'
// HZ-592: a capacity-slot wait names its purpose (`reason`, from farmd); a
// row without one, from older farm code, falls back to the slot it needs.
const waitText = (w) => {
  const wait = w.reason || `needs ${SLOT_NEEDS[w.slot] || w.slot}`
  return w.holdsAgentSlot ? `${HOLDING_AGENT} · ${wait}` : wait
}

function elapsed(iso, now) {
  const ms = now - Date.parse(iso)
  if (!Number.isFinite(ms)) return '—'
  const s = Math.max(0, Math.floor(ms / 1000))
  const pad = (n) => String(n).padStart(2, '0')
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${pad(Math.floor((s % 3600) / 60))}m`
  return `${Math.floor(s / 60)}m ${pad(s % 60)}s`
}

const utcTime = (iso) => {
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(11, 16) : '—'
}

function upFor(seconds) {
  if (!(seconds >= 0)) return null
  const days = Math.floor(seconds / 86400)
  if (days >= 1) return `${days} ${days === 1 ? 'day' : 'days'}`
  const hours = Math.floor(seconds / 3600)
  return hours >= 1 ? `${hours} ${hours === 1 ? 'hour' : 'hours'}` : `${Math.floor(seconds / 60)} min`
}

const gb = (bytes, digits = 1) => (bytes >= 0 ? `${(bytes / GIB).toFixed(digits)} GB` : '—')
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`

function itemHref(id) {
  return `${PREFIX}/${String(id).toLowerCase()}`
}

function ItemLink({ id, onOpenItem }) {
  return (
    <a
      className="farm-health__item"
      href={itemHref(id)}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return
        e.preventDefault()
        onOpenItem(id)
      }}
    >
      {id}
    </a>
  )
}

function SlotTile({ name, slot, tone, note, warning = null }) {
  const limit = Math.max(0, slot.limit || 0)
  return (
    <div className="farm-health__tile">
      <span className="farm-health__tile-name">{name}</span>
      <span className="farm-health__tile-count">
        {slot.busy} <span className="farm-health__tile-of">of {limit} busy</span>
      </span>
      <div className="farm-health__cells" aria-hidden="true">
        {Array.from({ length: limit }, (_, i) => (
          <span key={i} className={`farm-health__cell${i < slot.busy ? ` farm-health__cell--${tone}` : ''}`} />
        ))}
      </div>
      <span className="farm-health__note">{note}</span>
      {warning ? (
        <span className="farm-health__unthrottled farm-health__unthrottled--warn">
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 1.5 15 14H1z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
            <rect x="7.25" y="6" width="1.5" height="4.2" rx=".6" fill="currentColor" />
            <circle cx="8" cy="12" r=".9" fill="currentColor" />
          </svg>
          {warning}
        </span>
      ) : null}
    </div>
  )
}

// HZ-1078: check rounds that ran with no slot after the wait ceiling, last
// 24 h. 0, or no reading, warns of nothing.
function unthrottledWarning(count) {
  if (typeof count !== 'number' || !(count >= 1)) return null
  return `${plural(count, 'check round', 'check rounds')} ran unthrottled in the last 24 h`
}

function Meter({ name, value, pct, tone, note }) {
  const width = Math.max(0, Math.min(100, pct || 0))
  return (
    <div className="farm-health__meter">
      <div className="farm-health__meter-head">
        <span className="farm-health__meter-name">{name}</span>
        <span className="farm-health__meter-value">{value}</span>
      </div>
      <div className="farm-health__bar" aria-hidden="true">
        <span className={`farm-health__bar-fill farm-health__bar-fill--${tone}`} style={{ width: `${width}%` }} />
      </div>
      <span className="farm-health__meter-note">{note}</span>
    </div>
  )
}

// HZ-670: farmd's hourly count of defunct processes, by the parent pid that
// has yet to reap them. Null when farmd is down or cleanup is off.
function zombiesText(z) {
  if (!z) return 'Defunct processes: not measured'
  return [`Defunct processes: ${z.count}`, ...(z.parents || []).map((p) => `PID ${p.ppid} holds ${p.count}`)].join(' · ')
}

function recentText(e) {
  if (e.kind === 'deploy') {
    const target = e.target ? e.target.charAt(0).toUpperCase() + e.target.slice(1) : 'A'
    return `${target} deploy ${e.tag || ''} went live`.replace(/\s+/g, ' ')
  }
  if (e.kind === 'farm_restart') return 'Farm restarted'
  if (e.kind === 'server_restart') return 'Horizon server restarted'
  return e.kind
}

// HZ-574: who holds each capacity slot and what it is checking, then the runs
// waiting for one. farmd records the slot's label only, never the command.
function CheckSlots({ data, now, onOpenItem }) {
  const { checks } = data.capacity
  const holders = data.checkHolders || []
  // A slot busy with no record: a run on farm code from before HZ-574.
  const unrecorded = Math.max(0, (checks.busy || 0) - holders.length)
  const waiters = data.waiting.filter((w) => w.slot === 'check')
  const reachable = data.farm.status !== 'not_running'
  return (
    <section aria-labelledby="farm-health-chk" className="farm-health__card">
      <div className="farm-health__card-head">
        <h2 id="farm-health-chk" className="farm-health__h2">
          Capacity slots
        </h2>
        <span className="farm-health__count">
          {checks.busy} of {Math.max(0, checks.limit || 0)} busy
        </span>
      </div>
      {!reachable ? (
        <p className="farm-health__empty">Farm not reachable — no capacity slot readings</p>
      ) : holders.length + unrecorded === 0 ? (
        <p className="farm-health__empty">No capacity slot in use</p>
      ) : (
        <table className="farm-health__table">
          <thead>
            <tr>
              <th>Slot</th>
              <th>Item</th>
              <th>Check</th>
              <th className="farm-health__num">For</th>
            </tr>
          </thead>
          <tbody>
            {holders.map((h) => (
              <tr key={`slot-${h.slot}`}>
                <td>Slot {h.slot}</td>
                <td>{h.itemId ? <ItemLink id={h.itemId} onOpenItem={onOpenItem} /> : '—'}</td>
                <td>
                  {h.label || '—'}
                  {h.caller && <span className="farm-health__muted"> · {h.caller}</span>}
                </td>
                <td className="farm-health__num">{elapsed(h.startedAt, now)}</td>
              </tr>
            ))}
            {Array.from({ length: unrecorded }, (_, i) => (
              <tr key={`unrecorded-${i}`}>
                <td className="farm-health__muted">—</td>
                <td className="farm-health__muted" colSpan={3}>
                  In use · no record
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <h3 className="farm-health__h3">Waiting for a capacity slot</h3>
      {waiters.length === 0 ? (
        <p className="farm-health__empty">Nothing waiting</p>
      ) : (
        <table className="farm-health__table">
          <tbody>
            {waiters.map((w, i) => (
              <tr key={`${w.itemId}-${i}`}>
                <td>
                  <ItemLink id={w.itemId} onOpenItem={onOpenItem} />
                </td>
                <td>{w.step}</td>
                <td className="farm-health__muted">{waitText(w)}</td>
                <td className="farm-health__num">{elapsed(w.startedAt, now)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  )
}

// ---- HZ-1058: Agent replies ----
// Read-only, from the snapshot's `agentReplies`: how many project agent turns
// ran in the window, how many replies broke the reply schema and took the one
// retry, and how many turns failed after it. Counts and fixed codes only; the
// card never changes the overall state.

const CHANNEL_NAMES = { web: 'Web', whatsapp: 'WhatsApp' }
const CHANNEL_CHIPS = { web: 'web', whatsapp: 'wa' }
const WHY_TEXT = {
  empty: 'no structured output',
  not_json: 'not JSON',
  reply_missing: (
    <>
      <code>reply</code> missing
    </>
  ),
}
const OUTCOME_TEXT = { retry_valid: 'Retry valid', turn_failed: 'Turn failed' }
const MAX_REPLY_EVENTS = 5

function whyText(e) {
  const first = own(WHY_TEXT, e.why) || '—'
  if (!e.retryWhy) return first
  if (e.retryWhy === e.why) return <>{first} (×2)</>
  return (
    <>
      {first}, then {own(WHY_TEXT, e.retryWhy) || '—'}
    </>
  )
}

function repliesBadge(a) {
  if (!a) return ['muted', 'Unknown']
  if (a.failed > 0) return ['red', `${plural(a.failed, 'turn', 'turns')} failed`]
  if (a.invalid > 0) return ['amber', `${a.invalid} retried`]
  return ['green', 'All replies valid']
}

function fixedNote(invalid) {
  if (invalid === 1) return 'the retry fixed it'
  if (invalid === 2) return 'the retry fixed both'
  return `the retry fixed all ${invalid}`
}

function Fig({ name, n, tone, note, label }) {
  return (
    <div className="farm-health__fig" role="group" aria-label={label}>
      <span className="farm-health__fig-name">{name}</span>
      <span className={`farm-health__fig-n${tone ? ` farm-health__fig-n--${tone}` : ''}`}>{n}</span>
      <span className="farm-health__fig-note">{note}</span>
    </div>
  )
}

export function AgentReplies({ replies }) {
  const a = replies || null
  const [tone, badge] = repliesBadge(a)
  const turns = a ? a.turns.web + a.turns.whatsapp : 0
  const failedTurn = a ? a.events.find((e) => e.outcome === 'turn_failed') : null
  return (
    <section aria-labelledby="farm-health-replies" className="farm-health__card" data-testid="farm-health-agent-replies">
      <div className="farm-health__card-head">
        <h2 id="farm-health-replies" className="farm-health__h2">
          Agent replies
        </h2>
        <span className={`farm-health__tag farm-health__tag--${tone}`}>{badge}</span>
      </div>
      {!a ? (
        <>
          <p className="farm-health__empty" role="group" aria-label="Invalid agent replies: not measured">
            No reply counts: the agent has not reported a turn yet. The counts come back on its next turn.
          </p>
          <p className="farm-health__foot">This card never turns the overall Farm health banner amber or red by itself.</p>
        </>
      ) : (
        <>
          <div className="farm-health__replies-figs">
            <Fig name="Turns" n={turns} note={`web ${a.turns.web} · WhatsApp ${a.turns.whatsapp}`} />
            <Fig
              name="Invalid replies"
              n={a.invalid}
              tone={a.invalid > 0 ? 'amber' : null}
              note={a.invalid === 0 ? 'no retries' : turns > 0 ? `${((a.invalid / turns) * 100).toFixed(1)}% of turns` : ''}
              label={`Invalid agent replies: ${a.invalid}`}
            />
            <Fig
              name="Turns failed"
              n={a.failed}
              tone={a.failed > 0 ? 'red' : null}
              note={a.failed > 0 ? 'both tries invalid' : a.invalid > 0 ? fixedNote(a.invalid) : 'after the retry'}
            />
          </div>
          {a.invalid === 0 && (
            <>
              <dl className="farm-health__design-facts">
                <dt>Schema</dt>
                <dd>
                  <code>agent-reply v1</code> · sent on every Claude turn
                </dd>
                <dt>Window</dt>
                <dd>Last {a.windowDays} days</dd>
              </dl>
              <p className="farm-health__empty">No reply broke the schema in the last {a.windowDays} days.</p>
            </>
          )}
          {failedTurn && (
            <p className="farm-health__design-why">
              {[dayTime(failedTurn.at, ''), failedTurn.project, own(CHANNEL_NAMES, failedTurn.channel)].filter(Boolean).join(' · ')}: the
              retry broke the schema too ({whyText(failedTurn)}). Nothing was changed.
            </p>
          )}
          {a.events.length > 0 && (
            <table className="farm-health__table farm-health__design-table">
              <thead>
                <tr>
                  <th>When</th>
                  <th>Project</th>
                  <th>Channel</th>
                  <th>Why</th>
                  <th>Outcome</th>
                </tr>
              </thead>
              <tbody>
                {a.events.map((e, i) => (
                  <tr key={`${e.at}-${i}`} data-outcome={e.outcome}>
                    <td className="farm-health__muted">{dayTime(e.at, '') || '—'}</td>
                    <td>{e.project || '—'}</td>
                    <td>
                      <span className={`farm-health__slot farm-health__slot--${own(CHANNEL_CHIPS, e.channel) || 'web'}`}>
                        {own(CHANNEL_NAMES, e.channel) || '—'}
                      </span>
                    </td>
                    <td>{whyText(e)}</td>
                    <td>{own(OUTCOME_TEXT, e.outcome) || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {a.invalid > 0 && (
            <p className="farm-health__foot">
              Each reply that breaks the schema counts once, including replies the retry fixed. A turn is retried at most once.
              {a.events.length >= MAX_REPLY_EVENTS && (
                <>
                  {' '}
                  Showing the last {MAX_REPLY_EVENTS}. The full counts are in the Farm health API under <code>agentReplies</code>.
                </>
              )}
            </p>
          )}
        </>
      )}
    </section>
  )
}

// ---- HZ-969: Design steps ----
// Read-only, from the snapshot's `design` block: the tool farmd's resolve()
// picks, the Claude Design probe record, each project's design sub-step and
// the last design rounds. A part that could not be read says so here only.
// HZ-1033: with FARM_DESIGN_BACKEND unset the tool card shows the waterfall,
// one row per tool, and each skip's fixed reason (designCanvas.js SKIP_TEXT).

const CHOSEN_NAMES = { studio: 'Studio', claude: 'Claude', html: 'Horizon pages' }
const TOOL_NAMES = { studio: 'Studio', claude: 'Claude Design', html: 'Horizon pages' }
const ROUND_TOOL_NAMES = { studio: 'Studio', claude: 'Claude Design', html: 'Horizon page' }
const ROUND_RESULTS = { run: 'Ran', forced: 'Ran (forced)', skip: 'Skipped' }

const maxAgeDays = (design) => Math.round((design.maxAgeS || 7 * 86400) / 86400)

// Why a chosen tool fell back, in a few words.
function fallbackShort(design) {
  if (design.fallbackFrom === 'studio') return '`meta` not installed'
  const { state, fresh } = design.probe
  if (state === 'failed') return 'probe failed'
  if (state === 'none') return 'probe never run'
  if (state === 'unreadable') return 'probe record unreadable'
  if (fresh === false) return `probe older than ${maxAgeDays(design)} days`
  return 'cannot run here'
}

// The section's header badge: [tone, text].
function designBadge(design) {
  if (design.status !== 'ok') return ['muted', 'Unknown']
  if (design.chosen === 'invalid') return ['red', 'Design rounds fail']
  if (design.tool === 'html' && design.htmlReady === false) return ['red', "Horizon pages can't be drawn"]
  // HZ-1046: advisory, from the cached Studio check; rounds still pick Studio.
  if (design.tool === 'studio' && STUDIO_NOT_ANSWERING.includes(design.studio?.state)) return ['amber', 'Studio is not answering; design rounds may fail']
  if (design.chosen === 'waterfall') return design.tool === 'html' ? ['amber', 'On, drawing Horizon pages'] : ['green', `On, drawing with ${TOOL_NAMES[design.tool] || design.tool}`]
  if (design.fallbackFrom) return ['amber', `On, drawing Horizon pages instead of ${TOOL_NAMES[design.fallbackFrom]}`]
  return ['green', `On, drawing with ${TOOL_NAMES[design.tool] || design.tool}`]
}

// Backticked words as <code>, the rest as text.
function Ticked({ text }) {
  return String(text ?? '')
    .split(/(`[^`]+`)/)
    .map((part, i) => (part.startsWith('`') && part.endsWith('`') && part.length > 2 ? <code key={i}>{part.slice(1, -1)}</code> : part))
}

const skipNames = (skipped) => skipped.map((s) => ROUND_TOOL_NAMES[s.tool] || s.tool).join(' and ')

// HZ-1046: farmd's row for one tool from `design.tools`, or null (an older farmd).
const toolRow = (design, tool) => (Array.isArray(design.tools) ? design.tools.find((t) => t.tool === tool) || null : null)
const LIVE_STATES = new Set(['answers', ...STUDIO_NOT_ANSWERING])

// The cached Studio check, as " · <state> (checked <time>)", when Studio answered or refused.
function studioCheck(design) {
  const { state, checkedAt } = design.studio || {}
  if (!LIVE_STATES.has(state)) return ''
  const at = dayTime(checkedAt)
  return ` · ${STUDIO_LIVENESS_TEXT[state]}${at ? ` (checked ${at})` : ''}`
}

// Whether a tool can run on this box, as [canRun, detail]: the detail follows
// "can run here" or "can't run here". Null when farmd sent no tools.
function toolAvailability(design, tool) {
  const row = toolRow(design, tool)
  if (!row || typeof row.available !== 'boolean') return null
  if (row.available) return [true, tool === 'studio' ? studioCheck(design) : '']
  const why = Object.hasOwn(SKIP_TEXT, row.code ?? '') ? SKIP_TEXT[row.code].text : tool === 'html' ? 'the capture worker is missing' : null
  return [false, why ? <>: <Ticked text={why} /></> : '']
}

// The tool card under the waterfall: the tool rounds use now, each earlier
// tool with why it is skipped, and later tools as not reached.
function WaterfallCard({ design }) {
  const skipped = (design.skipped || []).filter((s) => Object.hasOwn(SKIP_TEXT, s?.code))
  const htmlMissing = design.tool === 'html' && design.htmlReady === false
  const drawing = design.tool === 'html' ? 'drawing Horizon pages' : `drawing with ${TOOL_NAMES[design.tool] || design.tool}`
  let line = skipped.length ? `Waterfall → ${skipNames(skipped)} skipped → ${drawing}` : `Waterfall → ${drawing}`
  if (htmlMissing) line += ', but the capture worker is missing'
  const checked = dayTime(design.probe?.checkedAt)
  return (
    <section aria-labelledby="farm-health-design-tool" className="farm-health__card">
      <h3 id="farm-health-design-tool" className="farm-health__h3 farm-health__design-title">
        Tool in use
      </h3>
      <p className={`farm-health__design-tool farm-health__design-tool--${htmlMissing ? 'red' : design.tool === 'html' ? 'amber' : 'green'}`} data-testid="farm-health-design-tool">
        {line}
      </p>
      <ol className="farm-health__ladder" aria-label="Design tools in order">
        {DESIGN_WATERFALL.map((tool, i) => {
          const skip = skipped.find((s) => s.tool === tool)
          const used = tool === design.tool
          const can = toolAvailability(design, tool)
          const amber = used && tool === 'studio' && STUDIO_NOT_ANSWERING.includes(design.studio?.state)
          let state
          if (used) state = `Rounds use this now${tool === 'claude' && checked ? ` · probe passed ${checked}` : ''}${tool === 'studio' ? studioCheck(design) : ''}`
          else if (skip) state = <>Skipped: <Ticked text={SKIP_TEXT[skip.code].text} /></>
          // HZ-1046: a rung not reached says whether its tool could run here.
          else if (can) state = <>Not reached · {can[0] ? 'can run here' : "can't run here"}{can[1]}</>
          else state = `Not reached${tool === 'html' && typeof design.htmlReady === 'boolean' ? (design.htmlReady ? ' · ready' : ' · capture worker missing') : ''}`
          const tone = amber ? 'used farm-health__rung--amber' : used ? 'used' : skip ? 'skipped' : `idle${can ? ` farm-health__rung--${can[0] ? 'can' : 'cant'}` : ''}`
          return (
            <li key={tool} className={`farm-health__rung farm-health__rung--${tone}`} data-testid={`farm-health-design-rung-${tool}`}>
              <span className="farm-health__rung-n">{i + 1}</span>
              <span className="farm-health__rung-name">{ROUND_TOOL_NAMES[tool]}</span>
              <span className="farm-health__rung-state">{state}</span>
            </li>
          )
        })}
      </ol>
      <dl className="farm-health__design-facts">
        <dt>Setting</dt>
        <dd>
          <code>FARM_DESIGN_BACKEND</code> is unset (unset means the waterfall)
        </dd>
        {skipped.some((s) => s.tool === 'claude') && (
          <>
            <dt>To use Claude Design</dt>
            <dd>Run the Claude Design probe again; a pass turns it on for {maxAgeDays(design)} days.</dd>
          </>
        )}
        {htmlMissing && design.htmlReason && (
          <>
            <dt>Capture worker</dt>
            <dd>
              <Ticked text={design.htmlReason} />
            </dd>
          </>
        )}
      </dl>
      <p className="farm-health__foot">
        To pin one tool, set <code>FARM_DESIGN_BACKEND</code> in the farm&apos;s env. This page only reads it.
      </p>
    </section>
  )
}

function ToolCard({ design }) {
  if (design.chosen === 'waterfall') return <WaterfallCard design={design} />
  const invalid = design.chosen === 'invalid'
  const htmlMissing = design.tool === 'html' && design.htmlReady === false
  let line
  if (invalid) line = 'Design rounds fail: the setting names no tool'
  else if (design.fallbackFrom) line = `${CHOSEN_NAMES[design.chosen]} chosen, ${fallbackShort(design)} → drawing Horizon pages`
  else line = `${CHOSEN_NAMES[design.chosen]} chosen → drawing with ${TOOL_NAMES[design.tool] || design.tool}`
  if (htmlMissing) line += ', but the capture worker is missing'
  return (
    <section aria-labelledby="farm-health-design-tool" className="farm-health__card">
      <h3 id="farm-health-design-tool" className="farm-health__h3 farm-health__design-title">
        Tool in use
      </h3>
      <p className={`farm-health__design-tool farm-health__design-tool--${invalid || htmlMissing ? 'red' : design.fallbackFrom ? 'amber' : 'green'}`} data-testid="farm-health-design-tool">
        <Ticked text={line} />
      </p>
      <dl className="farm-health__design-facts">
        <dt>Setting</dt>
        <dd>
          <code>FARM_DESIGN_BACKEND</code> {invalid ? 'names no tool' : <>reads <code>{design.chosen}</code></>} (pins one tool; unset means the waterfall)
        </dd>
        {!invalid && (
          <>
            <dt>Rounds use</dt>
            <dd>
              {TOOL_NAMES[design.tool] || '—'}
              {design.tool && (
                <>
                  {' '}
                  (<code>{design.tool}</code>)
                </>
              )}
            </dd>
          </>
        )}
        {design.reason && (
          <>
            <dt>Why</dt>
            <dd>
              <Ticked text={design.reason} />
            </dd>
          </>
        )}
        {htmlMissing && design.htmlReason && (
          <>
            <dt>Capture worker</dt>
            <dd>
              <Ticked text={design.htmlReason} />
            </dd>
          </>
        )}
      </dl>
      {/* HZ-1046: every tool on this box, whatever is pinned. */}
      {Array.isArray(design.tools) && design.tools.length > 0 && (
        <>
          <h4 className="farm-health__fallback-title">Tools on this box</h4>
          <ul className="farm-health__tools" aria-label="Tools on this box">
            {DESIGN_WATERFALL.map((tool) => {
              const can = toolAvailability(design, tool)
              if (!can) return null
              return (
                <li key={tool} className="farm-health__tool-row" data-testid={`farm-health-design-tool-${tool}`} data-available={can[0]}>
                  <b>{ROUND_TOOL_NAMES[tool]}</b>
                  <span>
                    {can[0] ? 'Can run here' : "Can't run here"}
                    {can[1]}
                  </span>
                </li>
              )
            })}
          </ul>
        </>
      )}
      <p className="farm-health__foot">
        To change the tool, set <code>FARM_DESIGN_BACKEND</code> in the farm&apos;s env. This page only reads it.
      </p>
    </section>
  )
}

const PROBE_TAGS = { passed: ['green', 'Passed'], failed: ['red', 'Failed'], none: ['muted', 'Never run'], unreadable: ['red', 'Unreadable'] }

function ProbeCard({ design }) {
  const { probe } = design
  const days = maxAgeDays(design)
  const stale = probe.state === 'passed' && probe.fresh === false
  const [tone, tag] = stale ? ['amber', 'Passed, stale'] : PROBE_TAGS[probe.state] || ['muted', 'Unknown']
  const checked = dayTime(probe.checkedAt)
  const until = Number.isFinite(Date.parse(probe.checkedAt)) ? dayTime(new Date(Date.parse(probe.checkedAt) + days * 86400000).toISOString()) : null
  let turnsOn = 'Yes'
  if (design.tool !== 'claude') {
    if (design.chosen !== 'claude' && design.chosen !== 'waterfall') turnsOn = 'Not chosen on this box'
    else if (probe.state === 'failed') turnsOn = 'No, because the last probe failed'
    else if (stale) turnsOn = `No, because it is older than ${days} days`
    else turnsOn = 'No, no probe has passed'
  }
  return (
    <section aria-labelledby="farm-health-design-probe" className="farm-health__card">
      <div className="farm-health__card-head">
        <h3 id="farm-health-design-probe" className="farm-health__h3 farm-health__design-title">
          Claude Design probe
        </h3>
        <span className={`farm-health__tag farm-health__tag--${tone}`}>{tag}</span>
      </div>
      {probe.state === 'none' ? (
        <p className="farm-health__empty">
          There is no probe record on this box (<code>state/design-claude-probe.json</code>).
        </p>
      ) : probe.state === 'unreadable' ? (
        <p className="farm-health__empty">
          The probe record (<code>state/design-claude-probe.json</code>) can&apos;t be read.
        </p>
      ) : (
        <dl className="farm-health__design-facts">
          <dt>Checked</dt>
          <dd>{checked || 'Unknown'}</dd>
          <dt>Fresh</dt>
          <dd>
            {probe.fresh === true
              ? `Yes. It counts for ${days} days, until ${until}`
              : probe.fresh === false
                ? `No, older than ${days} days`
                : 'Unknown'}
          </dd>
          <dt>Turns on Claude Design</dt>
          <dd>{turnsOn}</dd>
        </dl>
      )}
      {probe.state === 'failed' && probe.label && (
        <p className="farm-health__design-why">
          <Ticked text={probe.label} />
        </p>
      )}
      <p className="farm-health__foot">
        To re-check, run <code>python -m farm.design_backend probe-claude</code> on the box.
      </p>
    </section>
  )
}

const DESIGN_TAGS = { on: ['green', 'On'], off: ['muted', 'Off'], unknown: ['red', 'Unreadable'] }

function appliesText(p) {
  return [...p.repos, ...p.labels.map((l) => `label ${l}`), ...p.paths].join(', ')
}

function ProjectsCard({ design }) {
  const projects = design.projects || []
  const on = projects.filter((p) => p.design === 'on').length
  return (
    <section aria-labelledby="farm-health-design-projects" className="farm-health__card">
      <div className="farm-health__card-head">
        <h3 id="farm-health-design-projects" className="farm-health__h3 farm-health__design-title">
          Projects with the design sub-step
        </h3>
        {design.projectsStatus === 'ok' && (
          <span className="farm-health__count">
            {on} of {projects.length} on
          </span>
        )}
      </div>
      {design.projectsStatus !== 'ok' ? (
        <p className="farm-health__empty">Projects unknown: their steps.json files could not be read.</p>
      ) : projects.length === 0 ? (
        <p className="farm-health__empty">No projects.</p>
      ) : (
        <table className="farm-health__table farm-health__design-table">
          <thead>
            <tr>
              <th>Project</th>
              <th>Design sub-step</th>
              <th>Applies to</th>
              <th>Definitions switch</th>
            </tr>
          </thead>
          <tbody>
            {projects.map((p) => {
              const [tone, tag] = DESIGN_TAGS[p.design] || DESIGN_TAGS.unknown
              return (
                <tr key={p.name} data-design={p.design}>
                  <td>
                    <strong>{p.name}</strong>
                    <span className="farm-health__design-file">{p.file ? <code>{p.file}</code> : <>no <code>steps.json</code></>}</span>
                  </td>
                  <td>
                    <span className={`farm-health__tag farm-health__tag--${tone}`}>{tag}</span>{' '}
                    {p.design === 'on'
                      ? p.label
                      : p.design === 'unknown'
                        ? "steps.json can't be read"
                        : p.definitions === 'off'
                          ? 'definitions switched off'
                          : p.file
                            ? 'no design sub-step'
                            : null}
                  </td>
                  <td>{p.design === 'on' ? appliesText(p) || 'None' : 'None'}</td>
                  <td className="farm-health__design-defs">Definitions {p.definitions === 'on' ? 'on' : 'off'}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
    </section>
  )
}

function RoundsCard({ design, onOpenItem }) {
  const rounds = design.rounds || []
  return (
    <section aria-labelledby="farm-health-design-rounds" className="farm-health__card">
      <div className="farm-health__card-head">
        <h3 id="farm-health-design-rounds" className="farm-health__h3 farm-health__design-title">
          Last design rounds
        </h3>
        {rounds.length > 0 && <span className="farm-health__count">Last {rounds.length}</span>}
      </div>
      {design.roundsStatus !== 'ok' ? (
        <p className="farm-health__empty">Design rounds unknown: they could not be read.</p>
      ) : rounds.length === 0 ? (
        <p className="farm-health__empty">No design rounds yet.</p>
      ) : (
        <table className="farm-health__table farm-health__design-table">
          <thead>
            <tr>
              <th>Item</th>
              <th>When</th>
              <th>Tool</th>
              <th>Result</th>
              <th>Why</th>
            </tr>
          </thead>
          <tbody>
            {rounds.map((r, i) => (
              <tr key={`${r.itemId}-${r.round}-${i}`} data-kind={r.kind}>
                <td>{r.itemId ? <ItemLink id={r.itemId} onOpenItem={onOpenItem} /> : '—'}</td>
                <td className="farm-health__muted">{dayTime(r.at, '') || '—'}</td>
                <td>
                  {ROUND_TOOL_NAMES[r.tool] || (r.kind === 'skip' ? 'None' : 'Not recorded')}
                  {r.skipped?.length > 0 ? (
                    <span className="farm-health__design-file">skipped {skipNames(r.skipped.filter((code) => Object.hasOwn(SKIP_TEXT, code)).map((code) => SKIP_TEXT[code]))}</span>
                  ) : (
                    r.fallbackFrom && <span className="farm-health__design-file">fell back from {TOOL_NAMES[r.fallbackFrom]}</span>
                  )}
                </td>
                <td>
                  <span className={`farm-health__tag farm-health__tag--${r.kind === 'skip' ? 'amber' : 'green'}`}>{ROUND_RESULTS[r.kind] || '—'}</span>
                </td>
                <td>
                  <Ticked text={r.why || '—'} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  )
}

export function DesignSteps({ design, onOpenItem }) {
  const d = design || { status: 'unknown', probe: {}, projectsStatus: 'unknown', roundsStatus: 'unknown' }
  const [tone, badge] = designBadge(d)
  return (
    <section aria-labelledby="farm-health-design" className="farm-health__design">
      <div className="farm-health__card-head">
        <h2 id="farm-health-design" className="farm-health__h2">
          Design steps
        </h2>
        <span className={`farm-health__design-badge farm-health__design-badge--${tone}`}>{badge}</span>
      </div>
      {d.status === 'ok' ? (
        <div className="farm-health__design-pair">
          <ToolCard design={d} />
          <ProbeCard design={d} />
        </div>
      ) : (
        <div className="farm-health__card">
          <p className="farm-health__empty">
            <strong>Design status unknown.</strong> Couldn&apos;t load the design-step state from the farm. The rest of
            Farm health is unaffected.
          </p>
        </div>
      )}
      <ProjectsCard design={d} />
      <RoundsCard design={d} onOpenItem={onOpenItem} />
    </section>
  )
}

// ---- HZ-1021: Features ----
// Read-only, from the snapshot's `features`: one row per registry entry, with
// its state and why, the switch's name and the file it lives in, and what the
// box does while it is off. Never a switch's value, and no control.

const OFF_KINDS = { hidden: 'Hidden', fallback: 'Fallback', message: 'Message' }
const READ_BY = { farmd: 'farmd', server: 'the server' }
const own = (map, key) => (typeof key === 'string' && Object.hasOwn(map, key) ? map[key] : null)

export function FeaturesCard({ features }) {
  if (!Array.isArray(features)) return null
  const on = features.filter((f) => f.state === 'on').length
  return (
    <section aria-labelledby="farm-health-features" className="farm-health__card">
      <div className="farm-health__card-head">
        <h2 id="farm-health-features" className="farm-health__h2">
          Features
        </h2>
        <span className="farm-health__count">
          {on} of {features.length} on
        </span>
      </div>
      <div className="farm-health__features-meta">
        <span>Each check has {DETECT_TIMEOUT_MS / 1000} s</span>
      </div>
      {features.length === 0 ? (
        <p className="farm-health__empty">No features are registered.</p>
      ) : (
        <>
          <div className="farm-health__features-head" aria-hidden="true">
            <span>Feature</span>
            <span>State</span>
            <span>Why</span>
            <span>Switch · file</span>
            <span>When off</span>
          </div>
          <ul className="farm-health__features">
            {features.map((f) => {
              // A check that failed or ran slow reads off in amber; a plain off is muted.
              const warn = f.state !== 'on' && (f.reason === REASON_RAISED || f.reason === reasonSlow())
              const tone = f.state === 'on' ? 'green' : warn ? 'amber' : 'muted'
              return (
                <li key={f.id} className="farm-health__feature" data-state={f.state} data-testid={`farm-health-feature-${f.id}`}>
                  <span className="farm-health__feature-name">
                    {f.name || f.id}
                    <span className="farm-health__feature-by">Read by {own(READ_BY, f.process) || f.process}</span>
                  </span>
                  <span>
                    <span className={`farm-health__tag farm-health__tag--${tone}`}>{f.state === 'on' ? 'on' : 'off'}</span>
                  </span>
                  <span className={`farm-health__feature-why${warn ? ' farm-health__feature-why--warn' : ''}`}>
                    <span className="farm-health__feature-label">Why</span>
                    <Ticked text={f.reason} />
                  </span>
                  <span className="farm-health__feature-switch">
                    <span className="farm-health__feature-label">Switch</span>
                    <code>{f.switch}</code>
                    <span className="farm-health__feature-home">{f.home}</span>
                  </span>
                  <span className="farm-health__feature-off">
                    <span className="farm-health__feature-label">When off</span>
                    {own(OFF_KINDS, f.offState) && <span className="farm-health__offkind">{own(OFF_KINDS, f.offState)}</span>}
                    {f.whenOff}
                  </span>
                </li>
              )
            })}
          </ul>
        </>
      )}
      <p className="farm-health__foot">
        Read-only. To turn a feature on or off, set its switch in the file named and restart the service that reads it.
      </p>
    </section>
  )
}

// HZ-1056: which code the project agent runs, from the approved design
// canvas. The web agent and, with WhatsApp on, the WhatsApp concierge are two
// processes (HZ-1055) that relaunch by the same rule, so each row has its own
// commit and Match; WhatsApp off reads Off, not a fault.
const AGENT_BADGES = {
  match: ['green', 'On the deployed commit'],
  behind: ['red', 'Stale'],
  not_running: ['red', 'Not running'],
  draining: ['amber', 'Relaunch pending'],
}
// The card's badge is its worst row's, in this order.
const AGENT_KINDS = Object.keys(AGENT_BADGES)
const shortSha = (sha) => (typeof sha === 'string' && sha ? sha.slice(0, 7) : '—')
const processKind = (p) => (p.state === 'draining' ? 'draining' : p.state === 'not_running' ? 'not_running' : p.match ? 'match' : 'behind')

function clock(seconds) {
  const s = Math.max(0, Math.floor(seconds))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

function AgentProcess({ name, proc }) {
  if (!proc) {
    return (
      <div className="farm-health__agent-proc">
        <span className="farm-health__agent-proc-name">
          <span className="farm-health__dot farm-health__dot--muted" aria-hidden="true" />
          {name}
        </span>
        <span>
          <span className="farm-health__tag farm-health__tag--muted">Off</span>
        </span>
        <span className="farm-health__agent-proc-meta">Not configured. Nothing to relaunch.</span>
      </div>
    )
  }
  const kind = processKind(proc)
  const running = kind !== 'not_running'
  const tone = !running || kind === 'behind' ? 'red' : kind === 'draining' ? 'amber' : 'green'
  const sameCode = kind === 'match' && proc.startedCommit && proc.startedCommit !== proc.commit
  return (
    <div className="farm-health__agent-proc">
      <span className="farm-health__agent-proc-name">
        <span className={`farm-health__dot farm-health__dot--${tone}`} aria-hidden="true" />
        {name}
      </span>
      {running ? (
        <span>
          Running <code>{shortSha(proc.commit)}</code>{' '}
          <span className={`farm-health__tag farm-health__tag--${proc.match ? 'green' : 'red'}`}>{proc.match ? 'Match' : 'No match'}</span>
        </span>
      ) : (
        <span>
          <span className="farm-health__tag farm-health__tag--red">Not running</span>
        </span>
      )}
      {sameCode && (
        <span className="farm-health__agent-proc-meta">
          Same agent code as <code>{shortSha(proc.commit)}</code> · started on <code>{shortSha(proc.startedCommit)}</code>
        </span>
      )}
      {kind === 'draining' && <span className="farm-health__agent-proc-meta">Taking no new turns</span>}
    </div>
  )
}

export function AgentCard({ agent, now }) {
  if (!agent) return null
  const kind = [agent, agent.whatsapp]
    .filter(Boolean)
    .map(processKind)
    .reduce((worst, k) => (AGENT_KINDS.indexOf(k) > AGENT_KINDS.indexOf(worst) ? k : worst), 'match')
  const [tone, label] = AGENT_BADGES[kind]
  const limit = agent.drainLimitS
  const drained = agent.drainStartedAt ? (now - Date.parse(agent.drainStartedAt)) / 1000 : null
  return (
    <section aria-labelledby="farm-health-agent" className="farm-health__card farm-health__agent" data-state={kind}>
      <div className="farm-health__card-head">
        <h2 id="farm-health-agent" className="farm-health__h2">
          Agent
        </h2>
        <span className={`farm-health__tag farm-health__tag--${tone}`}>{label}</span>
      </div>
      {kind === 'draining' && (
        <p className="farm-health__agent-note">
          Deploy <code>{shortSha(agent.deployedCommit)}</code> changed agent code. The agent relaunches once its in-flight
          turn finishes.
        </p>
      )}
      <dl className="farm-health__design-facts">
        <dt>Deployed</dt>
        <dd>
          <code>{shortSha(agent.deployedCommit)}</code>
        </dd>
      </dl>
      {kind === 'draining' && limit > 0 && Number.isFinite(drained) && (
        <Meter
          name="Drain"
          value={`${clock(Math.min(drained, limit))} of ${clock(limit)}`}
          pct={(drained / limit) * 100}
          tone="amber"
          note={`New turns wait in the inbox and run on the new code. At ${clock(limit)}, a turn still running is marked failed and the agent relaunches anyway.`}
        />
      )}
      <div className="farm-health__agent-procs">
        <AgentProcess name="Web agent" proc={agent} />
        <AgentProcess name="WhatsApp adapter" proc={agent.whatsapp} />
      </div>
      <p className="farm-health__foot">
        {limit != null && `Drain limit ${limit >= 60 ? `${Math.round(limit / 60)} min` : `${limit} s`}. `}A deploy that changes no agent code leaves the
        agent running. Match compares agent code, not the whole commit.
      </p>
    </section>
  )
}

// HZ-1084: the nightly run of every suite on main (server/src/fullSuiteRun.js),
// the latest one per repo. A red run lists its failed suites and the merges
// since the last green full run, the first place to look.
const short = (sha) => (sha || '').slice(0, 7)

function fullRunBadge(runs) {
  if (runs.length === 0) return ['muted', 'no run yet']
  const failed = runs.find((r) => r.outcome === 'fail')
  if (failed) return ['red', `${plural(failed.failedSuites.length, 'suite', 'suites')} failed`]
  if (runs.some((r) => r.outcome === 'error')) return ['amber', 'run did not finish']
  if (runs.every((r) => r.outcome === 'pass')) return ['green', 'all suites passed']
  return ['muted', 'running']
}

export function FullSuiteRunCard({ runs }) {
  const list = Array.isArray(runs) ? runs : []
  const [tone, badge] = fullRunBadge(list)
  return (
    <section aria-labelledby="farm-health-full-run" className="farm-health__card" data-testid="farm-health-full-run">
      <div className="farm-health__card-head">
        <h2 id="farm-health-full-run" className="farm-health__h2">
          <span className={`farm-health__dot farm-health__dot--${tone}`} aria-hidden="true" />
          Daily full run
        </h2>
        <span className={`farm-health__tag farm-health__tag--${tone}`}>{badge}</span>
      </div>
      {list.length === 0 ? (
        <p className="farm-health__empty">No full run on main yet. It runs off-peak, once a night, when no item holds a check slot.</p>
      ) : (
        list.map((r) => (
          <div key={r.repo} className="farm-health__full-run" data-outcome={r.outcome || 'running'}>
            <dl className="farm-health__design-facts">
              {list.length > 1 && (
                <>
                  <dt>Repo</dt>
                  <dd>{r.repo}</dd>
                </>
              )}
              <dt>Last run</dt>
              <dd>
                {dayTime(r.finishedAt, '') || 'running'} · main @ <code>{short(r.mainSha)}</code>
              </dd>
              {r.outcome !== 'pass' && (
                <>
                  <dt>Last green</dt>
                  <dd>
                    {r.lastGreen ? (
                      <>
                        {dayTime(r.lastGreen.finishedAt, '') || '—'} · main @ <code>{short(r.lastGreen.mainSha)}</code>
                      </>
                    ) : (
                      'none yet'
                    )}
                  </dd>
                </>
              )}
            </dl>
            {r.outcome === 'fail' && r.failedSuites.length > 0 && (
              <>
                <h3 className="farm-health__h3">Failed suites</h3>
                <ul className="farm-health__full-run-list" aria-label="Failed suites">
                  {r.failedSuites.map((name) => (
                    <li key={name}>
                      <strong>{name}</strong>
                    </li>
                  ))}
                </ul>
              </>
            )}
            {r.outcome !== 'pass' && r.mergesSinceGreen.length > 0 && (
              <>
                <h3 className="farm-health__h3">Merges since the last green full run · {r.mergesSinceGreen.length}</h3>
                <ul className="farm-health__full-run-list" aria-label="Merges since the last green full run">
                  {r.mergesSinceGreen.map((m) => (
                    <li key={m.sha}>
                      <code>{short(m.sha)}</code> {m.subject}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        ))
      )}
      <p className="farm-health__foot">A failure here doesn’t block items. It is reported on this card only.</p>
    </section>
  )
}

function Sections({ data, now, onOpenItem, onReleaseMainRepo = null }) {
  const { capacity, box } = data
  const load = box.load || []
  const vcpus = box.vcpus || 0
  const loadAmber = vcpus > 0 && load[0] > 1.25 * vcpus
  const memAmber = box.memAvailablePct != null && box.memAvailablePct < 15
  const disk = box.diskUsedPct
  const diskTone = disk > 90 ? 'red' : disk > 75 ? 'amber' : 'green'
  // HZ-1046: a unit this host does not have is left out of the count.
  const installed = data.services.filter((s) => s.installed !== false)
  const notInstalled = data.services.length - installed.length
  const up = installed.filter((s) => s.up).length
  const allUp = up === installed.length
  const boxUp = upFor(box.uptimeS)
  const farmLine =
    data.farm.status === 'running' && data.farm.since
      ? `Farm running since ${utcTime(data.farm.since)} UTC`
      : 'Farm not running'
  const agentsWaiting = capacity.agents.waiting
  const expressName = capacity.express.limit === 1 ? 'Express slot' : 'Express slots'
  const providerNotes = (Array.isArray(data.provider?.notes) ? data.provider.notes : []).filter((note) => note && note !== data.reason)

  return (
    <>
      <section aria-label="Overall" className={`farm-health__overall farm-health__overall--${data.state}`} data-state={data.state}>
        <span className="farm-health__overall-state">
          <span className={`farm-health__dot farm-health__dot--${data.state} farm-health__dot--lg`} aria-hidden="true" />
          {HEALTH_LABELS[data.state]}
        </span>
        <span className="farm-health__overall-reason">{data.reason}</span>
        {/* HZ-1023: default-provider notes stay visible when another rule owns the headline. */}
        {providerNotes.map((note) => (
          <span key={note} className="farm-health__overall-reason">
            {note}
          </span>
        ))}
        <span className="farm-health__spacer" />
        <span className="farm-health__overall-meta">
          {farmLine}
          {boxUp && ` · box up ${boxUp}`}
        </span>
      </section>

      <section aria-labelledby="farm-health-cap" className="farm-health__capacity">
        <h2 id="farm-health-cap" className="farm-health__h2">
          Capacity
        </h2>
        <div className="farm-health__tiles">
          <SlotTile
            name="Agent slots"
            slot={capacity.agents}
            tone="agent"
            note={agentsWaiting > 0 ? `${plural(agentsWaiting, 'item', 'items')} waiting for one` : 'None waiting'}
          />
          <SlotTile name={expressName} slot={capacity.express} tone="lane" note="Short steps only" />
          <SlotTile
            name="PM lane"
            slot={capacity.pm}
            tone="lane"
            note={capacity.pm.waiting > 0 ? `${capacity.pm.waiting} waiting` : 'Plan and summary steps'}
          />
          <SlotTile
            name="Capacity slots"
            slot={capacity.checks}
            tone="check"
            note={capacity.checks.waiting > 0 ? `${capacity.checks.waiting} waiting` : 'None waiting'}
            warning={unthrottledWarning(capacity.checks.unthrottled24h)}
          />
        </div>
      </section>

      {/* HZ-1074: under the capacity tiles, as the approved design places it. */}
      <MainBranchCard branches={data.mainBranches} now={now} onReleaseRepo={onReleaseMainRepo} />

      <FullSuiteRunCard runs={data.fullSuiteRuns} />

      <div className="farm-health__row">
        <section aria-labelledby="farm-health-run" className="farm-health__card">
          <div className="farm-health__card-head">
            <h2 id="farm-health-run" className="farm-health__h2">
              Running now
            </h2>
            <span className="farm-health__count">{plural(data.running.length, 'step', 'steps')}</span>
          </div>
          {data.running.length === 0 ? (
            <p className="farm-health__empty">Nothing running</p>
          ) : (
            <table className="farm-health__table">
              <thead>
                <tr>
                  <th>Item</th>
                  <th>Step</th>
                  <th className="farm-health__slot-col">Slot</th>
                  <th className="farm-health__num">Running for</th>
                </tr>
              </thead>
              <tbody>
                {data.running.map((r, i) => (
                  <tr key={`${r.itemId}-${i}`}>
                    <td>
                      <ItemLink id={r.itemId} onOpenItem={onOpenItem} />
                    </td>
                    <td>{r.step}</td>
                    <td className="farm-health__slot-col">
                      <span className={`farm-health__slot farm-health__slot--${r.slot}`}>{SLOT_NAMES[r.slot] || r.slot}</span>
                    </td>
                    <td className="farm-health__num">{elapsed(r.startedAt, now)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <h3 className="farm-health__h3">Waiting for a slot</h3>
          {data.waiting.length === 0 ? (
            <p className="farm-health__empty">Nothing waiting</p>
          ) : (
            <table className="farm-health__table">
              <tbody>
                {data.waiting.map((w, i) => (
                  <tr key={`${w.itemId}-${i}`}>
                    <td>
                      <ItemLink id={w.itemId} onOpenItem={onOpenItem} />
                    </td>
                    <td>{w.step}</td>
                    <td className="farm-health__slot-col farm-health__muted">{waitText(w)}</td>
                    <td className="farm-health__num">{elapsed(w.startedAt, now)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {/* HZ-802: items at an agent step with nothing running, and why. Hidden when there are none. */}
          {data.notDispatched?.length > 0 && (
            <>
              <h3 className="farm-health__h3">Not dispatched</h3>
              <table className="farm-health__table" data-testid="farm-health-not-dispatched">
                <tbody>
                  {data.notDispatched.map((n, i) => (
                    <tr key={`${n.itemId}-${i}`}>
                      <td>
                        <ItemLink id={n.itemId} onOpenItem={onOpenItem} />
                      </td>
                      <td>{n.step}</td>
                      <td className="farm-health__muted">{n.message}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
          <p className="farm-health__foot">
            Items waiting at a gate for a person are not listed here: they are under Pending approvals.
          </p>
        </section>

        <section aria-labelledby="farm-health-box" className="farm-health__card farm-health__card--box">
          <h2 id="farm-health-box" className="farm-health__h2">
            Box
          </h2>
          <Meter
            name="CPU load"
            value={load.length ? load.map((n) => n.toFixed(2)).join(' · ') : '—'}
            pct={vcpus > 0 ? (load[0] / vcpus) * 100 : 0}
            tone={loadAmber ? 'amber' : 'green'}
            note={`1, 5 and 15-minute load on ${vcpus} vCPUs. Above ${(1.25 * vcpus).toFixed(1)} shows amber.`}
          />
          <Meter
            name="Memory"
            value={`${gb(box.memAvailableBytes)} available of ${gb(box.memTotalBytes)}`}
            pct={box.memAvailablePct != null ? 100 - box.memAvailablePct : 0}
            tone={memAmber ? 'amber' : 'green'}
            note="Amber below 15% available."
          />
          <Meter
            name="Disk"
            value={`${disk != null ? Math.round(disk) : '—'}% used · ${gb(box.diskAvailBytes, 0)} free of ${gb(box.diskTotalBytes, 0)}`}
            pct={disk}
            tone={diskTone}
            note="Amber above 75%, red above 90%. Worktrees are the usual growth."
          />
          <div className="farm-health__box-foot">
            <span>
              {[box.machine, `${vcpus} vCPU`, box.memTotalBytes ? `${Math.ceil(box.memTotalBytes / GIB)} GB` : null]
                .filter(Boolean)
                .join(' · ')}
            </span>
            <span>{box.swapTotalBytes > 0 ? 'Swap on' : 'Swap off'}</span>
            {boxUp && <span>Up {boxUp}</span>}
          </div>
          <p className="farm-health__foot">{zombiesText(data.zombies)}</p>
        </section>
      </div>

      <div className="farm-health__row">
        <CheckSlots data={data} now={now} onOpenItem={onOpenItem} />
        <AgentCard agent={data.agent} now={now} />
        <AgentReplies replies={data.agentReplies} />
      </div>

      <div className="farm-health__row">
        <section aria-labelledby="farm-health-svc" className="farm-health__card">
          <div className="farm-health__card-head">
            <h2 id="farm-health-svc" className="farm-health__h2">
              Services
            </h2>
            <span className={`farm-health__svc-count${allUp ? '' : ' farm-health__svc-count--down'}`}>
              {up} of {installed.length} up
              {notInstalled > 0 && <span className="farm-health__muted"> · {notInstalled} not installed</span>}
            </span>
          </div>
          <ul className="farm-health__services">
            {data.services.map((v) => {
              const missing = v.installed === false
              return (
                <li key={v.unit || v.name} className="farm-health__service" title={v.unit || undefined} data-up={v.up} data-installed={!missing}>
                  <span className={`farm-health__dot farm-health__dot--${missing ? 'muted' : v.up ? 'green' : 'red'}`} aria-hidden="true" />
                  <span className="farm-health__service-name">{v.name}</span>
                  <span className="farm-health__spacer" />
                  <span className="farm-health__service-detail">
                    {missing ? 'not installed' : v.up ? v.detail || v.state : v.state === 'unknown' ? 'down' : v.state}
                  </span>
                </li>
              )
            })}
          </ul>
        </section>

        <section aria-labelledby="farm-health-ev" className="farm-health__card">
          <h2 id="farm-health-ev" className="farm-health__h2">
            Recent
          </h2>
          {data.recent.length === 0 ? (
            <p className="farm-health__empty">Nothing in the last 24 hours</p>
          ) : (
            data.recent.map((e, i) => (
              <div key={`${e.kind}-${e.at}-${i}`} className="farm-health__event">
                <span className="farm-health__event-at">{utcTime(e.at)}</span>
                <span>{recentText(e)}</span>
              </div>
            ))
          )}
        </section>
      </div>

      <AgentModels models={data.models} />

      <DesignSteps design={data.design} onOpenItem={onOpenItem} />

      <FeaturesCard features={data.features} />
    </>
  )
}

// health: { data, error, loading } from App.jsx's poll.
export default function FarmHealthPage({ health, onRefresh, onOpenItem, onReleaseMainRepo = null }) {
  useClockTick(1000)
  const now = Date.now()
  const { data, error, loading } = health
  const ago = data ? Math.max(0, Math.round((now - Date.parse(data.collectedAt)) / 1000)) : null
  const warming = !data && (loading || error === 'farm_health_warming')

  return (
    <main className="farm-health">
      <div className="farm-health__head">
        <div className="farm-health__titles">
          <h1 className="farm-health__h1">Farm health</h1>
          <p className="farm-health__sub">Is the farm running, how much room does it have, and is the box keeping up.</p>
        </div>
        <div className="farm-health__refresh">
          <span>{ago != null ? `Updated ${ago}s ago · refreshes every 10 s` : 'Refreshes every 10 s'}</span>
          <button type="button" className="farm-health__refresh-btn" onClick={onRefresh} disabled={loading}>
            Refresh
          </button>
        </div>
      </div>

      {warming && <p className="farm-health__empty">Collecting the first reading…</p>}
      {error && !warming && (
        <p className="farm-health__error" role="alert">
          {data ? 'Could not refresh — showing the last reading.' : 'Could not load Farm health.'}
        </p>
      )}

      {data && <Sections data={data} now={now} onOpenItem={onOpenItem} onReleaseMainRepo={onReleaseMainRepo} />}

      <section aria-label="How the state is worked out" className="farm-health__rules">
        <strong>How the state is worked out.</strong> Red: a service is down, the farm is not running, disk is above
        90%, or a repo's main is red and not released. Amber (busy): every agent slot is busy, items are waiting for a
        slot, 1-minute load is above 1.25× the vCPUs, available memory is below 15%, or disk is above 75%. Green
        otherwise. The same rules colour each tile and the dot in the menu.
      </section>
    </main>
  )
}
