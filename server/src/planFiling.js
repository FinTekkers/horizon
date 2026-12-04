// HZ-449: a Plan's File items step — files every draft the owner approved at
// Approve & file as a real item, through spawn.js's spawnItems, the same
// idempotent engine a Task files its change with.
//
// The drafts are read only through planDraft.currentDraft (HZ-448's store).
// The `#n` -> real key map is the Plan's item_spawn rows under PLAN_FILE_KEY:
// one row per draft, seq = n, so UNIQUE(parent_id, request_key, seq) keeps a
// draft from ever being filed twice. A run that fails part-way leaves the
// filed rows filed; the step's retry files only the rest, with the same map.
//
// Each draft is filed after every draft it depends on or names in its text
// (filingOrder), so its `#n`s are rewritten to real keys before its row's
// payload is frozen. Its dependencies become edges through
// store.addDependency. Filing creates items only in repos within the Plan's
// scope and never edits, closes or relabels an existing item. The Plan does
// not wait on what it files: no edge from the Plan, so no linkSpawned.
//
// HZ-991: file some, hold the rest. Approve & file may choose a subset; every
// other draft is held (plan_hold, store.js) with its reason: not chosen, in
// another project's repo (tagged with that project, never filed there),
// outside the Plan's scope, or naming a held draft. holdPlan decides the holds
// at approval and fileDrafts files the rest; fileHeld later files chosen held
// drafts through the same fileDrafts and spawnItems, so item_spawn stays the
// one dedupe. planHolds is the one builder of hold rows for both writers.

import { db } from './db.js'
import * as store from './store.js'
import { UI_URL } from './config.js'
import { PLAN_FILE_KEY, currentDraft } from './planDraft.js'
import { spawnItems, validateSpawnSpec } from './spawn.js'
import { filedText, filingOrder, rewriteLocalRefs, unmetRefs } from '../../domain/js/planDraft.js'
import { isAbandoned, isClosed } from '../../domain/js/lifecycle.js'

export { PLAN_FILE_KEY }

const selectRows = db.prepare('SELECT seq, status, child_id, error FROM item_spawn WHERE parent_id = ? AND request_key = ? ORDER BY seq')

// { '#n': { key, status, error? } } for every draft a filing has reached:
// status 'filed' with its real key, or 'filing' / 'failed' with key null.
export function filedMap(itemId) {
  const map = {}
  for (const row of selectRows.all(itemId, PLAN_FILE_KEY)) {
    map[`#${row.seq}`] = { key: row.child_id ?? null, status: row.status, ...(row.error ? { error: row.error } : {}) }
  }
  return map
}

const itemLink = (key) => `[${key}](${UI_URL}/${key.toLowerCase()})`

// The Plan's scope as lower-case repo -> repo.
const scopeOf = (item) => new Map(store.getPlanScope(item.id).repos.map(({ repo }) => [repo.toLowerCase(), repo]))

// `#n`s with a filed item_spawn row.
const filedIdsOf = (itemId) =>
  new Set(Object.entries(filedMap(itemId)).flatMap(([id, entry]) => (entry.status === 'filed' && entry.key ? [id] : [])))

// Each draft outside the Plan's scope, as '#n' -> { reason, projectId }:
// `other_project` with the project that owns its repo, else `out_of_scope`
// (a repo of the Plan's own project left out of its scope, or one no
// project has connected).
export function outsideScope(item, doc, scope = scopeOf(item)) {
  const out = new Map()
  for (const d of doc.items) {
    if (scope.has(d.repo.toLowerCase())) continue
    const owner = store.findRepo(d.repo)?.project_id ?? null
    const other = owner != null && owner !== item.project_id
    out.set(d.id, { reason: other ? 'other_project' : 'out_of_scope', projectId: other ? owner : null })
  }
  return out
}

// HZ-991: the one builder of hold rows. `chosen` is the set of `#n`s to file
// now (null = every in-scope draft); drafts outside the scope are never
// filed, and filed drafts are never held. A chosen draft that names a draft
// left unfiled is refused ({ error: 'subset_needs_dependency', draft, needs })
// or, with `cascade`, held too as `needs_held`. Resolves { fileIds, holds }:
// the in-scope drafts to file (filed ones included, so a retry re-reads
// their keys) and one { seq, draftVersion, repo, projectId, reason } per
// other unfiled draft.
export function planHolds(item, { doc, version }, chosen, { cascade = false } = {}) {
  const outside = outsideScope(item, doc)
  const filed = filedIdsOf(item.id)
  const reasons = new Map()
  for (const [id, { reason }] of outside) reasons.set(id, reason)
  const file = new Set()
  for (const d of doc.items) {
    if (outside.has(d.id) || filed.has(d.id)) continue
    if (chosen && !chosen.has(d.id)) reasons.set(d.id, 'not_chosen')
    else file.add(d.id)
  }
  for (let unmet = unmetRefs(doc, file, filed); unmet.length; unmet = unmetRefs(doc, file, filed)) {
    if (!cascade) return { error: 'subset_needs_dependency', draft: unmet[0].id, needs: unmet[0].needs }
    for (const { id } of unmet) {
      file.delete(id)
      reasons.set(id, 'needs_held')
    }
  }
  const holds = doc.items
    .filter((d) => reasons.has(d.id) && !filed.has(d.id))
    .map((d) => ({
      seq: Number(d.id.slice(1)),
      draftVersion: version,
      repo: d.repo,
      projectId: outside.get(d.id)?.projectId ?? null,
      reason: reasons.get(d.id),
    }))
  for (const id of filed) file.add(id)
  return { fileIds: file, holds }
}

// HZ-991: the holds an Approve & file approval writes, for `subset` (seqs to
// file now, or null for every in-scope draft). { holds } — [] for a Plan
// with no draft yet, whose File items reports that itself — or { error:
// 'bad_subset' | 'subset_needs_dependency', … } before anything is written.
// A null subset never refuses: a draft that names a held one is held too.
export function holdPlan(item, subset) {
  const draft = currentDraft(item.id)
  if (!draft) return { holds: [] }
  let chosen = null
  if (Array.isArray(subset)) {
    const ids = new Set(draft.doc.items.map((d) => d.id))
    const outside = outsideScope(item, draft.doc)
    chosen = new Set(subset.map((seq) => `#${seq}`))
    const unknown = [...chosen].find((id) => !ids.has(id))
    if (unknown) return { error: 'bad_subset', draft: unknown, message: `${unknown} is not a draft on this Plan` }
    const away = [...chosen].find((id) => outside.has(id))
    if (away) return { error: 'bad_subset', draft: away, message: `${away}'s repo is not in the Plan's scope, so it is held, never filed here` }
  }
  const planned = planHolds(item, draft, chosen, { cascade: chosen === null })
  if (planned.error) {
    return { ...planned, message: `${planned.draft} needs ${planned.needs.join(', ')}, which would be held — file it too, or hold ${planned.draft}` }
  }
  return { holds: planned.holds }
}

// Files the Plan's current drafts. `stopped()` is asked before each draft: a
// Plan paused or abandoned mid-filing, or a run cancelled under it, stops
// before the next draft. Resolves { summary, output, filed } (output links
// every filed key; filed is [{ draft, key }]) or { stopped: true }; throws
// when a draft cannot be filed.
//
// HZ-991: with no `only`, it files every in-scope draft the newest approval
// did not hold. A draft outside the scope no longer stops the filing: it is
// held (a Plan approved before holds existed gets that row here, written by
// 'Horizon'), as is a draft that names a held one. `only` (fileHeld) files
// exactly those `#n`s, and `whileClosed` lets that run on a closed Plan.
export async function fileDrafts(item, { stopped = () => false, only = null, whileClosed = false } = {}) {
  const draft = currentDraft(item.id)
  if (!draft) throw new Error('the Plan has no item drafts to file')
  const { doc } = draft
  const scope = scopeOf(item)
  let fileIds = only
  if (!fileIds) {
    const held = new Set(store.currentHolds(item.id).map((h) => `#${h.seq}`))
    const planned = planHolds(item, draft, new Set(doc.items.filter((d) => !held.has(d.id)).map((d) => d.id)), { cascade: true })
    const fresh = planned.holds.filter((h) => !held.has(`#${h.seq}`))
    if (fresh.length) store.insertPlanHolds(item.id, store.fileApprovalId(item.id), fresh, 'Horizon')
    fileIds = planned.fileIds
  }

  // HZ-642: one Autopilot choice for every draft, from the newest Approve &
  // file approval. It goes into each row's frozen payload, so a draft filed
  // before a send-back keeps the choice it was filed with and is never
  // relabelled: a re-approval with another choice files only the rest with
  // it, which can leave one Plan's items with mixed labels.
  const autopilotOff = store.filedAutopilotOff(item.id)
  const keys = {}
  for (const [id, entry] of Object.entries(filedMap(item.id))) if (entry.status === 'filed' && entry.key) keys[id] = entry.key
  const byId = new Map(doc.items.map((d) => [d.id, d]))
  const order = filingOrder(doc).filter((id) => fileIds.has(id) && scope.has(byId.get(id).repo.toLowerCase()))
  for (const id of order) {
    const now = store.getItem(item.id)
    if (!now || now.paused || isAbandoned(now) || (!whileClosed && isClosed(now)) || stopped()) return { stopped: true }
    const d = byId.get(id)
    const text = filedText(d, doc.shared_guardrails, item.id)
    const checked = validateSpawnSpec(Object.fromEntries(Object.entries(text).map(([field, value]) => [field, rewriteLocalRefs(value, keys)])))
    if (checked.error) throw new Error(`${id} cannot be filed: ${checked.error}`)
    const spec = {
      ...checked.spec,
      seq: Number(id.slice(1)),
      repo: scope.get(d.repo.toLowerCase()),
      priority: d.priority ?? item.priority,
      ...(d.lane ? { lane: d.lane } : {}),
      ...(autopilotOff ? { autopilotOff: true } : {}),
    }
    const filed = await spawnItems(item, [spec], { requestKey: PLAN_FILE_KEY, kind: d.kind ?? 'change', waits: false })
    if (filed.error) throw new Error(`${id}: ${filed.error}`)
    const [childKey] = filed.children
    keys[id] = childKey
    for (const dep of d.depends_on) {
      const target = rewriteLocalRefs(dep, keys)
      const linked = store.addDependency(childKey, target, 'Horizon')
      if (linked.error) throw new Error(`could not make ${childKey} depend on ${target}: ${linked.message || linked.error}`)
    }
  }
  const lines = order.map((id) => `- ${id} → ${itemLink(keys[id])} ${byId.get(id).title}`)
  const held = doc.items.length - order.length
  const heldLine = held > 0 ? [`, ${held} held on the Plan`, ['', `${held} draft${held === 1 ? '' : 's'} held on the Plan.`]] : ['', []]
  return {
    summary: `filed ${order.length} item${order.length === 1 ? '' : 's'}${heldLine[0]}: ${order.map((id) => `${id} → ${keys[id]}`).join(', ')}`,
    output: [`Filed ${order.length} item${order.length === 1 ? '' : 's'} for Plan ${item.id}:`, '', ...lines, ...heldLine[1]].join('\n'),
    filed: order.map((id) => ({ draft: id, key: keys[id] })),
  }
}

// One "File held" at a time per Plan: a second call waits for the first and
// then finds its drafts filed. item_spawn stays the dedupe; this only orders.
const heldQueue = new Map()

// HZ-991: files chosen held drafts (seqs) through fileDrafts, after the
// Plan's Approve & file. Only `not_chosen` / `needs_held` holds of the
// current approval and draft version are fileable: an other-project or
// out-of-scope draft is never filed here. A seq that was held and is now
// filed comes back in `alreadyFiled`, so a repeat files nothing. Resolves
// { ok, filed: [{ draft, key }], alreadyFiled: ['#n'] } or { error, status,
// … }.
export function fileHeld(item, seqs) {
  const prior = heldQueue.get(item.id) ?? Promise.resolve()
  const run = prior.then(() => fileHeldNow(item, seqs))
  const settled = run.catch(() => {})
  heldQueue.set(item.id, settled)
  settled.then(() => {
    if (heldQueue.get(item.id) === settled) heldQueue.delete(item.id)
  })
  return run
}

async function fileHeldNow(item, seqs) {
  if (store.fileApprovalId(item.id) == null) return { error: 'not_filed_yet', status: 409 }
  const draft = currentDraft(item.id)
  if (!draft) return { error: 'not_filed_yet', status: 409 }
  const holds = new Map(store.currentHolds(item.id, { includeFiled: true }).map((h) => [h.seq, h]))
  const alreadyFiled = []
  const toFile = new Set()
  for (const seq of seqs) {
    const hold = holds.get(seq)
    if (!hold) return { error: 'not_held', status: 400, draft: `#${seq}` }
    if (hold.reason === 'other_project' || hold.reason === 'out_of_scope') return { error: 'other_project', status: 400, draft: `#${seq}` }
    if (hold.filed) alreadyFiled.push(`#${seq}`)
    else toFile.add(`#${seq}`)
  }
  if (toFile.size === 0) return { ok: true, filed: [], alreadyFiled }
  const [unmet] = unmetRefs(draft.doc, toFile, filedIdsOf(item.id))
  if (unmet) {
    return {
      error: 'subset_needs_dependency',
      status: 400,
      draft: unmet.id,
      needs: unmet.needs,
      message: `${unmet.id} needs ${unmet.needs.join(', ')}, which is still held — file it too`,
    }
  }
  try {
    const result = await fileDrafts(item, { only: toFile, whileClosed: true })
    if (result.stopped) return { error: 'plan_stopped', status: 409 }
    return { ok: true, filed: result.filed, alreadyFiled }
  } catch (err) {
    return { error: 'filing_failed', status: 502, message: err.message }
  }
}
