// HZ-993 metric lines 1, 3, 4 and 5, end to end, on the Agent screen at
// /projects/<id>/agent.
//   1  A cold deep link (and a reload) shows that project as a fixed label and
//      no project switcher, at desktop and phone width; another project's URL
//      shows that project; each shows only its own Plans.
//   3  Create Plan from the conversation: the prompts answered by label, the
//      gate PIN entered if asked, then the new Plan at revision 1 in the Plan
//      pane, which survives a reload and reaches its first gate.
//   4  File items… files 2 of 3 drafts through the PIN sheet (2 filed, 1
//      held, after a reload); Apply change set… applies a set the same way
//      (revision 2 after a reload). A wrong PIN in either writes nothing and
//      leaves the sheet open; the right PIN then goes through.
//   5  At phone width, the bottom nav's Agent tab opens the screen of the
//      project the board is filtered to (with All projects, the active one),
//      with Conversation and Plan tabs; File items… opens a bottom sheet with
//      the Gate PIN field.
//
// Fixtures are written straight to the DB at gates, as 83-plan-file-some and
// 82-change-set-approval write theirs: the filing Plan has no repo of its own,
// so filing takes the local path, and the change set's items sit on an sl
// repo, so no GitHub call can happen. Create Plan runs in the `Unlinked items`
// project, where the e2e server (no GitHub token) files a local Plan. The
// spec sets its own gate PIN: earlier specs rotate the shared one, and a wrong
// PIN locks the shared session, which afterAll verifies again.

import { test, expect, answerPinDialog, verifySharedSession } from '../fixtures/test-base.js'
import { openDb, insertItem, insertProject, insertProjectRepo, insertSpawn, setGatePinDirect } from '../fixtures/seed.js'
import { APPROVE_FILE_GATE_INDEX, firstStepIndex, stepIndexOf } from '../../domain/js/lifecycle.js'
import { filedText } from '../../domain/js/planDraft.js'

const DB_PATH = process.env.HORIZON_E2E_DB
const ADMIN_EMAIL = 'admin@example.com'
const GATE_PIN = '993418'
const WRONG_PIN = '000001'
const FIRST_GATE = stepIndexOf('plan.approve-prioritize')
const PHONE = { width: 375, height: 667 }
const DESKTOP = { width: 1024, height: 640 }

const ALPHA = 'E2E Agent Alpha'
const BRAVO = 'E2E Agent Bravo'
const CHARLIE = 'E2E Agent Charlie'
const ALPHA_REPO = 'e2e-agent/alpha'
const BRAVO_REPO = 'e2e-agent/bravo'
const CHARLIE_REPO = 'e2e-agent-co/charlie'
const ALPHA_PLAN = 'EAA-10'
const FILE_PLAN = 'EAA-20'
const BRAVO_PLAN = 'EAB-10'
const SET_PLAN = 'EAC-10'
const MEMBERS = ['EAC-11', 'EAC-12', 'EAC-13']
const DRAFT_TITLES = ['Settlement export endpoint', 'Nightly reconciliation job', 'Settlement report page']

const three = (title) => [`${title} one.`, `${title} two.`, `${title} three.`]
const draft = (n, title, repo, overrides = {}) => ({
  id: `#${n}`,
  repo,
  title,
  outcome: `${title}: true once it ships.`,
  metric: three(title),
  guardrails: three(`${title} rule`),
  depends_on: [],
  must_also_cover: [],
  ...overrides,
})
const doc = (items) => JSON.stringify({ items, shared_guardrails: [], open_questions: [] })

const ids = {}
const fromDb = (read) => {
  const db = openDb(DB_PATH)
  try {
    return read(db)
  } finally {
    db.close()
  }
}

test.describe.configure({ mode: 'serial' })

test.beforeAll(() => {
  const db = openDb(DB_PATH)
  try {
    setGatePinDirect(db, ADMIN_EMAIL, GATE_PIN)
    ids.unlinked = db.prepare("SELECT id FROM project WHERE name = 'Unlinked items'").get().id
    // beforeAll re-runs in a fresh worker after a failed test; seed once.
    const seeded = db.prepare('SELECT id, name FROM project WHERE name IN (?, ?, ?)').all(ALPHA, BRAVO, CHARLIE)
    if (seeded.length === 3) {
      for (const p of seeded) ids[p.name] = p.id
      return
    }
    ids[ALPHA] = insertProject(db, { name: ALPHA })
    insertProjectRepo(db, { projectId: ids[ALPHA], repo: ALPHA_REPO, prefix: 'EAA' })
    ids[BRAVO] = insertProject(db, { name: BRAVO })
    insertProjectRepo(db, { projectId: ids[BRAVO], repo: BRAVO_REPO, prefix: 'EAB' })
    ids[CHARLIE] = insertProject(db, { name: CHARLIE })
    insertProjectRepo(db, { projectId: ids[CHARLIE], repo: CHARLIE_REPO, prefix: 'EAC' })
    db.prepare("UPDATE project_repo SET backend = 'sl' WHERE repo = ?").run(CHARLIE_REPO)

    insertItem(db, { id: ALPHA_PLAN, title: 'Alpha roadmap Plan', kind: 'plan', cursor: FIRST_GATE, project_id: ids[ALPHA] })
    insertItem(db, { id: BRAVO_PLAN, title: 'Bravo roadmap Plan', kind: 'plan', cursor: FIRST_GATE, project_id: ids[BRAVO] })
    insertItem(db, { id: FILE_PLAN, title: 'Alpha filing Plan', kind: 'plan', cursor: APPROVE_FILE_GATE_INDEX, project_id: ids[ALPHA] })
    db.prepare("INSERT INTO plan_draft (item_id, version, doc_json, source, created_by) VALUES (?, 1, ?, 'agent', 'PM')").run(
      FILE_PLAN,
      doc(DRAFT_TITLES.map((title, i) => draft(i + 1, title, ALPHA_REPO))),
    )

    // The change set's Plan: three filed items on an sl repo, drafts that
    // revise two of them, and revision 1 recorded before the drafts.
    insertItem(db, { id: SET_PLAN, title: 'Charlie change-set Plan', kind: 'plan', cursor: FIRST_GATE, paused: 1, project_id: ids[CHARLIE], desc: 'Charlie outcome.', metric: '1. A metric.', guardrails: '- A rule.' })
    const drafts = DRAFT_TITLES.map((title, i) => draft(i + 1, title, CHARLIE_REPO))
    MEMBERS.forEach((key, i) => {
      const text = filedText(drafts[i], [], SET_PLAN)
      // An sl item's backend is set on insert and never changes, so not insertItem.
      db.prepare(
        `INSERT INTO work_item (id, title, priority, desc, metric, guardrails, cursor, repo, paused, project_id, kind, backend)
         VALUES (?, ?, 'Medium', ?, ?, ?, ?, ?, 1, ?, 'change', 'sl')`,
      ).run(key, drafts[i].title, text.outcome, text.metric, text.guardrails, firstStepIndex('change'), CHARLIE_REPO, ids[CHARLIE])
      insertSpawn(db, { parentId: SET_PLAN, childId: key, requestKey: 'plan:file', seq: i + 1 })
    })
    db.prepare("INSERT INTO plan_draft (item_id, version, doc_json, source, created_by) VALUES (?, 1, ?, 'agent', 'PM')").run(
      SET_PLAN,
      doc([
        { ...drafts[0], revises: MEMBERS[0] },
        { ...drafts[1], revises: MEMBERS[1], outcome: 'Nightly reconciliation job: runs at 02:00.' },
        { ...drafts[2], revises: MEMBERS[2], metric: [...three(DRAFT_TITLES[2]).slice(0, 2), 'Settlement report page: loads in a second.'] },
      ]),
    )
    db.prepare(
      `INSERT INTO plan_revision (item_id, revision, outcome, changes_json, metric, guardrails, diff_json, created_by)
       VALUES (?, 1, 'Charlie outcome.', '[]', '1. A metric.', '- A rule.', '{}', 'Admin')`,
    ).run(SET_PLAN)
  } finally {
    db.close()
  }
})

// A connected repo left behind is polled for the rest of the suite.
test.afterAll(async () => {
  fromDb((db) => db.prepare('DELETE FROM project_repo WHERE repo IN (?, ?, ?)').run(ALPHA_REPO, BRAVO_REPO, CHARLIE_REPO))
  await verifySharedSession(GATE_PIN)
})

const agentPath = (name, query = '') => `/projects/${ids[name]}/agent${query}`
const lockedLabel = (page, name) => page.getByRole('note', { name: `Project: ${name}` })
const projectFilter = (page) => page.getByRole('button', { name: /^Project filter/ })
const pane = (page) => page.getByRole('complementary', { name: 'Plan' })
const paneRow = (page, title) => pane(page).getByRole('listitem').filter({ hasText: title })

// The PIN dialog opens only while the session is not PIN-verified.
async function answerPinIfAsked(page, settled) {
  const pin = page.getByRole('dialog', { name: 'Enter your gate PIN' })
  await expect(pin.or(settled).first()).toBeVisible({ timeout: 15_000 })
  if (await pin.isVisible()) await answerPinDialog(page, GATE_PIN)
}

test('metric 1: a cold deep link shows its project as a fixed label and no switcher, after a reload and at phone width; another project’s URL shows that project; each shows only its own Plans', async ({ page }) => {
  for (const size of [DESKTOP, PHONE]) {
    await page.setViewportSize(size)
    await page.goto(agentPath(ALPHA))
    await expect(lockedLabel(page, ALPHA)).toBeVisible({ timeout: 10_000 })
    await expect(projectFilter(page)).toHaveCount(0)
    await page.reload()
    await expect(lockedLabel(page, ALPHA)).toBeVisible({ timeout: 10_000 })
    await expect(projectFilter(page)).toHaveCount(0)
  }
  await page.setViewportSize(DESKTOP)
  await page.goto(agentPath(BRAVO))
  await expect(lockedLabel(page, BRAVO)).toBeVisible({ timeout: 10_000 })
  await expect(lockedLabel(page, ALPHA)).toHaveCount(0)
  await expect(projectFilter(page)).toHaveCount(0)

  // Each project's URL shows its own Plan, and never the other's.
  await page.goto(agentPath(ALPHA, `?plan=${ALPHA_PLAN}`))
  await expect(pane(page).getByText('Alpha roadmap Plan')).toBeVisible({ timeout: 10_000 })
  await page.goto(agentPath(ALPHA, `?plan=${BRAVO_PLAN}`))
  await expect(pane(page).getByText(`${BRAVO_PLAN} is not a Plan of ${ALPHA}.`)).toBeVisible({ timeout: 10_000 })
  await expect(page.getByText('Bravo roadmap Plan')).toHaveCount(0)
  await page.goto(agentPath(BRAVO, `?plan=${BRAVO_PLAN}`))
  await expect(pane(page).getByText('Bravo roadmap Plan')).toBeVisible({ timeout: 10_000 })
  await page.goto(agentPath(BRAVO, `?plan=${ALPHA_PLAN}`))
  await expect(pane(page).getByText(`${ALPHA_PLAN} is not a Plan of ${BRAVO}.`)).toBeVisible({ timeout: 10_000 })
  await expect(page.getByText('Alpha roadmap Plan')).toHaveCount(0)
})

// HZ-1060 metric 2: the e2e server has no farm (FARM_URL is empty), so the
// relay is stubbed. The stub stands in for Horizon's stored thread (HZ-1061):
// it holds two settled turns, and a reset it accepts is stored with the
// thread, so the reload reads the marker back as the server would send it.
test('HZ-1060 metric 2: New conversation puts a marker after the earlier turns, which stay, and both survive a reload in order', async ({ page }) => {
  const earlier = [
    { turnId: 't_e2e001', text: 'Which Alpha items are held?' },
    { turnId: 't_e2e002', text: 'Send EAA-10 back with a note.' },
  ]
  const stored = {
    projectId: ids[ALPHA],
    channel: 'web',
    limit: 200,
    turns: earlier.map((e) => ({ ...e, status: 'done', reply: `Reply to ${e.turnId}.`, notes: [], changeSetId: null, error: null, at: '2026-12-18 10:00:00' })),
    resets: [],
  }
  await page.route('**/api/project-agents/*/history*', (route) => route.fulfill({ json: stored }))
  const resets = []
  await page.route('**/api/project-agents/*/conversations', (route) => {
    resets.push([route.request().method(), new URL(route.request().url()).pathname])
    stored.resets.push({ afterTurnId: 't_e2e002', at: '2026-12-18 10:05:00' })
    return route.fulfill({ json: { projectId: ids[ALPHA], resetAt: 1766052300 } })
  })

  await page.goto(agentPath(ALPHA))
  await expect(page.getByText('Reply to t_e2e002.')).toBeVisible({ timeout: 10_000 })
  await page.getByRole('button', { name: 'New conversation' }).click()
  await page.getByRole('dialog', { name: 'Start a new conversation?' }).getByRole('button', { name: 'Start new conversation' }).click()

  const marker = page.getByRole('separator').filter({ hasText: 'New conversation' })
  const inOrder = async () => {
    await expect(marker).toBeVisible({ timeout: 10_000 })
    for (const e of earlier) await expect(page.getByText(e.text)).toBeVisible()
    const thread = await page.locator('.agent__thread').innerText()
    const at = [...earlier.map((e) => thread.indexOf(e.text)), thread.indexOf('New conversation')]
    expect(at.every((n) => n >= 0)).toBe(true)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
  }
  await inOrder()
  expect(resets).toEqual([['POST', `/api/project-agents/${ids[ALPHA]}/conversations`]])

  await page.reload()
  await inOrder()
  expect(resets).toHaveLength(1)
})

test('metric 3: Create Plan from the conversation stores the Plan at revision 1; the pane shows it after a reload, at its first gate', async ({ page }) => {
  test.setTimeout(60_000)
  const title = `E2E agent Plan ${Date.now()}`
  await page.goto(`/projects/${ids.unlinked}/agent`)
  await page.getByRole('button', { name: 'Draft a Plan' }).click()
  const card = page.getByRole('region', { name: 'Proposed Plan' })
  await card.getByLabel('Title').fill(title)
  await card.getByLabel('Outcome').fill('Shoppers check out on one page, from the Agent screen.')
  await card.getByLabel('Success metric').fill('1. A shopper checks out on one page.')
  await card.getByLabel('Guardrails').fill('- The payment step does not change.')
  await expect(pane(page).getByText(title)).toBeVisible()
  await expect(pane(page).getByText('Not saved')).toBeVisible()
  await card.getByRole('button', { name: 'Create Plan' }).click()

  const created = page.getByRole('status').filter({ hasText: /^Created as LOC-\d+ · revision 1$/ })
  await answerPinIfAsked(page, created)
  await expect(created).toBeVisible({ timeout: 15_000 })
  const id = (await created.textContent()).match(/LOC-\d+/)[0]
  expect(fromDb((db) => db.prepare('SELECT revision FROM plan_revision WHERE item_id = ?').all(id).map((r) => r.revision))).toEqual([1])
  expect(fromDb((db) => db.prepare('SELECT kind FROM work_item WHERE id = ?').get(id).kind)).toBe('plan')

  await expect(page).toHaveURL(new RegExp(`[?&]plan=${id}`))
  await expect(pane(page).getByText(title)).toBeVisible({ timeout: 10_000 })
  await expect(pane(page).getByText('Revision 1', { exact: true })).toBeVisible()
  await expect(pane(page).getByText('Gate 1 of 4 · Approve & prioritize')).toBeVisible({ timeout: 20_000 })

  await page.reload()
  await expect(pane(page).getByText(id, { exact: true })).toBeVisible({ timeout: 10_000 })
  await expect(pane(page).getByText('Revision 1', { exact: true })).toBeVisible()
  await expect(pane(page).getByText('Gate 1 of 4 · Approve & prioritize')).toBeVisible()
  // HZ-1061: the thread is the stored turns only. The "Created as" card was
  // kept in this tab's sessionStorage and is not stored, so after a reload
  // the Plan pane above is where the created Plan shows, and no thread key is
  // left in sessionStorage.
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter((k) => k.startsWith('horizon.agent.')))).toEqual([])
})

// HZ-1057 metric 4: the e2e server has no farmd (FARM_URL is empty), so the
// conversation routes are stubbed: the first message's turn fails no_reply,
// and Retry's turn stays pending. The history stub stands in for Horizon's
// stored thread (HZ-1061), holding each sent turn as the server would, with
// its errorCode. Every request is recorded.
test('HZ-1057 metric 4: one Retry click on a No reply turn sends the same text as one new turn and calls no action route; both turns remain after a reload', async ({ page }) => {
  const TEXT = `Why did the check fail? ${Date.now()}`
  const FAILED = 't_e2efail01'
  const RETRIED = 't_e2eretry1'
  const sent = []
  const nonGets = []
  const turnOf = (turnId) => {
    const base = { turnId, projectId: ids[ALPHA], reply: null, notes: [], changeSetId: null }
    return turnId === FAILED
      ? { ...base, status: 'failed', error: 'no reply within 600 s; nothing was changed', errorCode: 'no_reply' }
      : { ...base, status: 'pending', error: null, errorCode: null }
  }
  await page.route('**/api/project-agents/*/history*', (route) =>
    route.fulfill({
      json: {
        projectId: ids[ALPHA],
        channel: 'web',
        limit: 200,
        turns: sent.map(({ text }, i) => ({ ...turnOf(i === 0 ? FAILED : RETRIED), text, at: '2026-12-20 10:00:00' })),
        resets: [],
      },
    }),
  )
  page.on('request', (req) => {
    if (req.method() !== 'GET') nonGets.push(`${req.method()} ${new URL(req.url()).pathname}`)
  })
  await page.route(
    (url) => /\/api\/project-agents\/\d+\/messages$/.test(url.pathname),
    (route) => {
      sent.push(route.request().postDataJSON())
      const turnId = sent.length === 1 ? FAILED : RETRIED
      return route.fulfill({ status: 202, json: { turnId, projectId: ids[ALPHA], status: 'pending' } })
    },
  )
  await page.route(
    (url) => /\/api\/project-agents\/\d+\/messages\/t_[a-z0-9]+$/.test(url.pathname),
    (route) => route.fulfill({ status: 200, json: turnOf(new URL(route.request().url()).pathname.split('/').pop()) }),
  )

  await page.setViewportSize(DESKTOP)
  await page.goto(agentPath(ALPHA))
  await page.getByRole('textbox', { name: 'Message the agent' }).fill(TEXT)
  await page.getByRole('button', { name: 'Send' }).click()

  const failure = page.getByRole('alert').filter({ hasText: 'No reply after 10 minutes' })
  await expect(failure).toBeVisible({ timeout: 10_000 })
  await expect(failure.getByText('no_reply', { exact: true })).toBeVisible()
  await failure.getByRole('button', { name: 'Retry' }).click()

  await expect(failure.getByText('Retried below')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0)
  await expect(page.getByText(TEXT, { exact: true })).toHaveCount(2)
  await expect.poll(() => sent).toEqual([{ text: TEXT }, { text: TEXT }])
  await expect(page.getByLabel('The agent is replying')).toHaveCount(1)

  await page.reload()
  await expect(page.getByText(TEXT, { exact: true })).toHaveCount(2, { timeout: 10_000 })
  await expect(failure).toBeVisible({ timeout: 10_000 })
  await expect(failure.getByText('Retried below')).toBeVisible()
  await expect(page.getByLabel('The agent is replying')).toHaveCount(1)

  // Exactly the two sends; never a plan, apply, approve, change-set, priority or feedback call.
  expect(sent).toHaveLength(2)
  expect(nonGets.filter((r) => /\/messages$/.test(r))).toHaveLength(2)
  expect(nonGets.filter((r) => /plan|apply|approve|change-set|priority|feedback|gates/.test(r))).toEqual([])
})

test('metric 5: at phone width the bottom nav’s Agent tab opens the filtered project, with Conversation and Plan tabs, and File items opens a bottom sheet with the PIN field', async ({ page }) => {
  await page.setViewportSize(PHONE)
  await page.goto('/')
  await page.evaluate((id) => localStorage.setItem('horizon.projectFilter', String(id)), ids[ALPHA])
  await page.reload()
  const nav = page.getByRole('navigation', { name: 'Primary' })
  await nav.getByRole('button', { name: 'Agent' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${ids[ALPHA]}/agent$`))
  await expect(nav.getByRole('button', { name: 'Agent' })).toHaveAttribute('aria-current', 'page')
  await expect(lockedLabel(page, ALPHA)).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Conversation' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('tab', { name: /^Plan/ })).toBeVisible()

  await page.goto(agentPath(ALPHA, `?plan=${FILE_PLAN}`))
  await page.getByRole('tab', { name: /^Plan/ }).click()
  await expect(page.getByRole('tab', { name: /^Plan/ })).toHaveAttribute('aria-selected', 'true')
  await pane(page).getByRole('button', { name: 'File items…' }).click()
  const sheet = page.locator('.composer--sheet')
  await expect(sheet).toBeVisible()
  await expect(sheet.getByRole('dialog', { name: `File items from ${FILE_PLAN}` })).toBeVisible()
  await expect(sheet.getByLabel('Gate PIN')).toBeVisible()
  await sheet.getByRole('button', { name: 'Cancel' }).click()
  await expect(sheet).toHaveCount(0)

  // With All projects, Agent opens the active project (else the first enabled one).
  await page.evaluate(() => localStorage.setItem('horizon.projectFilter', 'all'))
  await page.goto('/')
  const expected = fromDb((db) => {
    const enabled = db.prepare("SELECT id FROM project WHERE enabled = 1 AND name != 'Unlinked items' ORDER BY name").all().map((r) => r.id)
    const active = Number(db.prepare("SELECT value FROM setting WHERE key = 'active_project_id'").get()?.value)
    return enabled.includes(active) ? active : enabled[0]
  })
  await page.getByRole('navigation', { name: 'Primary' }).getByRole('button', { name: 'Agent' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${expected}/agent$`))
})

test('metric 4: File items files 2 of 3 drafts through the PIN sheet — a wrong PIN files nothing, the right one files 2 and holds 1, after a reload', async ({ page }) => {
  test.setTimeout(60_000)
  const writes = () =>
    fromDb((db) => ({
      spawns: db.prepare('SELECT COUNT(*) AS n FROM item_spawn WHERE parent_id = ?').get(FILE_PLAN).n,
      holds: db.prepare('SELECT COUNT(*) AS n FROM plan_hold WHERE plan_id = ?').get(FILE_PLAN).n,
      drafts: db.prepare('SELECT COUNT(*) AS n FROM plan_draft WHERE item_id = ?').get(FILE_PLAN).n,
      revisions: db.prepare('SELECT COUNT(*) AS n FROM plan_revision WHERE item_id = ?').get(FILE_PLAN).n,
      cursor: db.prepare('SELECT cursor FROM work_item WHERE id = ?').get(FILE_PLAN).cursor,
    }))
  const before = writes()
  await page.goto(agentPath(ALPHA, `?plan=${FILE_PLAN}`))
  await expect(pane(page).getByText('3 held · 0 filed')).toBeVisible({ timeout: 10_000 })
  await pane(page).getByRole('button', { name: 'File items…' }).click()
  const sheet = page.getByRole('dialog', { name: `File items from ${FILE_PLAN}` })
  await sheet.getByRole('checkbox', { name: 'File #3' }).uncheck()
  await expect(sheet.getByText('Items · 2 of 3')).toBeVisible()

  await sheet.getByLabel('Gate PIN').fill(WRONG_PIN)
  await sheet.getByRole('button', { name: 'File 2 items' }).click()
  await expect(sheet.getByRole('alert')).toHaveText('That PIN did not match. Nothing was filed.')
  await expect(sheet).toBeVisible()
  await expect(sheet.getByRole('checkbox', { name: 'File #3' })).not.toBeChecked()
  expect(writes()).toEqual(before)

  await sheet.getByLabel('Gate PIN').fill(GATE_PIN)
  await sheet.getByRole('button', { name: 'File 2 items' }).click()
  await expect(sheet).toBeHidden()
  await expect(pane(page).getByText('1 held · 2 filed')).toBeVisible({ timeout: 20_000 })

  await page.reload()
  await expect(pane(page).getByText('1 held · 2 filed')).toBeVisible({ timeout: 10_000 })
  for (const title of DRAFT_TITLES.slice(0, 2)) await expect(paneRow(page, title).getByText('Filed', { exact: true })).toBeVisible()
  await expect(paneRow(page, DRAFT_TITLES[2]).getByText('Held', { exact: true })).toBeVisible()
  expect(fromDb((db) => db.prepare("SELECT COUNT(*) AS n FROM item_spawn WHERE parent_id = ? AND status = 'filed'").get(FILE_PLAN).n)).toBe(2)
})

test('metric 4: Apply change set applies through the PIN sheet — a wrong PIN approves nothing, the right one applies, and the Plan reads revision 2 after a reload', async ({ page }) => {
  test.setTimeout(60_000)
  const recorded = await page.request.post(`/api/items/${SET_PLAN}/plan-revisions`, { data: {}, headers: { 'x-human-key': GATE_PIN } })
  expect(recorded.ok(), await recorded.text()).toBe(true)
  const writes = () =>
    fromDb((db) => ({
      approvals: db.prepare('SELECT COUNT(*) AS n FROM change_set_approval WHERE plan_id = ?').get(SET_PLAN).n,
      steps: db.prepare('SELECT COUNT(*) AS n FROM change_set_apply_step WHERE plan_id = ?').get(SET_PLAN).n,
      spawns: db.prepare('SELECT COUNT(*) AS n FROM item_spawn WHERE parent_id = ?').get(SET_PLAN).n,
      revisions: db.prepare('SELECT COUNT(*) AS n FROM plan_revision WHERE item_id = ?').get(SET_PLAN).n,
      members: db.prepare(`SELECT desc, metric FROM work_item WHERE id IN (${MEMBERS.map(() => '?').join(', ')}) ORDER BY id`).all(...MEMBERS),
    }))

  await page.goto(agentPath(CHARLIE, `?plan=${SET_PLAN}`))
  const card = page.getByRole('region', { name: 'Change set' })
  await expect(card).toContainText(`Change set · ${SET_PLAN} revision 2`, { timeout: 10_000 })
  await expect(pane(page).getByText('2 proposed changes')).toBeVisible()
  const before = writes()
  await card.getByRole('button', { name: 'Apply change set…' }).click()
  const dialog = page.getByRole('dialog', { name: 'Approve change set' })
  await expect(dialog.getByRole('list', { name: 'Changes' }).getByRole('listitem')).toHaveCount(2)

  await dialog.getByLabel('Gate PIN').fill(WRONG_PIN)
  await dialog.getByRole('button', { name: 'Apply 2 changes' }).click()
  await expect(dialog.getByRole('alert')).toHaveText('PIN incorrect. Nothing was approved.')
  await expect(dialog).toBeVisible()
  expect(writes()).toEqual(before)

  await dialog.getByLabel('Gate PIN').fill(GATE_PIN)
  await dialog.getByRole('button', { name: 'Apply 2 changes' }).click()
  await expect(dialog).toBeHidden({ timeout: 15_000 })
  await expect(card).toHaveCount(0, { timeout: 10_000 })

  await page.reload()
  await expect(pane(page).getByText('Revision 2', { exact: true })).toBeVisible({ timeout: 10_000 })
  await expect(pane(page).getByText('2 proposed changes')).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Change set' })).toHaveCount(0)
  for (const title of DRAFT_TITLES) await expect(paneRow(page, title).getByText('No change')).toBeVisible()
  expect(fromDb((db) => db.prepare('SELECT desc FROM work_item WHERE id = ?').get(MEMBERS[1]).desc)).toContain('runs at 02:00')
})
