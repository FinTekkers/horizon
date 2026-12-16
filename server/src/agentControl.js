// HZ-1051: a project's Agent control marker. With it on, a personal API token
// may make the project's setup writes (AGENT_SETUP_ACTIONS) with no PIN; with
// it off, or on a project that never had it, a token gets 403 on each of them.
//
// The marker is read from the database on every agent write
// (isAgentControlOn), never cached or copied into a session or token, so
// turning it off stops the next request. Only the owner's session with the
// PIN can change it (setAgentControl, behind app.js's humanAuthorized) — a
// token can never turn it on, approve a gate, apply a change set or change
// who may use the project.
//
// Each successful agent write adds one project_event row naming the token
// (recordAgentSetup). The row holds the action and an identifier only — a
// repo, target key, rule key or project name — never a request body value
// or a secret.

import { db } from './db.js'
import { notifyChange } from './store.js'

// The setup writes a token may make on an agent-controlled project. None of
// them writes project_member: who may use a project stays the owner's.
export const AGENT_SETUP_ACTIONS = Object.freeze([
  'repo_checks',
  'project_rules',
  'repo_rules',
  'deploy_target_create',
  'deploy_target_update',
  'step_provider',
  'repo_connect',
  'webhook_check',
  'webhook_fix',
])

const selectMarker = db.prepare('SELECT agent_control FROM project WHERE id = ?')
const selectRepoProject = db.prepare('SELECT project_id FROM project_repo WHERE repo = ?')
const updateMarker = db.prepare('UPDATE project SET agent_control = ? WHERE id = ?')
const insertEvent = db.prepare('INSERT INTO project_event (project_id, kind, old_value, new_value, who) VALUES (?, ?, ?, ?, ?)')

// A fresh read on every call — the one check every agent setup write makes.
export function isAgentControlOn(projectId) {
  if (projectId == null) return false
  return selectMarker.get(projectId)?.agent_control === 1
}

// The ONLY writer of project.agent_control; its one caller is the PIN-gated
// toggle route in app.js. The flag and its project_event row land in one
// transaction, and a same-value write records nothing.
export function setAgentControl(projectId, enabled, who) {
  const value = enabled ? 1 : 0
  const result = db.transaction(() => {
    const row = selectMarker.get(projectId)
    if (!row) return { error: 'not_found' }
    if (row.agent_control === value) return { ok: true, old: !!value, new: !!value, unchanged: true }
    updateMarker.run(value, projectId)
    insertEvent.run(projectId, 'agent_control', String(row.agent_control), String(value), who)
    return { ok: true, old: !!row.agent_control, new: !!value }
  })()
  if (result.ok && !result.unchanged) notifyChange()
  return result
}

// One activity entry for one successful agent setup write.
export function recordAgentSetup(projectId, action, target, who) {
  if (!AGENT_SETUP_ACTIONS.includes(action)) throw new Error(`unknown agent setup action: ${action}`)
  insertEvent.run(projectId, 'agent_setup', null, JSON.stringify({ action, target: String(target) }), who)
}

// The project a connected repo belongs to, else null — for the deploy-target
// writes, which carry no project in their URL.
export function projectOfRepo(repo) {
  if (typeof repo !== 'string') return null
  return selectRepoProject.get(repo)?.project_id ?? null
}
