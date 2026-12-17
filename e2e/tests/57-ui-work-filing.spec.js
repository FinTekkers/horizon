import { test, expect } from '../fixtures/test-base.js'
import { openDb } from '../fixtures/seed.js'

// HZ-1045 metric 1, the browser half: the New item form's "Changes screens
// (UI work)" box is off by default; ticked, the item is filed as UI work and
// its board card shows the UI chip, which a reload keeps (it is read back off
// the stored row, not the click). An item filed with the box left off shows no
// chip. The vitest render (ui/src/components/NewItemModal.test.jsx) resolves
// through Vite's dev server; this drives the bundle the server serves.
//
// Numbered mid-range on purpose: the suite's globalTimeout cuts its tail.

const DB_PATH = process.env.HORIZON_E2E_DB

// With a connected repository the create route files a GitHub issue, and the
// e2e server has no token. Earlier specs leave repos connected, so — as
// 37-create-task and 45-create-plan do — this file sets them aside and puts
// them back afterwards.
let stashedRepos = []
test.beforeAll(() => {
  const db = openDb(DB_PATH)
  try {
    stashedRepos = db.prepare('SELECT * FROM project_repo').all()
    db.prepare('DELETE FROM project_repo').run()
  } finally {
    db.close()
  }
})
test.afterAll(() => {
  const db = openDb(DB_PATH)
  try {
    for (const row of stashedRepos) {
      const cols = Object.keys(row)
      db.prepare(`INSERT INTO project_repo (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(
        ...cols.map((c) => row[c]),
      )
    }
  } finally {
    db.close()
  }
})

async function fileItem(page, title, { ui }) {
  await page.getByRole('button', { name: '+ New work item' }).click()
  const box = page.getByRole('checkbox', { name: 'Changes screens (UI work)' })
  await expect(box).not.toBeChecked()
  if (ui) {
    await box.check()
    await expect(box).toBeChecked()
  }
  await page.getByPlaceholder(/One line naming the work/).fill(title)
  await page.getByPlaceholder(/Risk managers get a live view/).fill('A clear outcome description for this e2e journey, well over ten characters.')
  await page.getByPlaceholder(/Limit breaches acknowledged/).fill('A measurable success metric for e2e verification.')
  await page.getByRole('button', { name: 'Create work item' }).click()
  const card = page.locator('.card').filter({ hasText: title })
  await expect(card).toHaveCount(1)
  return card
}

test('a ticked item is filed as UI work and its card keeps the UI chip after a reload; an unticked one has none', async ({ page }) => {
  await page.goto('/')
  const stamp = Date.now()
  const uiTitle = `E2E UI work item ${stamp}`
  const plainTitle = `E2E non-UI item ${stamp}`

  const uiCard = await fileItem(page, uiTitle, { ui: true })
  await expect(uiCard.locator('.card__meta .card__ui')).toHaveText('UI')
  const plainCard = await fileItem(page, plainTitle, { ui: false })
  await expect(plainCard.locator('.card__ui')).toHaveCount(0)

  await page.reload()
  await expect(page.locator('.card').filter({ hasText: uiTitle }).locator('.card__meta .card__ui')).toHaveText('UI')
  await expect(page.locator('.card').filter({ hasText: plainTitle }).locator('.card__ui')).toHaveCount(0)
})
