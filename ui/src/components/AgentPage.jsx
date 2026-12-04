import { useCallback, useState } from 'react'
import AgentConversation from './AgentConversation'
import AgentPlanPane, { pendingChangeSet, useLivePlan } from './AgentPlanPane'

// HZ-993: a project's Agent screen, at /projects/<id>/agent and locked to that
// project (the top bar shows it as a fixed label, never the switcher). Desktop:
// the conversation on the left, the live Plan on the right. Phone: the same
// two as Conversation and Plan tabs.
//
// It reads and writes only the URL's project. The Plan it shows is the one
// the conversation created, named in the URL (`?plan=<id>`), and only while
// that item is a Plan of this project; another project's id shows nothing.
// The URL also carries what a screenshot cannot click to: `?plan=new` (a Plan
// being drafted), `?tab=plan` (the phone's Plan tab) and `?sheet=file` (the
// File items sheet open).

const EMPTY_FIELDS = { title: '', outcome: '', metric: '', guardrails: '', repo: '' }

function readQuery() {
  const params = new URLSearchParams(window.location.search)
  return { plan: params.get('plan'), tab: params.get('tab'), sheet: params.get('sheet') }
}

function writeQuery(changes) {
  const params = new URLSearchParams(window.location.search)
  for (const [key, value] of Object.entries(changes)) {
    if (value == null) params.delete(key)
    else params.set(key, value)
  }
  const search = params.toString()
  window.history.replaceState(window.history.state, '', `${window.location.pathname}${search ? `?${search}` : ''}${window.location.hash}`)
}

// Whether a board item belongs to the project. An `Unlinked items` item
// reaches the board with no project_id (HZ-654).
const inProject = (project, item) => (project.unlinked ? item.project_id == null : item.project_id === project.id)

export default function AgentPage({ project, items, isMobile, isOwner, snapshotReady, onOpenItem }) {
  const [query, setQuery] = useState(readQuery)
  const [fields, setFields] = useState(EMPTY_FIELDS)
  const [created, setCreated] = useState(() => new Set())
  const [bump, setBump] = useState(0)
  const setParams = (changes) => {
    writeQuery(changes)
    setQuery(readQuery())
  }

  const drafting = query.plan === 'new'
  const planId = query.plan && !drafting ? query.plan.toUpperCase() : null
  const plan = planId ? (items.find((it) => it.id === planId && it.kind === 'plan' && inProject(project, it)) ?? null) : null
  const waitingFor = planId && !plan && (created.has(planId) || !snapshotReady) ? planId : null
  const note = planId && !plan && !waitingFor ? `${planId} is not a Plan of ${project.name}.` : null
  const live = useLivePlan(plan?.id ?? null, plan ? `${plan.last_activity_at}|${plan.cursor}|${plan.paused}|${bump}` : '')
  const pendingSet = live.status === 'loaded' ? pendingChangeSet(live.latestSet) : null
  const refresh = useCallback(() => setBump((n) => n + 1), [])
  const sheetOpen = query.sheet === 'file' && !!plan
  const tab = sheetOpen || query.tab === 'plan' ? 'plan' : 'conversation'

  const conversation = (
    <AgentConversation
      project={project}
      plan={plan}
      pendingSet={pendingSet}
      drafting={drafting && !plan}
      fields={fields}
      onFieldsChange={setFields}
      onStartDraft={() => setParams({ plan: 'new' })}
      onCreated={(id) => {
        setCreated((cur) => new Set(cur).add(id))
        setParams({ plan: id, sheet: null })
      }}
      onPlanChanged={refresh}
      isOwner={isOwner}
      compact={isMobile}
    />
  )
  const pane = (
    <AgentPlanPane
      plan={plan}
      live={live}
      waitingFor={waitingFor}
      note={note}
      preview={drafting && !plan ? fields : null}
      items={items}
      compact={isMobile}
      openSheet={sheetOpen}
      onSheetChange={(open) => setParams({ sheet: open ? 'file' : null })}
      onRefresh={refresh}
      onOpenItem={onOpenItem}
    />
  )

  if (!isMobile) {
    return (
      <main className="agent" aria-label={`Agent · ${project.name}`}>
        {conversation}
        {pane}
      </main>
    )
  }
  const count = pendingSet?.lines.length ?? 0
  const tabButton = (name, label) => (
    <button
      type="button"
      role="tab"
      id={`agent-tab-${name}`}
      aria-selected={tab === name}
      aria-controls="agent-tabpanel"
      aria-label={name === 'plan' && count > 0 ? `Plan, ${count} proposed ${count === 1 ? 'change' : 'changes'}` : undefined}
      className={`seg-tab${tab === name ? ' seg-tab--on' : ''}`}
      onClick={() => setParams({ tab: name === 'plan' ? 'plan' : null, sheet: null })}
    >
      {label}
      {name === 'plan' && count > 0 && (
        <span className="tab-count" aria-hidden="true">
          {count}
        </span>
      )}
    </button>
  )
  return (
    <main className="agent agent--phone" aria-label={`Agent · ${project.name}`}>
      <div className="agent__tabs seg-tabs" role="tablist" aria-label="Agent">
        {tabButton('conversation', 'Conversation')}
        {tabButton('plan', 'Plan')}
      </div>
      <div className="agent__tabpanel" id="agent-tabpanel" role="tabpanel" aria-labelledby={`agent-tab-${tab}`}>
        {tab === 'plan' ? pane : conversation}
      </div>
    </main>
  )
}
