// HZ-987 metric lines 1, 2 and 4, end to end. A shell Plan's page lists its
// one filed child; Link item adds a hand-filed item (with the gate PIN) as
// `linked`, and the server's total (the board feed's planProgress) goes from
// 1 to 2. Unlink drops it back to 1 and the row stays, greyed, as `unlinked`.
// Each survives a reload. The filed child's page shows the Plan's current
// metric and guardrails beside its own, and an edit to the Plan's metric
// shows there after a reload.
//
// Its own fixtures, seeded straight into the DB, every item paused so no mock
// agent moves it. The Plan has no edit control for its metric (it syncs from
// the issue), so the edit is written to the Plan's row as that sync would.
// The spec sets its own gate PIN: earlier specs rotate the shared one.

import { test, expect, answerPinDialog } from '../fixtures/test-base.js'
import { openDb, insertItem, insertProject, insertSpawn, setGatePinDirect } from '../fixtures/seed.js'
import { firstStepIndex, requiredStepIndex } from '../../domain/js/lifecycle.js'

const DB_PATH = process.env.HORIZON_E2E_DB
const ADMIN_EMAIL = 'admin@example.com'
const GATE_PIN = '987431'
const PLAN = 'PMEM-707'
const CHILD = 'PMEM-708'
const HAND_FILED = 'PMEM-712'
const PLAN_METRIC = '1. Every Plan page shows its true members.'
const EDITED_METRIC = '1. No Plan counts an item that left it.'

test.beforeAll(() => {
  const db = openDb(DB_PATH)
  try {
    setGatePinDirect(db, ADMIN_EMAIL, GATE_PIN)
    // beforeAll re-runs in a fresh worker after a failed test; seed once.
    if (db.prepare('SELECT 1 FROM work_item WHERE id = ?').get(PLAN)) return
    const project = insertProject(db, { name: 'E2E Plan members' })
    const open = requiredStepIndex('Approve & prioritize this work')
    insertItem(db, {
      id: PLAN,
      title: 'E2E fixture — a shell Plan',
      kind: 'plan',
      cursor: firstStepIndex('plan'),
      paused: 1,
      project_id: project,
      metric: PLAN_METRIC,
      guardrails: '- Existing Plans keep working unchanged.',
    })
    insertItem(db, {
      id: CHILD,
      title: 'E2E fixture — the Plan filed this',
      cursor: open,
      paused: 1,
      project_id: project,
      metric: '1. The child’s own metric.',
      guardrails: '- The child’s own guardrail.',
    })
    insertItem(db, { id: HAND_FILED, title: 'E2E fixture — filed by hand', cursor: open, paused: 1, project_id: project })
    insertSpawn(db, { parentId: PLAN, childId: CHILD, requestKey: 'plan:file' })
  } finally {
    db.close()
  }
})

const itemsPanel = (page) => page.getByRole('region', { name: 'Items' })
const row = (page, id) => itemsPanel(page).getByRole('row', { name: new RegExp(`^${id} `) })
const total = (page) => itemsPanel(page).getByTestId('plan-members-total')
const chip = (page, id, text) => row(page, id).getByText(text, { exact: true })

// The PIN dialog opens only while the session is not PIN-verified.
async function answerPinIfAsked(page, settled) {
  const pin = page.getByRole('dialog', { name: 'Enter your gate PIN' })
  await expect(pin.or(settled).first()).toBeVisible()
  if (await pin.isVisible()) await answerPinDialog(page, GATE_PIN)
}

async function openPlan(page) {
  await page.goto(`/${PLAN.toLowerCase()}`)
  await expect(itemsPanel(page)).toBeVisible({ timeout: 10_000 })
}

async function expectLinked(page) {
  await expect(chip(page, HAND_FILED, 'linked')).toBeVisible()
  await expect(chip(page, HAND_FILED, 'Counted')).toBeVisible()
  await expect(total(page)).toHaveText('0 of 2 done')
}

async function expectUnlinked(page) {
  await expect(row(page, HAND_FILED)).toContainText(HAND_FILED)
  await expect(chip(page, HAND_FILED, 'unlinked')).toBeVisible()
  await expect(chip(page, HAND_FILED, 'Not counted')).toBeVisible()
  await expect(total(page)).toHaveText('0 of 1 done')
}

test('metric 1: Link item adds a hand-filed item as linked, and the total goes from 1 to 2', async ({ page }) => {
  await openPlan(page)
  await expect(chip(page, CHILD, 'filed')).toBeVisible()
  await expect(total(page)).toHaveText('0 of 1 done')

  await itemsPanel(page).getByRole('button', { name: 'Link item' }).click()
  const dialog = page.getByRole('dialog', { name: `Link an item to ${PLAN}` })
  await dialog.getByLabel('Item key').fill(HAND_FILED)
  await expect(dialog).toContainText('E2E fixture — filed by hand')
  await dialog.getByRole('button', { name: `Link to ${PLAN}` }).click()
  await answerPinIfAsked(page, row(page, HAND_FILED))
  await expect(dialog).toBeHidden()
  await expectLinked(page)

  await page.reload()
  await expectLinked(page)
})

test('metric 2: Unlink drops the total back to 1 and keeps the row, as unlinked', async ({ page }) => {
  await openPlan(page)
  await expectLinked(page)

  await row(page, HAND_FILED).getByRole('button', { name: `Unlink ${HAND_FILED}` }).click()
  const confirm = page.getByRole('dialog', { name: `Unlink ${HAND_FILED} from ${PLAN}?` })
  await expect(confirm).toContainText('The item is not closed, abandoned or edited.')
  await expect(confirm).toContainText('goes from 2 to 1')
  await confirm.getByRole('button', { name: 'Unlink' }).click()
  await answerPinIfAsked(page, chip(page, HAND_FILED, 'Not counted'))
  await expect(confirm).toBeHidden()
  await expectUnlinked(page)

  await page.reload()
  await expectUnlinked(page)
})

test("metric 4: the child's page shows the Plan's current criteria beside its own, and a Plan edit shows after a reload", async ({ page }) => {
  await page.goto(`/${CHILD.toLowerCase()}`)
  const planColumn = page.getByRole('region', { name: `Plan ${PLAN} criteria` })
  await expect(planColumn).toContainText(`Plan ${PLAN} · current`, { timeout: 10_000 })
  await expect(planColumn).toContainText('Every Plan page shows its true members.')
  await expect(planColumn).toContainText('Existing Plans keep working unchanged.')
  // The item's own tiles are still there.
  await expect(page.getByText('The child’s own metric.')).toBeVisible()
  await expect(page.getByText('The child’s own guardrail.')).toBeVisible()

  const db = openDb(DB_PATH)
  try {
    db.prepare('UPDATE work_item SET metric = ? WHERE id = ?').run(EDITED_METRIC, PLAN)
  } finally {
    db.close()
  }
  await page.reload()
  await expect(planColumn).toContainText('No Plan counts an item that left it.', { timeout: 10_000 })
  await expect(planColumn).not.toContainText('Every Plan page shows its true members.')
})
