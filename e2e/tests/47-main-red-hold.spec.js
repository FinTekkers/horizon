// HZ-1074, end to end: the owner's journey while a repo's main is red. A red
// main check on repo X is seeded straight into the database, as mainHealth.js
// writes it. Farm health's Main branch card and the Board's banner name the
// breaking commit and the failing test; X's implement item says why it is
// held, and the owner releases it with the gate PIN. It stays released after a
// reload — the release is in the database — while the repo itself is still
// red. A later green commit clears Farm health and the Board. An item on
// repo Y is never held.

import { test, expect, answerPinDialog } from '../fixtures/test-base.js'
import { openDb, insertItem, insertProject, insertProjectRepo, setGatePinDirect } from '../fixtures/seed.js'
import { IMPLEMENT_STEP_INDEX } from '../../domain/js/lifecycle.js'

const DB_PATH = process.env.HORIZON_E2E_DB
const ADMIN_EMAIL = 'admin@example.com'
// Its own PIN: earlier specs rotate the admin's.
const GATE_PIN = '107410'
const PROJECT = 'E2E Main Red'
const X = 'e2e-acme/main-red'
const Y = 'e2e-acme/main-green'
const X_ITEM = 'MR-E2E-X'
const Y_ITEM = 'MR-E2E-Y'
const RED_SHA = '4c1e9a7d0c4f3b2a1e9a7d0c4f3b2a1e9a7d0c4f'
const GREEN_SHA = 'b82d0f3c0c4f3b2a1e9a7d0c4f3b2a1e9a7d0c4f'
const TEST_NAME = 'board.stale.test.js › hides items older than 30 days'
let projectId

const insertCheck = (db, sha, state, extra = {}) =>
  db
    .prepare(
      `INSERT INTO main_check (repo, sha, state, reason, failing_check, failing_tests_json, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
    )
    .run(X, sha, state, extra.reason ?? null, extra.failingCheck ?? null, extra.failingTests ? JSON.stringify(extra.failingTests) : null)

test.beforeAll(() => {
  const db = openDb(DB_PATH)
  try {
    setGatePinDirect(db, ADMIN_EMAIL, GATE_PIN)
    // beforeAll re-runs in a fresh worker after a failed test; seed once.
    const existing = db.prepare('SELECT id FROM project WHERE name = ?').get(PROJECT)
    if (existing) {
      projectId = existing.id
      return
    }
    projectId = insertProject(db, { name: PROJECT })
    insertProjectRepo(db, { projectId, repo: X, prefix: 'MRX' })
    insertProjectRepo(db, { projectId, repo: Y, prefix: 'MRY' })
    insertItem(db, { id: X_ITEM, title: 'E2E fixture — implement held by a red main', cursor: IMPLEMENT_STEP_INDEX, repo: X, project_id: projectId })
    insertItem(db, { id: Y_ITEM, title: 'E2E fixture — implement on a green repo', cursor: IMPLEMENT_STEP_INDEX, repo: Y, project_id: projectId, paused: 1 })
    insertCheck(db, RED_SHA, 'red', { reason: 'checks_failed', failingCheck: 'npm test', failingTests: [TEST_NAME] })
  } finally {
    db.close()
  }
})

// Later specs see green repos and none of these items.
test.afterAll(() => {
  const db = openDb(DB_PATH)
  try {
    db.prepare('DELETE FROM main_check WHERE repo IN (?, ?)').run(X, Y)
    db.prepare('DELETE FROM project_repo WHERE repo IN (?, ?)').run(X, Y)
    db.prepare('UPDATE project SET enabled = 0 WHERE id = ?').run(projectId)
  } finally {
    db.close()
  }
})

const mainHealth = async (request) => (await (await request.get('/api/main-health')).json()).repos.map((r) => r.repo)
const banner = (page) => page.locator('[data-hold-banner="mainRed"]')

test('red main: Farm health, the Board and the item say so; the owner releases one item; a green commit clears it', async ({ page, request }) => {
  // Farm health: the Main branch card names the commit and the failing test.
  // Take the reading now instead of waiting for the loop's next timed one.
  const redRefresh = await request.post('/api/test/farm-health-refresh')
  expect(redRefresh.ok()).toBe(true)
  await page.goto('/farm-health')
  const card = page.getByRole('region', { name: 'Main branch' })
  const xRow = card.locator(`tr[data-repo="${X}"]`)
  await expect(xRow).toHaveAttribute('data-state', 'red')
  await expect(xRow.getByRole('link', { name: '4c1e9a7' })).toBeVisible()
  await expect(xRow.getByText(TEST_NAME)).toBeVisible()

  // The Board: one banner line for X.
  await page.goto('/')
  const boardBanner = page.getByTestId('main-red-banner').filter({ hasText: X })
  await expect(boardBanner).toContainText('4c1e9a7')
  await expect(boardBanner).toContainText(TEST_NAME)

  // Y's item is never held by X's main.
  await page.goto(`/${Y_ITEM.toLowerCase()}`)
  await expect(page.locator('.tracker__id')).toHaveText(Y_ITEM)
  await expect(banner(page)).toHaveCount(0)

  // X's item: held, with the one action that lets it go.
  await page.goto(`/${X_ITEM.toLowerCase()}`)
  await expect(page.locator('.tracker__id')).toHaveText(X_ITEM)
  await expect(banner(page)).toContainText(`main is red on ${X}`)
  await expect(page.getByTestId('not-dispatched')).toContainText('main is red at 4c1e9a7')
  await banner(page).getByRole('button', { name: 'Release this item' }).click()
  await answerPinDialog(page, GATE_PIN)
  await expect(banner(page)).toHaveCount(0)

  // From the database: still released after a reload.
  await page.reload()
  await expect(page.locator('.tracker__id')).toHaveText(X_ITEM)
  await expect(banner(page)).toHaveCount(0)
  const item = (await (await page.request.get('/api/items')).json()).items.find((it) => it.id === X_ITEM)
  expect(item.events.map((e) => e.text)).toContainEqual(expect.stringMatching(/^Main-red hold released by .+ at 4c1e9a7$/))

  // Releasing one item does not clear the repo.
  expect(await mainHealth(page.request)).toContain(X)

  // A later commit passes: the repo is green everywhere.
  const db = openDb(DB_PATH)
  try {
    insertCheck(db, GREEN_SHA, 'green')
  } finally {
    db.close()
  }
  const greenRefresh = await request.post('/api/test/farm-health-refresh')
  expect(greenRefresh.ok()).toBe(true)
  await expect.poll(() => mainHealth(page.request)).not.toContain(X)
  await page.goto('/farm-health')
  await expect(xRow).toHaveAttribute('data-state', 'green')
  await expect(card.getByText(TEST_NAME)).toHaveCount(0)
  await page.goto('/')
  await expect(page.locator('.board__title')).toBeVisible()
  await expect(page.getByTestId('main-red-banner').filter({ hasText: X })).toHaveCount(0)
})
