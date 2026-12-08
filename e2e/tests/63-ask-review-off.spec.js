// HZ-1025 metric 4, end to end: with ask review turned off, an open ask shows
// the fixed off message under "Not reviewed yet", naming the setting, and no
// raw provider error. File it stays disabled while the ask is unreviewed. The
// project's ask_review_provider is 'off', so the server's own review sweep
// writes the same message as the seeded row: nothing is dispatched, and the
// text is still there after a reload.

import { test, expect } from '../fixtures/test-base.js'
import { openDb, insertItem, insertProject, insertStepRun, insertAsk, insertAskReview } from '../fixtures/seed.js'
import { requiredStepIndex } from '../../domain/js/lifecycle.js'

const DB_PATH = process.env.HORIZON_E2E_DB
const ID = 'HZ-E2E-REVIEW-OFF'
const ARCH = requiredStepIndex('Architecture review')
const ASK_TITLE = 'Write down the review-off runbook'
// askReview.js REVIEW_OFF_PROJECT_MESSAGE.
const OFF_MESSAGE = "Ask review is off: this project's ask_review_provider is off."

function withDb(fn) {
  const db = openDb(DB_PATH)
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

test.beforeAll(() =>
  withDb((db) => {
    // beforeAll re-runs in a fresh worker after a failed test; seed once.
    if (db.prepare('SELECT 1 FROM work_item WHERE id = ?').get(ID)) return
    const project = insertProject(db, { name: 'E2E Ask review off' })
    db.prepare("UPDATE project SET ask_review_provider = 'off' WHERE id = ?").run(project)
    insertItem(db, { id: ID, title: 'E2E fixture — an open ask with ask review off', cursor: 3, project_id: project })
    const stepRunId = insertStepRun(db, {
      itemId: ID,
      stepIndex: ARCH,
      attempt: 1,
      agent: 'Architect',
      output: 'reviewed',
      artifact: '## Verdict\n**pass**',
      startedAt: '2026-12-08 09:00:00',
      endedAt: '2026-12-08 09:05:00',
    })
    const askId = insertAsk(db, { itemId: ID, stepRunId, stepIndex: ARCH, title: ASK_TITLE, why: 'nobody knows how to turn review off' })
    insertAskReview(db, { askId, status: 'awaiting', verdict: null, reasons: [], waitReason: OFF_MESSAGE })
  }),
)

test('an open ask with ask review off shows the fixed off message, not a provider error, and File it waits', async ({ page }, testInfo) => {
  const expectOff = async () => {
    await expect(page.locator('.tracker__id')).toHaveText(ID)
    const followUps = page.getByRole('region', { name: 'Suggested follow-ups' })
    const card = followUps.getByTestId('ask-card').filter({ hasText: ASK_TITLE })
    await expect(card).toHaveCount(1)
    await expect(card.getByText('Not reviewed yet', { exact: true })).toBeVisible()
    await expect(card.getByText(OFF_MESSAGE, { exact: true })).toBeVisible()
    await expect(card).not.toContainText('not a declared provider')
    const fileIt = card.getByRole('button', { name: 'File it' })
    await expect(fileIt).toBeDisabled()
    await expect(fileIt).toHaveAttribute('title', 'File it waits for the review')
    return followUps
  }

  await page.goto(`/${ID.toLowerCase()}`)
  const followUps = await expectOff()
  await testInfo.attach('ask-review-off', { body: await followUps.screenshot(), contentType: 'image/png' })

  await page.reload()
  await expectOff()

  const row = withDb((db) =>
    db.prepare('SELECT r.status, r.verdict, r.wait_reason FROM ask_review r JOIN ask a ON a.id = r.ask_id WHERE a.item_id = ?').get(ID),
  )
  expect(row).toEqual({ status: 'awaiting', verdict: null, wait_reason: OFF_MESSAGE })
})
