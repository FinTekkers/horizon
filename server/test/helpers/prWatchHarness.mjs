// HZ-1048: shared fixture for the PR watcher tests (github-pr-reviews,
// github-pr-merged-any-step, pr-conflict-event). Each test file is its own
// process, so setupPrWatch() sets the env, then imports the real modules
// against a throwaway DB — the real signed webhook route, the real poll tick
// (github.pollOnce) and the real store. Only GitHub is faked, through one
// globalThis.fetch:
//   - gh.reviews: PR number → its review list (GET /pulls/:n/reviews)
//   - gh.closed: the repo's recently closed PRs (GET /pulls?state=closed…)
//   - gh.prs: PR number → { state, merged, mergeable } (GET /pulls/:n)
//   - gh.fail: a path regex → a status (or 'throw') every matching read gets
// Every answer carries an ETag hashed from its body; a request whose
// If-None-Match equals it gets a 304, as GitHub does. Every request is
// recorded in gh.calls with its If-None-Match, so a test can count reads.

import crypto from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

export const WEBHOOK_SECRET = 'whsec-SENTINEL-hz1048'
export const TOKEN = 'ghp-SENTINEL-hz1048-token'
export const REPO = 'acme/pr-watch'

export async function setupPrWatch(name) {
  process.env.HORIZON_DB = join(mkdtempSync(join(tmpdir(), `horizon-${name}-`)), 'test.db')
  process.env.GITHUB_TOKEN = TOKEN
  process.env.GITHUB_WEBHOOK_SECRET = WEBHOOK_SECRET
  for (const key of ['FARM_HOME', 'FARM_URL', 'HORIZON_REPO', 'AUTO_RESOLVE_ON_MAIN']) delete process.env[key]

  const { db } = await import('../../src/db.js')
  const { buildApp } = await import('../../src/app.js')
  const lifecycle = await import('../../../domain/js/lifecycle.js')
  const config = await import('../../src/config.js')
  const store = await import('../../src/store.js')
  const auth = await import('../../src/auth.js')
  const settings = await import('../../src/settings.js')
  const github = await import('../../src/github.js')
  const { loginFixtureUser } = await import('./session.mjs')

  store.purgeDemoItems()
  const projects = {}
  for (const mode of ['on', 'off']) {
    const { id } = store.createProject(`${name} autopilot ${mode}`)
    db.prepare('UPDATE project SET autopilot = ? WHERE id = ?').run(mode, id)
    projects[mode] = id
  }
  // The repo is connected to the 'on' project; items of either project use it.
  assert.ok(store.addRepoToProject(projects.on, REPO).ok)

  const gh = { reviews: new Map(), closed: [], prs: new Map(), fail: [], calls: [] }
  const etagOf = (body) => `W/"${crypto.createHash('sha1').update(JSON.stringify(body)).digest('hex')}"`
  const answer = (body, ifNoneMatch) => {
    const etag = etagOf(body)
    if (ifNoneMatch === etag) return new Response(null, { status: 304, headers: { etag } })
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', etag } })
  }

  globalThis.fetch = async (url, opts = {}) => {
    const path = String(url).replace('https://api.github.com', '')
    const headers = new Headers(opts.headers || {})
    const ifNoneMatch = headers.get('if-none-match')
    const method = opts.method || 'GET'
    gh.calls.push({ method, path, ifNoneMatch, auth: headers.get('authorization') })
    if (method !== 'GET') return new Response('{}', { status: 403 })
    const failing = gh.fail.find((f) => f.re.test(path))
    if (failing) {
      if (failing.status === 'throw') throw new TypeError('fetch failed')
      return new Response(JSON.stringify({ message: 'nope' }), { status: failing.status })
    }
    let m = path.match(/^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/reviews\?per_page=100$/)
    if (m) return answer(gh.reviews.get(Number(m[1])) ?? [], ifNoneMatch)
    if (/^\/repos\/[^/]+\/[^/]+\/pulls\?state=closed&sort=updated&direction=desc&per_page=50$/.test(path)) return answer(gh.closed, ifNoneMatch)
    m = path.match(/^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/)
    if (m) {
      const n = Number(m[1])
      return answer({ number: n, state: 'open', merged: false, mergeable: true, ...gh.prs.get(n) }, ifNoneMatch)
    }
    m = path.match(/^\/repos\/([^/]+\/[^/]+)$/)
    if (m) return answer({ full_name: m[1], default_branch: 'main' })
    if (/\/git\/ref\/heads%2Fmain$/.test(path)) return answer({ object: { sha: 'a'.repeat(40) } })
    if (/\/issues\?|\/issues\/comments\?/.test(path)) return answer([], ifNoneMatch)
    return new Response('{}', { status: 404 })
  }

  const lines = []
  const record = (m) => lines.push(String(m))
  const log = { info: record, warn: record, error: record }

  const app = buildApp({ logger: false })
  // The route's own request.log: its warn lines land in `lines` too.
  app.addHook('onRequest', async (request) => {
    request.log = { ...log, child: () => request.log, debug() {}, trace() {}, fatal: record }
  })
  const { cookie } = loginFixtureUser(auth, config)

  const sign = (body) => 'sha256=' + crypto.createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex')
  function webhook(event, payload, { signature } = {}) {
    const body = JSON.stringify({ repository: { full_name: REPO }, ...payload })
    const headers = { 'content-type': 'application/json', 'x-github-event': event }
    const sig = signature === undefined ? sign(body) : signature
    if (sig !== null) headers['x-hub-signature-256'] = sig
    return app.inject({ method: 'POST', url: '/api/webhooks/github', headers, payload: body })
  }
  const reviewWebhook = (pr, action = 'submitted', review = {}, opts) =>
    webhook('pull_request_review', { action, review, pull_request: { number: pr } }, opts)
  const mergeWebhook = (pr) =>
    webhook('pull_request', { action: 'closed', pull_request: { number: pr, merged: true, state: 'closed', base: { ref: 'main' } } })

  const insertStmt = db.prepare(
    `INSERT INTO work_item (id, title, priority, cursor, repo, pr, pr_mergeable, abandoned_at, autopilot_off, project_id)
     VALUES (@id, @id, 'Medium', @cursor, @repo, @pr, @mergeable, @abandonedAt, @autopilotOff, @projectId)`,
  )
  function insertItem(id, { cursor = lifecycle.REVIEW_STEP_INDEX, pr = null, mergeable = null, abandoned = false, autopilot = 'on', autopilotOff = false } = {}) {
    insertStmt.run({ id, cursor, repo: REPO, pr, mergeable, abandonedAt: abandoned ? '2026-12-01T00:00:00Z' : null, autopilotOff: autopilotOff ? 1 : 0, projectId: projects[autopilot] })
  }

  const events = (id) => db.prepare('SELECT who, text FROM event WHERE item_id = ? ORDER BY id').all(id)
  const githubEvents = (id) => events(id).filter((e) => e.who === 'GitHub').map((e) => e.text)
  const row = (id) => db.prepare('SELECT * FROM work_item WHERE id = ?').get(id)
  const pollTick = () => github.pollOnce(log)
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
  }
  // The item as the board and item page read it (there is no single-item GET).
  const apiItem = async (id) => {
    const res = await app.inject({ method: 'GET', url: '/api/items', headers: { cookie } })
    assert.equal(res.statusCode, 200, res.body)
    return res.json().items.find((i) => i.id === id)
  }
  // A GitHub review as the list endpoint returns it.
  let reviewSeq = 9000
  const review = (login, state, submittedAt, over = {}) => ({
    id: ++reviewSeq,
    user: { login, type: 'User' },
    state,
    submitted_at: submittedAt,
    ...over,
  })

  // GitHub's PRs and reviews stay as they are: every poll re-reads the items
  // of earlier tests too, and must keep finding what those tests set.
  function reset() {
    gh.fail = []
    gh.calls.length = 0
    lines.length = 0
  }

  return {
    db,
    lifecycle,
    store,
    settings,
    github,
    app,
    gh,
    lines,
    log,
    projects,
    cookie,
    webhook,
    reviewWebhook,
    mergeWebhook,
    insertItem,
    events,
    githubEvents,
    row,
    pollTick,
    settle,
    apiItem,
    review,
    reset,
  }
}
