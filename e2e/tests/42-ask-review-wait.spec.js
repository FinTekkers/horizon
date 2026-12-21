// HZ-1105 metric 3, end to end: a Claude-written ask whose only other
// reviewer (Muse) is usage-limited shows "Waiting for a reviewer until …"
// with the reset time, and File it stays disabled. The Muse reviewer model is
// on the model_limit ledger, so the server's own review sweep writes the same
// wait as the seeded row: no reviewer is called, and the text is still there
// after a reload. The limit and the ask are cleared after, so no later spec
// sees them.

import { test, expect } from '../fixtures/test-base.js'
import { openDb, insertItem, insertProject, insertStepRun, insertAsk, insertAskReview } from '../fixtures/seed.js'
import { requiredStepIndex } from '../../domain/js/lifecycle.js'
import { defaultModel } from '../../domain/js/providers.js'

const DB_PATH = process.env.HORIZON_E2E_DB
const ID = 'HZ-E2E-REVIEW-WAIT'
const ARCH = requiredStepIndex('Architecture review')
const ASK_TITLE = 'Retry the ledger export after the reviewer resets'
const MUSE_MODEL = defaultModel('muse')
const RESET = '2099-01-01T00:00:00.000Z'
// askReview.js's usage-limit wait, as the sweep writes it.
const WAIT_REASON = `Muse (${MUSE_MODEL}) is usage-limited until 2099-01-01 00:00 UTC`
const LABEL = 'Waiting for a reviewer until 1 Jan, 00:00 UTC'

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
    db.prepare(
      `INSERT INTO model_limit (model, provider, reset_at, note, updated_at) VALUES (?, 'muse', ?, 'e2e', datetime('now'))
       ON CONFLICT(model) DO UPDATE SET reset_at = excluded.reset_at`,
    ).run(MUSE_MODEL, RESET)
    // beforeAll re-runs in a fresh worker after a failed test; seed once.
    if (db.prepare('SELECT 1 FROM work_item WHERE id = ?').get(ID)) return
    const project = insertProject(db, { name: 'E2E Ask review wait' })
    insertItem(db, { id: ID, title: 'E2E fixture — an open ask waiting for a reviewer', cursor: 3, project_id: project })
    const stepRunId = insertStepRun(db, {
      itemId: ID,
      stepIndex: ARCH,
      attempt: 1,
      agent: 'Architect',
      output: 'reviewed',
      artifact: '## Verdict\n**pass**',
      startedAt: '2026-12-20 09:00:00',
      endedAt: '2026-12-20 09:05:00',
    })
    db.prepare("UPDATE step_run SET provider = 'claude' WHERE id = ?").run(stepRunId)
    const askId = insertAsk(db, { itemId: ID, stepRunId, stepIndex: ARCH, title: ASK_TITLE, why: 'the export failed mid-run' })
    insertAskReview(db, { askId, status: 'awaiting', verdict: null, reasons: [], waitReason: WAIT_REASON })
    db.prepare('UPDATE ask_review SET provider = NULL, wait_until = ? WHERE ask_id = ?').run(RESET, askId)
  }),
)

test.afterAll(() =>
  withDb((db) => {
    db.prepare('DELETE FROM model_limit WHERE model = ?').run(MUSE_MODEL)
    db.prepare("UPDATE ask SET status = 'superseded' WHERE item_id = ?").run(ID)
  }),
)

test('an ask whose reviewers are all usage-limited shows when a reviewer is back, and File it waits', async ({ page }, testInfo) => {
  const expectWaiting = async () => {
    await expect(page.locator('.tracker__id')).toHaveText(ID)
    const followUps = page.getByRole('region', { name: 'Suggested follow-ups' })
    const card = followUps.getByTestId('ask-card').filter({ hasText: ASK_TITLE })
    await expect(card).toHaveCount(1)
    await expect(card.getByText(LABEL, { exact: true })).toBeVisible()
    await expect(card.getByText(WAIT_REASON, { exact: true })).toBeVisible()
    const fileIt = card.getByRole('button', { name: 'File it' })
    await expect(fileIt).toBeDisabled()
    return followUps
  }

  await page.goto(`/${ID.toLowerCase()}`)
  const followUps = await expectWaiting()
  await testInfo.attach('ask-review-wait', { body: await followUps.screenshot(), contentType: 'image/png' })

  await page.reload()
  await expectWaiting()

  const row = withDb((db) =>
    db.prepare('SELECT r.status, r.verdict, r.wait_reason, r.wait_until FROM ask_review r JOIN ask a ON a.id = r.ask_id WHERE a.item_id = ?').get(ID),
  )
  expect(row).toEqual({ status: 'awaiting', verdict: null, wait_reason: WAIT_REASON, wait_until: RESET })
})
