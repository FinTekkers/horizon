import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import * as api from './api'
import { APPROVE_FILE_GATE_INDEX, awaitingGate, isClosed } from '../../domain/js/lifecycle.js'
import TopBar from './components/TopBar'
import BottomNav from './components/BottomNav'
import { MOBILE_QUERY, useMediaQuery } from './useMediaQuery'
import Board from './components/Board'
import Tracker from './components/Tracker'
import ApprovalsDrawer from './components/ApprovalsDrawer'
import FollowUpsPage, { softAsks } from './components/FollowUpsPage'
import { blockingAsks } from './components/BlockingAsksBanner'
import ComposerModal from './components/ComposerModal'
import MoveDialog from './components/MoveDialog'
import ConfirmGateDialog from './components/ConfirmGateDialog'
import ResolveConflictsDialog from './components/ResolveConflictsDialog'
import AdminPage from './components/AdminPage'
import AgentDefinitionsPage from './components/AgentDefinitionsPage'
import FarmHealthPage from './components/FarmHealthPage'
import AgentPage from './components/AgentPage'
import NewItemModal from './components/NewItemModal'
import FirstProjectScreen from './components/FirstProjectScreen'
import ConnectRepoCard from './components/ConnectRepoCard'
import { needsRepo } from './components/connectRepo'
import AddDependencyDialog from './components/AddDependencyDialog'
import LoginPage from './components/LoginPage'
import LegalPage, { LEGAL_DOCS } from './components/LegalPage'
import {
  ADMIN_HOME,
  MEMBER_ADMIN_SECTION,
  adminPath,
  isMemberOnlySection,
  isOwnerOnlySection,
  parseAdminPath,
} from './components/admin/adminRoutes'
import { gateActionBusy } from './domain/gateAction'
import { amendMove } from './domain/stepActions'
import { queuedToMerge } from './domain/status'
import { validPlanId } from './domain/narrowing'
import * as boardNarrowing from './boardNarrowing'
import {
  enabledProjects,
  filterByProject,
  readStoredProjectFilter,
  readStoredRepoFilters,
  storedReposFor,
  validProjectFilter,
  validRepoFilter,
  writeProjectFilter,
  writeRepoFilters,
} from './projectFilter'

// HZ-188: what a finished server-side run (item.conflictRun) means to the
// resolve dialog, when this tab didn't make the request itself — a reload,
// another tab, or a click answered resolve_in_progress.
function resultFromConflictRun(run) {
  if (run?.state === 'resolved') return { ok: true, resolved: true }
  if (run?.state === 'escalated') return { ok: true, resolved: false, escalated: true, reason: run.reason }
  if (run?.state === 'failed') return { error: 'failed', reason: run.reason }
  return { error: 'resolve_in_progress', reason: 'another run was already using this item, so nothing new was started' }
}

// The phase the dialog actually shows: progress while this tab's request is
// pending or the server reports the item's run as running (so it survives a
// reload and shows a run another tab started), and the server's recorded
// outcome once a run this tab only watched has ended.
// A request that got no usable answer (a dropped connection, a proxy
// timeout page) watches the server the same way, but if the server never
// recorded a new run for it there is no outcome to show — only that the
// answer was lost.
function resolveDialogView(dialog, item, pending) {
  if (dialog.phase === 'done') return dialog
  if (pending || item?.conflictRun?.state === 'running') return { ...dialog, phase: 'running' }
  if (dialog.phase !== 'running') return dialog
  if (dialog.lostContact && (item?.conflictRun?.since ?? null) === dialog.runBefore) {
    return { ...dialog, phase: 'done', result: { error: 'no_response' } }
  }
  return { ...dialog, phase: 'done', result: resultFromConflictRun(item?.conflictRun) }
}

// HZ-563: one Farm health reading feeds both the page and the menu's dot.
// HO-879: the board's projects as a store snapshot, so the repo and token
// links serverApi merges in from GET /api/projects re-render the app — that
// load changes the projects, not the items. The same array is kept while its
// elements are the same, so a getProjects that builds a fresh array each call
// stays a stable snapshot.
function useProjects() {
  const last = useRef([])
  const snapshot = useCallback(() => {
    const next = api.getProjects()
    const prev = last.current
    if (next !== prev && (next.length !== prev.length || next.some((p, i) => p !== prev[i]))) last.current = next
    return last.current
  }, [])
  return useSyncExternalStore(api.subscribe, snapshot)
}

const FARM_HEALTH_POLL_MS = 10_000
// HZ-1074: how often the Board re-reads which repos' main is red.
const MAIN_HEALTH_POLL_MS = 15_000

const CLOSED_COMPOSER = { open: false, mode: null, itemId: null, target: '' }
// HO-853: MoveDialog's wording for the design panel's "Request changes".
const DESIGN_CHANGES_DIALOG = Object.freeze({
  title: 'Request design changes',
  noteLabel: 'Brief for the next round (required)',
  submitLabel: 'Request changes',
  requireNote: true,
})

// HZ-389: why a move did not go through, in words. HZ-470: Kill (abandon) uses
// the same map. serverApi.moveItem and abandonItem reject with
// Error('network') when no answer came, Error('pin_needed') when the PIN
// dialog was cancelled (HZ-704) — nothing went through — else the server's
// error code with the HTTP status. HZ-711: the move route's refusals too.
const SEND_BACK_ERRORS = {
  network: 'The server did not answer — nothing was sent. Try again.',
  pin_needed: 'Gate PIN needed',
  not_found: 'This item is no longer on the board.',
  closed: 'This item is closed.',
  abandoned: 'This item was abandoned.',
  project_not_active: "This item's project is not active.",
  stale_step: 'This item has moved since — check the steps it offers now and try again.',
  bad_target_key: 'That step is not offered from here any more.',
  invalid_target: 'That step is not offered from here any more.',
  not_earlier: 'That step is not offered from here any more.',
  lane_skipped: 'That step is not offered from here any more.',
  at_gate: 'This step waits for a decision — there is nothing to retry.',
  merged: 'This item is merged. File a follow-up item instead.',
  // HZ-805: a signed-out 401 is not a PIN refusal (serverApi pinRefused).
  login_required: 'You are signed out — sign in again. Nothing was sent.',
}

function sendBackError(err) {
  if (Object.hasOwn(SEND_BACK_ERRORS, err?.message)) return SEND_BACK_ERRORS[err.message]
  if (err?.status === 401) return 'Gate PIN incorrect or not entered — nothing was sent.'
  // HZ-802: a Restart that cannot dispatch says why ("Blocked by HZ-5 (…)").
  if (typeof err?.serverMessage === 'string' && err.serverMessage) return err.serverMessage
  return 'That did not go through — try again.'
}

// Deep links: /  → board, /admin → admin, /definitions → agent definitions,
// /admin/<section> → that Admin section (HZ-564: any /admin/... path stays in
// Admin; an unknown one is rewritten to /admin), /admin/projects/<id>[/<tab>]
// and /admin/projects/<id>/repos/<owner>/<name> → a project or repository page
// (HZ-764),
// /farm-health → Farm health (HZ-563, admins),
// /projects/<id>/agent → that project's Agent screen (HZ-993),
// /privacy and /terms → the public legal pages (no login required),
// /<item-id> → that item's tracker (case-insensitive, e.g. localhost:5173/hz-102).
// All relative to the vite base — '' at the dev root, '/horizon' when the
// production build is mounted under a subpath.
const PREFIX = import.meta.env.BASE_URL.replace(/\/$/, '')

function parsePath(pathname) {
  let path = pathname
  if (PREFIX && path.toLowerCase().startsWith(PREFIX.toLowerCase())) path = path.slice(PREFIX.length)
  const seg = decodeURIComponent(path.replace(/^\/+|\/+$/g, ''))
  if (!seg) return { view: 'board', id: null }
  if (seg.toLowerCase() === 'admin' || seg.toLowerCase().startsWith('admin/')) {
    return { view: 'admin', id: null, admin: parseAdminPath(seg.slice('admin/'.length)) }
  }
  if (seg.toLowerCase() === 'definitions') return { view: 'definitions', id: null }
  if (seg.toLowerCase() === 'farm-health') return { view: 'farm-health', id: null }
  if (seg.toLowerCase() === 'follow-ups') return { view: 'follow-ups', id: null }
  const agent = /^projects\/(\d+)\/agent$/i.exec(seg)
  if (agent) return { view: 'agent', id: null, projectId: Number(agent[1]) }
  if (Object.hasOwn(LEGAL_DOCS, seg.toLowerCase())) return { view: 'legal', id: seg.toLowerCase() }
  return { view: 'tracker', id: seg.toUpperCase() }
}

function navigate(path) {
  const full = PREFIX + path
  if (window.location.pathname !== full) window.history.pushState({}, '', full)
}

// HZ-547: `/?plan=VS-110` is the board filtered to that Plan. The URL names a
// Plan only to choose it; the board keeps the choice (boardNarrowing), and
// the URL follows it while the board is shown — see AuthenticatedApp.
function planFromUrl() {
  return validPlanId(new URLSearchParams(window.location.search).get('plan'))
}

function choosePlanFromUrl() {
  const plan = planFromUrl()
  if (plan) boardNarrowing.setBoardView({ plan })
  return plan
}

function syncPlanToUrl(plan) {
  const params = new URLSearchParams(window.location.search)
  if ((params.get('plan') ?? null) === plan) return
  if (plan) params.set('plan', plan)
  else params.delete('plan')
  const search = params.toString()
  window.history.replaceState(window.history.state, '', `${window.location.pathname}${search ? `?${search}` : ''}${window.location.hash}`)
}

// Every page requires a login (HZ-21) — this is the app-level gate that
// replaces nginx's HTTP Basic Auth. `user` is undefined while the initial
// /api/auth/me check is in flight, null once it comes back unauthenticated.
export default function App() {
  // The legal pages are public: they render before (and regardless of) the
  // session check, so a signed-out visitor never sees the login page instead.
  const route = parsePath(window.location.pathname)
  if (route.view === 'legal') return <LegalPage doc={route.id} />
  return <GatedApp />
}

function GatedApp() {
  const [user, setUser] = useState(undefined)

  useEffect(() => {
    api.getCurrentUser().then(setUser)
  }, [])

  if (user === undefined) return null
  if (user === null) return <LoginPage onLoggedIn={setUser} />

  return (
    <AuthenticatedApp
      user={user}
      onLogout={() => {
        api.logout()
        setUser(null)
      }}
    />
  )
}

// The real app shell — only mounted once a session is confirmed, so its data
// layer (SSE subscribe, etc.) never fires against an unauthenticated session.
function AuthenticatedApp({ user, onLogout }) {
  const items = useSyncExternalStore(api.subscribe, api.getItems)
  // HZ-546: item ids an artifact may link to — the items this board holds.
  const knownItemIds = useMemo(() => new Set(items.map((it) => it.id)), [items])

  const initial = parsePath(window.location.pathname)
  // HZ-547: a deep link's Plan is chosen before the first render, so the
  // board never shows unfiltered first.
  useState(() => initial.view === 'board' && choosePlanFromUrl())
  const boardPlan = useSyncExternalStore(boardNarrowing.subscribe, () => boardNarrowing.getBoardView().plan)
  const [view, setView] = useState(initial.view)
  const [selectedId, setSelectedId] = useState(initial.id)
  // HZ-564: which Admin section the URL names; kept while on other views so
  // App has one copy of it, re-read from the URL on every Admin navigation.
  const [adminRoute, setAdminRoute] = useState(initial.admin ?? ADMIN_HOME)
  // HZ-993: the project the Agent screen is locked to, from its URL.
  const [agentProjectId, setAgentProjectId] = useState(initial.projectId ?? null)
  // HZ-544: `?approvals` opens the drawer at load, so a screenshot screen
  // (which cannot click) can show it.
  const [approvalsOpen, setApprovalsOpen] = useState(() => new URLSearchParams(window.location.search).has('approvals'))
  const [composer, setComposer] = useState(CLOSED_COMPOSER)
  // HZ-711: the Move dialog — Return to or Retry, from any surface:
  // { itemId, action, stepKey (null: choose from the targets), busy, error }.
  const [moveDialog, setMoveDialog] = useState(null)
  const [newItemOpen, setNewItemOpen] = useState(false)
  // HZ-365: the rule-block banner's Add dependency — the item it is for, and
  // whether "File a new upstream item" swapped the picker for NewItemModal.
  const [addDependency, setAddDependency] = useState(null)
  // Plain Approve never used to pause for anything — with a cached gate PIN
  // it went straight to the server on click (HZ-38). This is the one gate it
  // must clear first: nothing here calls api.approveGate directly.
  const [confirmApprove, setConfirmApprove] = useState(null)
  // Resolve conflicts (HZ-188): the dialog, and the items this tab has a
  // request in flight for. The ref is the guard — two clicks (or a click and
  // an Enter) in the same tick both read the same stale state, but the second
  // sees the ref the first one set. The state copy is only for rendering.
  const [resolveDialog, setResolveDialog] = useState(null)
  const resolveInFlight = useRef(new Set())
  const [resolvePending, setResolvePending] = useState(() => new Set())
  // HZ-216: the same guard for an approve request this tab has in flight — it
  // covers the gap before the server's push says a gate action is running.
  const approveInFlight = useRef(new Set())
  const [approvePending, setApprovePending] = useState(() => new Set())
  // HZ-805: why the server refused an approve, until the next one or Dismiss.
  const [approveError, setApproveError] = useState(null)
  // HZ-642: Approve & file's Autopilot choice per Plan, 'default' until the
  // owner picks; cleared once that Plan is approved or sent back.
  const [filedAutopilot, setFiledAutopilot] = useState({})
  const clearFiledAutopilot = (itemId) =>
    setFiledAutopilot((m) => {
      if (!Object.hasOwn(m, itemId)) return m
      const { [itemId]: _cleared, ...rest } = m
      return rest
    })
  const filedAutopilotOf = (itemId) => (Object.hasOwn(filedAutopilot, itemId) ? filedAutopilot[itemId] : 'default')
  // HZ-991: Approve & file's chosen drafts per Plan (PlanItemsTable's
  // `choice`), absent — every in-scope draft — until the owner unticks one;
  // cleared with the Autopilot choice.
  const [filedChoice, setFiledChoice] = useState({})
  const filedChoiceOf = (itemId) => (Object.hasOwn(filedChoice, itemId) ? filedChoice[itemId] : null)
  const setFiledChoiceOf = (itemId, choice) =>
    setFiledChoice((m) => {
      if (choice) return { ...m, [itemId]: choice }
      if (!Object.hasOwn(m, itemId)) return m
      const { [itemId]: _cleared, ...rest } = m
      return rest
    })
  // HZ-563: admins only. Polled every 10 s wherever the user is, so the
  // account menu's dot is always the page's state; Refresh reads it now.
  // The ref keeps a click and a poll tick from sending two requests at once.
  const isAdmin = user?.isAdmin === true
  const [farmHealth, setFarmHealth] = useState({ data: null, error: null, loading: false })
  const farmHealthInFlight = useRef(false)
  const loadFarmHealth = useCallback(() => {
    if (farmHealthInFlight.current) return
    farmHealthInFlight.current = true
    setFarmHealth((h) => ({ ...h, loading: true }))
    api
      .getFarmHealth()
      .then(
        (data) => setFarmHealth({ data, error: null, loading: false }),
        (err) => setFarmHealth((h) => ({ ...h, error: err?.message || 'failed', loading: false })),
      )
      .finally(() => {
        farmHealthInFlight.current = false
      })
  }, [])
  useEffect(() => {
    if (!isAdmin) return undefined
    loadFarmHealth()
    const timer = setInterval(loadFarmHealth, FARM_HEALTH_POLL_MS)
    return () => clearInterval(timer)
  }, [isAdmin, loadFarmHealth])

  const sync = api.getSync()
  const projects = useProjects()
  const activeProjectId = api.getActiveProjectId()
  const farm = api.getFarm()
  const durationEstimates = api.getDurationEstimates()
  // HZ-360: a Horizon self-deploy's block — gate 13 shows Queued to merge.
  const deployBlock = api.getDeployBlock()
  // HZ-547: each Plan's filed items, summed by the server.
  const planProgress = api.getPlanProgress()
  const activeProject = projects.find((p) => p.id === activeProjectId) || null
  // HZ-661: a non-owner in no project — new, or just removed from their last
  // one — sets one up instead of seeing an empty board. Never the owner, and
  // never before the first board frame, when `projects` is not loaded yet.
  const needsFirstProject = !isAdmin && api.hasSnapshot() && projects.length === 0
  // HZ-703: then a member connects that project's repository on the
  // "Connect your repository" card, in place of the empty board. Its result
  // is kept here, for the project it connected, so the connected view stays
  // up after the board frame that adds the repository, until it is dismissed.
  const [repoConnected, setRepoConnected] = useState(null)
  const repoMissing = needsRepo(activeProject, isAdmin, items)
  const connectedResult =
    repoConnected && activeProject && repoConnected.projectId === activeProject.id ? repoConnected.result : null
  const showConnectCard = repoMissing || connectedResult !== null
  // HZ-208: the project filter is view state only. It is re-validated on every
  // render, so a project disabled live (over SSE) while selected falls back to
  // 'All projects' instead of hiding everything.
  const [storedProjectFilter, setStoredProjectFilter] = useState(readStoredProjectFilter)
  const projectFilter = validProjectFilter(storedProjectFilter, projects)
  const changeProjectFilter = (value) => {
    setStoredProjectFilter(value)
    writeProjectFilter(value)
  }
  // HZ-317: each project's repo choice is saved under its own id, so
  // switching projects never carries one across; validated every render too.
  const [storedRepoFilters, setStoredRepoFilters] = useState(readStoredRepoFilters)
  const filteredProject = projects.find((p) => p.id === projectFilter) || null
  const repoFilter = validRepoFilter(storedReposFor(storedRepoFilters, projectFilter), filteredProject)
  const changeRepoFilter = (repos) => {
    const next = { ...storedRepoFilters }
    if (repos) next[projectFilter] = repos
    else delete next[projectFilter]
    setStoredRepoFilters(next)
    writeRepoFilters(next)
  }
  const visibleItems = filterByProject(items, projectFilter, repoFilter)
  // A deep link resolves against every item; only the fallback is filtered.
  const selected = items.find((it) => it.id === selectedId) || visibleItems[0]
  const isMobile = useMediaQuery(MOBILE_QUERY)
  const isResolving = (item) => !!item && (item.conflictRun?.state === 'running' || resolvePending.has(item.id))
  // HZ-216: HZ-188's isResolving, generalised to every long gate action —
  // whatever started it (this tab, another tab, WhatsApp), the server's
  // item.gateAction disables the gate's buttons until it finishes.
  const isGateBusy = (item) => !!item && (isResolving(item) || gateActionBusy(item) || approvePending.has(item.id))
  // HZ-279: the one pending check. An item whose gate action is running —
  // or that this tab has an Accept or Resolve request in flight for — is not
  // waiting on anyone, so it leaves the drawer and both counts until the run
  // ends. Both pending sets clear when the request errors, so it comes back.
  // HZ-360: nor is an item queued to merge behind a Horizon deploy.
  const isPendingApproval = (item) => awaitingGate(item) && !isGateBusy(item) && !queuedToMerge(item, deployBlock)
  // HZ-730: an item's open blocking asks wait on a human too, so they count
  // and light the button. Closed and abandoned items show no banner, so none.
  const hasBlockingAsks = (item) => !isClosed(item) && !item.abandoned_at && blockingAsks(item).length > 0
  // Every enabled project's pending gates, whatever the filter shows.
  const pendingCount =
    items.filter(isPendingApproval).length + items.filter(hasBlockingAsks).reduce((n, item) => n + blockingAsks(item).length, 0)
  const followUpCount = visibleItems.reduce((n, item) => n + softAsks(item).length, 0)
  // HZ-1074: the repos whose main is red, for the Board's banner. Polled, and
  // read again at once when the set of items a red main holds changes. The
  // banner is advisory: a failed read keeps the last answer.
  const [mainRed, setMainRed] = useState([])
  const mainHeldKey = items
    .filter((it) => it.notDispatched?.kind === 'main_red')
    .map((it) => `${it.id}@${it.notDispatched.sha}`)
    .join(',')
  useEffect(() => {
    let live = true
    const load = () =>
      Promise.resolve()
        .then(() => api.getMainHealth())
        .then(
          (data) => live && setMainRed(Array.isArray(data?.repos) ? data.repos : []),
          () => {},
        )
    load()
    const timer = setInterval(load, MAIN_HEALTH_POLL_MS)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [mainHeldKey])

  const openResolveDialog = (itemId, pr) => {
    const item = items.find((it) => it.id === itemId)
    setResolveDialog({ itemId, pr, phase: isResolving(item) ? 'running' : 'confirm', result: null })
  }
  const confirmResolve = () => {
    const d = resolveDialog
    if (!d || d.phase !== 'confirm' || resolveInFlight.current.has(d.itemId)) return
    resolveInFlight.current.add(d.itemId)
    setResolvePending(new Set(resolveInFlight.current))
    const runBefore = items.find((it) => it.id === d.itemId)?.conflictRun?.since ?? null
    setResolveDialog({ ...d, phase: 'running', runBefore })
    api
      .resolveConflicts(d.itemId)
      .catch(() => null)
      .then((result) => {
        resolveInFlight.current.delete(d.itemId)
        setResolvePending(new Set(resolveInFlight.current))
        // Another click or tab already owns the run: keep showing progress —
        // item.conflictRun says when it ends. No usable answer at all says
        // nothing about the run, so it is watched the same way rather than
        // reported as "nothing changed" while the server may still be working.
        const answered = result?.ok === true || typeof result?.error === 'string'
        const next = !answered
          ? { phase: 'running', lostContact: true }
          : result.error === 'resolve_in_progress'
            ? { phase: 'running' }
            : { phase: 'done', result }
        setResolveDialog((cur) => (cur && cur.itemId === d.itemId ? { ...cur, ...next } : cur))
      })
  }
  const resolveView =
    resolveDialog &&
    resolveDialogView(
      resolveDialog,
      items.find((it) => it.id === resolveDialog.itemId),
      resolvePending.has(resolveDialog.itemId),
    )

  const toBoard = () => {
    navigate('/')
    setView('board')
    setApprovalsOpen(false)
  }
  // Approving a gate only navigates away when it closed the item — earlier
  // gates leave the user in place since the next agent step starts immediately.
  // HO-853: `designSkipReason` is "Approve without design"'s reason.
  const approveAndMaybeClose = async (itemId, notes, { designSkipReason = null } = {}) => {
    if (approveInFlight.current.has(itemId)) return
    approveInFlight.current.add(itemId)
    setApprovePending(new Set(approveInFlight.current))
    setApproveError(null)
    let result
    try {
      // HZ-642: only Approve & file takes the Autopilot choice; every other
      // gate is approved exactly as before.
      const atFileGate = items.find((it) => it.id === itemId)?.cursor === APPROVE_FILE_GATE_INDEX
      // HZ-991: and the drafts chosen to file now, once the owner held one.
      const choice = filedChoiceOf(itemId)
      result = atFileGate
        ? await api.approveGate(itemId, notes, { filedAutopilot: filedAutopilotOf(itemId), ...(choice ? { filedSubset: choice.subset } : {}) })
        : designSkipReason != null
          ? await api.approveGate(itemId, notes, { designSkipReason })
          : await api.approveGate(itemId, notes)
    } finally {
      approveInFlight.current.delete(itemId)
      setApprovePending(new Set(approveInFlight.current))
    }
    if (result?.ok) {
      clearFiledAutopilot(itemId)
      setFiledChoiceOf(itemId, null)
    }
    // HZ-805: a refusal says why and leaves the item as the stream shows it.
    // A cancelled PIN dialog stays silent, as it always has.
    if (!result?.ok && typeof result?.error === 'string' && result.error !== 'human_gate_key_required') {
      setApproveError({ itemId, message: sendBackError(Object.assign(new Error(result.error), { serverMessage: result.message })) })
    }
    if (result?.closed) toBoard()
  }
  const toTracker = () => {
    if (selected) navigate(`/${selected.id.toLowerCase()}`)
    setView('tracker')
    setApprovalsOpen(false)
  }
  // HZ-993: Agent opens the Agent screen of the project the board is filtered
  // to; with All projects, the active project, else the first enabled one.
  // Already on an Agent screen, it stays on that project.
  const agentTarget =
    view === 'agent' && agentProjectId != null
      ? agentProjectId
      : typeof projectFilter === 'number'
        ? projectFilter
        : (enabledProjects(projects).find((p) => p.id === activeProjectId) ?? enabledProjects(projects)[0])?.id ?? null
  const openAgent = (projectId) => {
    navigate(`/projects/${projectId}/agent`)
    setAgentProjectId(projectId)
    setView('agent')
    setApprovalsOpen(false)
  }
  const toAgent = agentTarget != null ? () => openAgent(agentTarget) : null
  const agentProject = view === 'agent' ? (projects.find((p) => p.id === agentProjectId) ?? null) : null
  // The account menu and, for an admin, the item page's farm banner (HZ-717).
  const openFarmHealth = () => {
    navigate('/farm-health')
    setView('farm-health')
    setApprovalsOpen(false)
  }
  const openFollowUps = () => {
    navigate('/follow-ups')
    setView('follow-ups')
    setApprovalsOpen(false)
  }
  // HZ-547: the "From Plan" chip and pill — the board, filtered to that Plan.
  const openPlanOnBoard = (id) => {
    boardNarrowing.setBoardView({ plan: id })
    toBoard()
  }
  // HZ-564: every Admin navigation — the account menu and Admin's own list.
  // HZ-764: `replace` (bare /admin's landing) swaps the history entry instead
  // of adding one, so Back still leaves Admin.
  const openAdmin = (path, { replace = false } = {}) => {
    if (replace) window.history.replaceState(window.history.state, '', PREFIX + path)
    else navigate(path)
    setAdminRoute(parsePath(PREFIX + path).admin ?? ADMIN_HOME)
    setView('admin')
    setApprovalsOpen(false)
  }
  const openItem = (id) => {
    navigate(`/${id.toLowerCase()}`)
    setSelectedId(id)
    setView('tracker')
    setApprovalsOpen(false)
  }

  // Browser back/forward re-drives the view from the URL.
  useEffect(() => {
    const onPop = () => {
      const parsed = parsePath(window.location.pathname)
      if (parsed.view === 'board') choosePlanFromUrl()
      setView(parsed.view)
      if (parsed.id) setSelectedId(parsed.id)
      if (parsed.admin) setAdminRoute(parsed.admin)
      if (parsed.projectId != null) setAgentProjectId(parsed.projectId)
      setApprovalsOpen(false)
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  // HZ-564: an unknown /admin/... path becomes /admin (HZ-764: which then
  // lands as bare /admin does), on first load and on back/forward alike.
  useEffect(() => {
    if (view !== 'admin' || !adminRoute.unknown) return
    window.history.replaceState(window.history.state, '', `${PREFIX}/admin`)
    setAdminRoute(ADMIN_HOME)
  }, [view, adminRoute])

  // HZ-660: a member's /admin or /admin/<owner-only section> shows Account, and
  // its URL becomes /admin/account, on first load and on back/forward alike.
  useEffect(() => {
    if (view !== 'admin' || isAdmin || adminRoute.unknown || !isOwnerOnlySection(adminRoute.section)) return
    window.history.replaceState(window.history.state, '', `${PREFIX}${adminPath({ section: MEMBER_ADMIN_SECTION })}`)
    setAdminRoute({ ...ADMIN_HOME, section: MEMBER_ADMIN_SECTION })
  }, [view, adminRoute, isAdmin])

  // HZ-703: the owner's /admin/<member-only section> becomes /admin, which
  // lands as bare /admin does (HZ-764).
  useEffect(() => {
    if (view !== 'admin' || !isAdmin || !isMemberOnlySection(adminRoute.section)) return
    window.history.replaceState(window.history.state, '', `${PREFIX}/admin`)
    setAdminRoute(ADMIN_HOME)
  }, [view, adminRoute, isAdmin])

  // While the board is shown its URL names the chosen Plan, so a reload or a
  // shared link keeps it, and clearing the chip drops it.
  useEffect(() => {
    if (view === 'board') syncPlanToUrl(boardPlan)
  }, [view, boardPlan])

  useEffect(() => {
    document.title =
      view === 'tracker' && selected
        ? `${selected.id} · Horizon`
        : view === 'agent' && agentProject
          ? `Agent · ${agentProject.name} · Horizon`
          : 'Horizon · Delivery Lifecycle'
  }, [view, selected, agentProject])

  // HZ-354: the abandon dialog lists what this item blocks, as of opening.
  const openComposer = (mode, itemId, opts = {}) => {
    const item = items.find((it) => it.id === itemId)
    const dependents = mode === 'abandon' ? item?.dependents || [] : []
    setComposer({ open: true, mode, itemId, target: opts.target || '', dependents })
  }

  const requestApprove = (itemId, gateLabel) => setConfirmApprove({ itemId, gateLabel })

  // HZ-711: Return to (stepKey null: the dialog lists the targets) and Retry,
  // from the step list, the item page's menu, a board card or the drawer.
  // HO-853: `opts` are MoveDialog's own wording props for a preset shortcut.
  const openMove = (itemId, action, stepKey = null, opts = null) => setMoveDialog({ itemId, action, stepKey, opts, busy: false, error: null })

  // HO-853: the design panel's "Request changes" — a Return to the design
  // sub-step the server lists (`stepKey`, from item.moves), whose required
  // note becomes the next round's brief.
  const requestDesignChanges = (itemId, stepKey) => openMove(itemId, 'return', stepKey, DESIGN_CHANGES_DIALOG)

  // Awaited (HZ-389): a failure keeps the dialog open with the error, its
  // choice and the note; the item's next snapshot shows what it offers now.
  const submitMove = (_action, key, note) => {
    const d = moveDialog
    if (!d || d.busy) return
    setMoveDialog({ ...d, busy: true, error: null })
    const same = (cur) => cur && cur.itemId === d.itemId && cur.action === d.action
    api.moveItem(d.itemId, { stepKey: key, note }).then(
      () => {
        clearFiledAutopilot(d.itemId)
        setFiledChoiceOf(d.itemId, null)
        setMoveDialog((cur) => (same(cur) ? null : cur))
      },
      (err) => setMoveDialog((cur) => (same(cur) ? { ...cur, busy: false, error: sendBackError(err) } : cur)),
    )
  }

  // The second argument is abandon's { removeDependentLinks }.
  const submitComposer = (text, modeArg) => {
    const { mode, itemId } = composer
    // HZ-365's Amend the rule — HZ-346's PIN-gated move with the owner's
    // ruling as the note, to where the snapshot says (item.moves.amendKey) — and
    // HZ-470's Kill (abandon) are awaited: a failure keeps the composer open
    // with the error and the page as it was.
    if (itemId && (mode === 'amend' || mode === 'abandon')) {
      const amend = mode === 'amend' ? amendMove(items.find((it) => it.id === itemId)) : null
      const sent =
        mode === 'amend'
          ? amend
            ? api.moveItem(itemId, { stepKey: amend.key, note: `Owner's ruling on the blocking rule: ${text}` })
            : Promise.reject(new Error('bad_target_key'))
          : api.abandonItem(itemId, text, { removeDependentLinks: modeArg?.removeDependentLinks === true })
      setComposer((c) => ({ ...c, busy: true, error: null }))
      // A composer cancelled or reopened meanwhile is left as it is.
      const same = (c) => c.open && c.itemId === itemId && c.mode === mode
      Promise.resolve(sent).then(
        () => setComposer((c) => (same(c) ? CLOSED_COMPOSER : c)),
        (err) => setComposer((c) => (same(c) ? { ...c, busy: false, error: sendBackError(err) } : c)),
      )
      return
    }
    // HZ-62: approving the closing gate returns to the board.
    if (itemId && mode === 'approve') approveAndMaybeClose(itemId, text)
    // HO-853: the composer refuses a blank reason before it gets here.
    if (itemId && mode === 'approveNoDesign' && text) approveAndMaybeClose(itemId, '', { designSkipReason: text })
    setComposer(CLOSED_COMPOSER)
  }

  return (
    <div className="app">
      <TopBar
        view={view}
        pendingCount={pendingCount}
        projects={projects}
        projectFilter={projectFilter}
        onProjectFilterChange={changeProjectFilter}
        repoFilter={repoFilter}
        onRepoFilterChange={changeRepoFilter}
        user={user}
        onLogout={onLogout}
        onBoard={toBoard}
        onTracker={toTracker}
        onAgent={toAgent}
        lockedProject={view === 'agent' ? (agentProject ?? { name: `Project ${agentProjectId}` }) : null}
        onOpenApprovals={() => setApprovalsOpen(true)}
        onOpenAdmin={() => openAdmin('/admin')}
        onOpenDefinitions={() => {
          navigate('/definitions')
          setView('definitions')
          setApprovalsOpen(false)
        }}
        onOpenFarmHealth={openFarmHealth}
        farmHealthState={farmHealth.data?.state ?? null}
        followUpCount={followUpCount}
        followUpsHref={`${PREFIX}/follow-ups`}
        onOpenFollowUps={openFollowUps}
      />

      {isMobile && (
        <BottomNav
          view={view}
          pendingCount={pendingCount}
          onBoard={toBoard}
          onTracker={toTracker}
          onAgent={toAgent}
          onOpenApprovals={() => setApprovalsOpen(true)}
        />
      )}

      {farm?.status === 'restarting' && (
        <div className="farm-banner">
          The bot farm is restarting with <strong>{activeProject?.name || 'the selected project'}</strong>'s
          context — agents resume automatically when it's up.
        </div>
      )}

      {approveError && (
        <div className="farm-banner farm-banner--error" role="alert">
          {approveError.itemId}: {approveError.message}{' '}
          <button type="button" className="farm-banner__dismiss" onClick={() => setApproveError(null)}>
            Dismiss
          </button>
        </div>
      )}

      {view === 'board' && needsFirstProject && (
        <FirstProjectScreen
          onCreate={api.createProject}
          pinPending={user?.gatePinRevealPending === true}
          onRevealPin={api.revealFirstGatePin}
        />
      )}

      {view === 'board' && !needsFirstProject && (
        <Board
          items={visibleItems}
          projects={projects}
          durationEstimates={durationEstimates}
          deployBlock={deployBlock}
          viewerName={user?.name ?? null}
          onOpen={openItem}
          onApprove={requestApprove}
          onMove={openMove}
          onAbandon={(id) => openComposer('abandon', id)}
          onTogglePause={api.setPaused}
          onNewItem={() => setNewItemOpen(true)}
          isGateBusy={isGateBusy}
          planProgress={planProgress}
          onOpenPlan={openPlanOnBoard}
          activeProjectName={isAdmin ? null : (activeProject?.name ?? null)}
          newItemBlocked={repoMissing ? 'Connect a repository first' : null}
          mainRed={mainRed}
          onOpenFarmHealth={isAdmin ? openFarmHealth : null}
          emptyState={
            showConnectCard ? (
              <ConnectRepoCard
                key={activeProject.id}
                project={activeProject}
                result={connectedResult}
                onConnect={api.connectTenantRepo}
                onConnected={(result) => setRepoConnected({ projectId: activeProject.id, result })}
                settingsHref={`${PREFIX}/admin/checks`}
                onOpenSettings={() => openAdmin('/admin/checks')}
                onDone={() => setRepoConnected(null)}
              />
            ) : null
          }
        />
      )}

      {view === 'admin' && (
        <AdminPage
          sync={sync}
          projects={projects}
          onBack={toBoard}
          route={adminRoute}
          onNavigate={openAdmin}
          isOwner={isAdmin}
          activeProject={activeProject}
          snapshotReady={api.hasSnapshot()}
        />
      )}

      {view === 'definitions' && <AgentDefinitionsPage onBack={toBoard} isOwner={isAdmin} />}

      {view === 'farm-health' &&
        (isAdmin ? (
          <FarmHealthPage
            health={farmHealth}
            onRefresh={loadFarmHealth}
            onOpenItem={openItem}
            onReleaseMainRepo={(repo) => api.releaseMainHoldRepo(repo).then(loadFarmHealth)}
          />
        ) : (
          <div className="admin">Farm health is open to admins only.</div>
        ))}

      {view === 'follow-ups' && <FollowUpsPage items={visibleItems} onOpenItem={openItem} />}

      {view === 'agent' &&
        (agentProject ? (
          <AgentPage
            key={agentProject.id}
            project={agentProject}
            items={items}
            isMobile={isMobile}
            isOwner={isAdmin}
            snapshotReady={api.hasSnapshot()}
            onOpenItem={openItem}
          />
        ) : (
          api.hasSnapshot() && <div className="admin">This project does not exist, or it is not one of yours.</div>
        ))}

      {view === 'tracker' && selected && (
        <Tracker
          item={selected}
          farmUnreachable={farm?.reachable === false}
          onOpenFarmHealth={isAdmin ? openFarmHealth : null}
          projects={projects}
          knownItemIds={knownItemIds}
          deployBlock={deployBlock}
          viewerName={user?.name ?? null}
          restartSent={api.getRestartSent(selected.id)}
          planProgress={planProgress}
          onOpenPlan={openPlanOnBoard}
          onBack={toBoard}
          onApprove={requestApprove}
          onApproveWithComments={(id, target) => openComposer('approve', id, { target })}
          onMove={openMove}
          onResolveConflicts={openResolveDialog}
          resolving={isResolving(selected)}
          gateBusy={isGateBusy(selected)}
          onForwardToAccept={(id) => api.forwardToAccept(id)}
          onAcceptWithExceptions={(id, exceptions, linesHash) => api.acceptWithExceptions(id, exceptions, linesHash)}
          onForceSubstep={(id, substepId, reason) => api.forceSubstep(id, substepId, reason)}
          onRequestDesignChanges={requestDesignChanges}
          onApproveWithoutDesign={(id, target) => openComposer('approveNoDesign', id, { target })}
          onTogglePause={api.setPaused}
          onSetPersona={api.setPersona}
          onSetStepProvider={api.setStepProvider}
          filedAutopilot={filedAutopilotOf(selected.id)}
          onSetFiledAutopilot={(id, value) => setFiledAutopilot((m) => ({ ...m, [id]: value }))}
          filedChoice={filedChoiceOf(selected.id)}
          onSetFiledChoice={setFiledChoiceOf}
          onRemoveDependency={(id, dependsOnId) => api.removeDependency(id, dependsOnId)}
          onAbandon={(id) => openComposer('abandon', id)}
          onAddDependency={(id) => setAddDependency({ itemId: id, fileNew: false })}
          onAmendRule={(id) => openComposer('amend', id)}
          onReleaseRuleBlock={api.releaseRuleBlock}
          onReleaseUsageWait={api.releaseUsageWait}
          onReleaseMainHold={(id) => api.releaseMainHoldItem(id)}
          onOpenProjectSettings={(projectId) => openAdmin(`/admin/projects/${projectId}`)}
          onOpenItem={openItem}
        />
      )}

      {resolveView && (
        <ResolveConflictsDialog
          itemId={resolveView.itemId}
          pr={resolveView.pr}
          phase={resolveView.phase}
          result={resolveView.result}
          onConfirm={confirmResolve}
          onClose={() => setResolveDialog(null)}
        />
      )}

      {approvalsOpen && (
        <ApprovalsDrawer
          items={visibleItems.filter(isPendingApproval)}
          askItems={visibleItems.filter(hasBlockingAsks)}
          onClose={() => setApprovalsOpen(false)}
          onOpenItem={openItem}
          onApprove={requestApprove}
          onMove={openMove}
          onAbandon={(id) => openComposer('abandon', id)}
        />
      )}

      {composer.open && (
        <ComposerModal composer={composer} onSubmit={submitComposer} onCancel={() => setComposer(CLOSED_COMPOSER)} />
      )}

      {moveDialog && items.some((it) => it.id === moveDialog.itemId) && (
        <MoveDialog
          key={`${moveDialog.itemId}:${moveDialog.action}:${moveDialog.stepKey ?? ''}`}
          item={items.find((it) => it.id === moveDialog.itemId)}
          action={moveDialog.action}
          stepKey={moveDialog.stepKey}
          {...(moveDialog.opts ?? {})}
          busy={moveDialog.busy}
          error={moveDialog.error}
          onConfirm={submitMove}
          onCancel={() => setMoveDialog(null)}
        />
      )}

      {confirmApprove && (
        <ConfirmGateDialog
          itemId={confirmApprove.itemId}
          gateLabel={confirmApprove.gateLabel}
          filedChoice={filedChoiceOf(confirmApprove.itemId)}
          onConfirm={() => {
            approveAndMaybeClose(confirmApprove.itemId)
            setConfirmApprove(null)
          }}
          onCancel={() => setConfirmApprove(null)}
        />
      )}

      {addDependency && !addDependency.fileNew && items.some((it) => it.id === addDependency.itemId) && (
        <AddDependencyDialog
          item={items.find((it) => it.id === addDependency.itemId)}
          items={items}
          initialError={addDependency.error ?? null}
          onAdd={api.addDependency}
          onFileNew={() => setAddDependency({ ...addDependency, fileNew: true })}
          onClose={() => setAddDependency(null)}
        />
      )}

      {addDependency?.fileNew && (
        <NewItemModal
          projects={enabledProjects(projects)}
          defaultProjectId={typeof projectFilter === 'number' ? projectFilter : activeProjectId}
          onCreated={(created) => {
            if (!created?.id) return
            // A refused link reopens the picker with the reason; the new item is listed there.
            api.addDependency(addDependency.itemId, created.id).catch((err) =>
              setAddDependency({ itemId: addDependency.itemId, fileNew: false, error: `${created.id}: ${err.message}` }),
            )
          }}
          onClose={() => setAddDependency(null)}
        />
      )}

      {newItemOpen && (
        <NewItemModal
          projects={enabledProjects(projects)}
          defaultProjectId={typeof projectFilter === 'number' ? projectFilter : activeProjectId}
          onClose={() => setNewItemOpen(false)}
        />
      )}
    </div>
  )
}
