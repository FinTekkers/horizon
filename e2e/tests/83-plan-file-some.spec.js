// HZ-991 metric lines 1-3, end to end. A Plan at Approve & file has four
// drafts in its own repo and one in another project's repo. The owner unticks
// two drafts, approves "Approve & file 2" with one PIN, and exactly the two
// chosen drafts file; the other two read `held`, and the other project's draft
// reads `held · <project>` — it could never be ticked. Each survives a reload,
// and the Plan's item list shows the held drafts with their titles. "File
// held" then files one held draft; a repeat of the same request files nothing
// new (one item_spawn row). "Hand off" offers the other project's draft to
// that project, and no item is ever created in its repo.
//
// The fixture is seeded at the gate with its draft, as 48-plan-items-table
// does: the e2e server has no GitHub token and the Plan has no repo of its
// own, so filing takes the local path. The tests run in order on one Plan.
// The spec sets its own gate PIN: earlier specs rotate the shared one.

import { test, expect, answerPinDialog } from '../fixtures/test-base.js'
import { openDb, insertItem, insertProject, insertProjectRepo, setGatePinDirect } from '../fixtures/seed.js'
import { APPROVE_FILE_GATE_INDEX } from '../../domain/js/lifecycle.js'

const DB_PATH = process.env.HORIZON_E2E_DB
const ID = 'PL-E2E-HOLD'
const REPO = 'e2e/file-some'
const FX_REPO = 'e2e/fx-rates'
const MARKET = 'E2E Market Data'
const ADMIN_EMAIL = 'admin@example.com'
const GATE_PIN = '991417'

const lines = (prefix) => [1, 2, 3].map((n) => `${prefix} ${n}.`)
const draft = (id, title, dependsOn, repo = REPO) => ({
  id,
  repo,
  title,
  outcome: `${title}, so settlements report.`,
  metric: lines(`${title} metric`),
  guardrails: lines(`${title} guardrail`),
  depends_on: dependsOn,
  must_also_cover: [],
})
const DOC = {
  items: [
    draft('#1', 'Settlement batch export endpoint', []),
    draft('#2', 'Nightly reconciliation job', ['#1']),
    draft('#3', 'Settlement report page', []),
    draft('#4', 'CSV download for the report', ['#3']),
    draft('#5', 'Publish end-of-day FX snapshot', [], FX_REPO),
  ],
  shared_guardrails: [],
  open_questions: [],
}

test.describe.configure({ mode: 'serial' })

test.beforeAll(() => {
  const db = openDb(DB_PATH)
  try {
    setGatePinDirect(db, ADMIN_EMAIL, GATE_PIN)
    // beforeAll re-runs in a fresh worker after a failed test; seed once.
    if (db.prepare('SELECT 1 FROM work_item WHERE id = ?').get(ID)) return
    const project = insertProject(db, { name: 'E2E File some' })
    insertProjectRepo(db, { projectId: project, repo: REPO, prefix: 'EFS' })
    const market = insertProject(db, { name: MARKET })
    insertProjectRepo(db, { projectId: market, repo: FX_REPO, prefix: 'EFX' })
    insertItem(db, { id: ID, title: 'E2E fixture — a Plan files some drafts and holds the rest', cursor: APPROVE_FILE_GATE_INDEX, kind: 'plan', project_id: project })
    db.prepare("INSERT INTO plan_draft (item_id, version, doc_json, source, created_by) VALUES (?, 1, ?, 'agent', 'PM')").run(ID, JSON.stringify(DOC))
  } finally {
    db.close()
  }
})
// A connected repo left behind is polled for the rest of the suite.
test.afterAll(() => {
  const db = openDb(DB_PATH)
  try {
    db.prepare('DELETE FROM project_repo WHERE repo IN (?, ?)').run(REPO, FX_REPO)
  } finally {
    db.close()
  }
})

const fromDb = (read) => {
  const db = openDb(DB_PATH)
  try {
    return read(db)
  } finally {
    db.close()
  }
}
const itemsIn = (repo) => fromDb((db) => db.prepare('SELECT COUNT(*) AS n FROM work_item WHERE repo = ?').get(repo).n)
const spawnRowsFor = (seq) =>
  fromDb((db) => db.prepare("SELECT COUNT(*) AS n FROM item_spawn WHERE parent_id = ? AND request_key = 'plan-file' AND seq = ?").get(ID, seq).n)

const itemsTable = (page) => page.getByRole('table', { name: 'Plan items' })
const row = (page, id) => itemsTable(page).getByRole('row', { name: new RegExp(`^(File ${id} )?${id} `) })
const lastCell = (page, id) => row(page, id).getByRole('cell').last()
const itemsPanel = (page) => page.getByRole('region', { name: 'Items' })
const heldRow = (page, id) => itemsPanel(page).getByRole('row', { name: new RegExp(`^(File ${id} )?${id} `) })

// The PIN dialog opens only while the session is not PIN-verified.
async function answerPinIfAsked(page, settled) {
  const pin = page.getByRole('dialog', { name: 'Enter your gate PIN' })
  await expect(pin.or(settled).first()).toBeVisible({ timeout: 15_000 })
  if (await pin.isVisible()) await answerPinDialog(page, GATE_PIN)
}

async function openPlan(page) {
  await page.goto(`/${ID.toLowerCase()}`)
  await expect(itemsTable(page)).toBeVisible({ timeout: 10_000 })
}

async function expectFiledAndHeld(page) {
  await expect(itemsTable(page).getByRole('columnheader').last()).toHaveText('Filed as', { timeout: 15_000 })
  for (const id of ['#1', '#2']) await expect(row(page, id).getByRole('link')).toHaveText(/^[A-Z]+-\d+$/)
  for (const id of ['#3', '#4']) await expect(lastCell(page, id)).toHaveText('held')
  await expect(lastCell(page, '#5')).toHaveText(`held · ${MARKET}`)
  // The Plan's item list: each held draft with its title.
  for (const [id, title] of [
    ['#3', 'Settlement report page'],
    ['#4', 'CSV download for the report'],
    ['#5', 'Publish end-of-day FX snapshot'],
  ]) {
    await expect(heldRow(page, id)).toContainText(title)
    await expect(heldRow(page, id).getByText('held', { exact: true })).toBeVisible()
  }
}

test('metric 1 and 3: hold two drafts, Approve & file 2 with one PIN — the chosen two file, the rest stay held after a reload', async ({ page }) => {
  test.setTimeout(60_000)
  await openPlan(page)
  // The other project's draft is held for it and can't be ticked.
  await expect(row(page, '#5').getByRole('checkbox', { name: 'File #5' })).toBeDisabled()
  await expect(row(page, '#5')).toContainText(`Held for ${MARKET}`)
  await expect(row(page, '#5')).toContainText(`Offered to ${MARKET}’s agent`)

  for (const id of ['#4', '#3']) await row(page, id).getByRole('checkbox', { name: `File ${id}` }).uncheck()
  await expect(page.getByText('File 2 of 4 in scope')).toBeVisible()
  const approve = page.getByRole('button', { name: 'Approve & file 2', exact: true })
  await approve.scrollIntoViewIfNeeded()
  await approve.click()
  const confirm = page.getByRole('alertdialog', { name: 'Approve this gate?' })
  await expect(confirm).toContainText('Files these 2 drafts as items now:')
  await expect(confirm).toContainText('Settlement batch export endpoint')
  await expect(confirm).toContainText('2 drafts stay held on this Plan.')
  await expect(confirm).toContainText(`#5 is held for ${MARKET}. Nothing is filed in that project.`)
  await confirm.getByRole('button', { name: 'Approve & file 2', exact: true }).click()
  await answerPinIfAsked(page, itemsTable(page).getByRole('columnheader', { name: 'Filed as' }))

  await expectFiledAndHeld(page)
  expect(spawnRowsFor(3) + spawnRowsFor(4) + spawnRowsFor(5)).toBe(0)
  expect(itemsIn(FX_REPO)).toBe(0)
  await page.reload()
  await expectFiledAndHeld(page)
})

test('metric 2: File held files the ticked held draft; a repeat files nothing new', async ({ page }) => {
  test.setTimeout(60_000)
  await openPlan(page)
  await itemsPanel(page).scrollIntoViewIfNeeded()
  // The other project's row can't be ticked here either.
  await expect(heldRow(page, '#5').getByRole('checkbox')).toHaveCount(0)
  await heldRow(page, '#3').getByRole('checkbox', { name: 'File #3' }).check()
  await itemsPanel(page).getByRole('button', { name: 'File held (1)' }).click()
  const filed = itemsPanel(page).getByRole('status').filter({ hasText: /^#3 is [A-Z]+-\d+\.$/ })
  await answerPinIfAsked(page, filed)
  await expect(filed).toBeVisible({ timeout: 15_000 })
  await expect(heldRow(page, '#4').getByText('held', { exact: true })).toBeVisible()
  await expect(heldRow(page, '#3')).toHaveCount(0)
  expect(spawnRowsFor(3)).toBe(1)

  // The same request again: the draft was filed before, so nothing new.
  const again = await page.request.post(`/api/items/${ID}/held/file`, { data: { seqs: [3] }, headers: { 'x-human-key': GATE_PIN } })
  expect(again.status()).toBe(200)
  expect(await again.json()).toEqual({ ok: true, filed: [], alreadyFiled: ['#3'] })
  expect(spawnRowsFor(3)).toBe(1)

  await page.reload()
  await expect(itemsTable(page).getByRole('columnheader').last()).toHaveText('Filed as', { timeout: 15_000 })
  await expect(row(page, '#3').getByRole('link')).toHaveText(/^[A-Z]+-\d+$/)
  await expect(lastCell(page, '#4')).toHaveText('held')
  await expect(heldRow(page, '#3')).toHaveCount(0)
})

test('metric 3: Hand off offers the other project’s draft to it; it reads Handed off after a reload and nothing is filed there', async ({ page }) => {
  await openPlan(page)
  await itemsPanel(page).scrollIntoViewIfNeeded()
  await heldRow(page, '#5').getByRole('button', { name: 'Hand off #5' }).click()
  await answerPinIfAsked(page, heldRow(page, '#5').getByText('Handed off'))
  await expect(heldRow(page, '#5').getByText('Handed off')).toBeVisible()
  await expect(heldRow(page, '#5')).toContainText(`Offered to ${MARKET}’s agent`)
  await page.reload()
  await expect(heldRow(page, '#5').getByText('Handed off')).toBeVisible({ timeout: 10_000 })
  expect(itemsIn(FX_REPO)).toBe(0)
  expect(spawnRowsFor(5)).toBe(0)
})
