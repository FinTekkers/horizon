// HZ-230: an active Board card shows how long its step usually takes after the
// HZ-228 elapsed label ('8m · usually ~10m'), and 'running long' past twice
// that. The real chain end to end: step_run history, through the server's
// durationEstimates (HZ-229) on the snapshot, into the card — ticked by the
// Board's one clock with no reload, and surviving one.
//
// Rows are seeded directly (fixtures/seed.js), so the orchestrator never
// kicks them. The deploy step, not spec 26's summary step, so that spec's
// fixtures stay untouched; 20 runs fill the estimate's whole sample window,
// so a mock agent's short run elsewhere in the suite can't move the median.
// One consolidated journey: the suite shares one time budget.

import { test, expect } from '../fixtures/test-base.js'
import { openDb, insertItem, insertStepRun } from '../fixtures/seed.js'
import { STEPS, DEPLOY_STEP_INDEX } from '../../domain/js/lifecycle.js'

const DB_PATH = process.env.HORIZON_E2E_DB
const SAMPLES = 20

// SQLite's own datetime('now') form: UTC, no zone suffix.
const sqliteAgo = (mins) => new Date(Date.now() - mins * 60_000).toISOString().replace('T', ' ').slice(0, 19)

test.beforeAll(() => {
  if (STEPS[DEPLOY_STEP_INDEX].kind !== 'agent') {
    throw new Error('28-board-usual: DEPLOY_STEP_INDEX no longer points at an agent step')
  }
  const db = openDb(DB_PATH)
  try {
    // beforeAll re-runs in a fresh worker after a failed test; seed once.
    if (db.prepare('SELECT 1 FROM work_item WHERE id = ?').get('US-ACTIVE')) return
    // Closed history: 20 finished 10-minute deploys.
    insertItem(db, { id: 'US-HISTORY', title: 'E2E fixture — usual duration history', cursor: STEPS.length })
    for (let attempt = 1; attempt <= SAMPLES; attempt++) {
      const start = 200 + attempt * 15
      insertStepRun(db, {
        itemId: 'US-HISTORY',
        stepIndex: DEPLOY_STEP_INDEX,
        attempt,
        agent: 'DevOps',
        startedAt: sqliteAgo(start),
        endedAt: sqliteAgo(start - 10),
      })
    }
    insertItem(db, { id: 'US-ACTIVE', title: 'E2E fixture — usual duration active', cursor: DEPLOY_STEP_INDEX })
    insertStepRun(db, { itemId: 'US-ACTIVE', stepIndex: DEPLOY_STEP_INDEX, attempt: 1, agent: 'DevOps', status: 'active', startedAt: sqliteAgo(8) })
    // HZ-1078: dispatched 40 minutes ago, past twice the usual 10, and not
    // started: farmd holds it for check capacity.
    insertItem(db, { id: 'US-HELD', title: 'E2E fixture — held for check capacity', cursor: DEPLOY_STEP_INDEX })
    insertStepRun(db, { itemId: 'US-HELD', stepIndex: DEPLOY_STEP_INDEX, attempt: 1, agent: 'DevOps', status: 'active', startedAt: sqliteAgo(40) })
  } finally {
    db.close()
  }
})

const card = (page, id) => page.locator('.card', { has: page.locator('.card__id', { hasText: new RegExp(`^${id}$`) }) })

test('an active card shows the usual time, turns to running long past twice it, and keeps that across a reload', async ({ page }) => {
  await page.clock.install()
  await page.goto('/')
  const elapsed = card(page, 'US-ACTIVE').locator('.card__elapsed')
  await expect(elapsed).toHaveText(/· [89]m · usually ~10m$/, { timeout: 10_000 })
  await expect(elapsed.locator('.card__usual--long')).toHaveCount(0)
  expect(await elapsed.textContent()).not.toMatch(/\b(left|remaining|ETA|done in)\b/i)

  // 8m in, past 2 × 10m.
  await page.clock.fastForward('14:00')
  await expect(elapsed).toHaveText(/· 2[23]m · running long$/)
  await expect(elapsed.locator('.card__usual')).toHaveClass(/card__usual--long/)
  expect(await elapsed.textContent()).not.toMatch(/\b(left|remaining|ETA|done in)\b/i)

  await page.reload()
  await expect(elapsed).toHaveText(/· 2\dm · running long$/, { timeout: 10_000 })
})

// HZ-1078: a run farmd holds because the check queue is full reads Queued with
// its reason and never running long; once it starts, the usual time counts
// from its start, not from when it was queued.
const HELD_REASON = 'Waiting for check capacity (2 runs waiting for 2 check slots)'

test('a run held for check capacity shows Queued with its reason and no running long, then measures from its start', async ({ page, request }) => {
  const db = openDb(DB_PATH)
  let runId
  try {
    runId = db.prepare("SELECT id FROM step_run WHERE item_id = 'US-HELD' AND status = 'active'").get().id
    db.prepare('UPDATE step_run SET agent_started_at = NULL WHERE id = ?').run(runId)
  } finally {
    db.close()
  }
  const held = await request.post('/api/test/run-state', { data: { run_id: runId, state: 'queued', reason: HELD_REASON, hold: 'check_capacity' } })
  expect(held.ok()).toBeTruthy()

  await page.goto('/')
  const heldCard = card(page, 'US-HELD')
  const pill = heldCard.locator('.status-pill')
  const elapsed = heldCard.locator('.card__elapsed')
  // The reason is visible text on the card, not only the pill's tooltip, so
  // a phone user (no hover) reads it too.
  for (const pass of ['first load', 'after a reload', 'on a phone']) {
    await expect(pill, pass).toHaveText('Queued', { timeout: 10_000 })
    await expect(heldCard.getByText(HELD_REASON), pass).toBeVisible()
    await expect(elapsed.locator('.card__usual'), pass).toHaveCount(0)
    await expect(heldCard, pass).not.toContainText('running long')
    if (pass === 'first load') await page.reload()
    if (pass === 'after a reload') {
      // A phone shows one column at a time: the deploy step's.
      await page.setViewportSize({ width: 375, height: 667 })
      await page.reload()
      await page.getByRole('tab', { name: /^Deploy,/ }).click()
    }
  }
  await page.setViewportSize({ width: 1024, height: 640 })

  // The item page's step line names the same reason.
  await page.goto('/us-held')
  await expect(page.locator('.step-card__meta', { hasText: 'Queued' }).getByText(HELD_REASON, { exact: false })).toBeVisible({ timeout: 10_000 })
  await page.goto('/')

  // The farm starts it 3 minutes ago: 40 minutes after dispatch, but only 3
  // into the run, so it reads the usual time.
  const started = openDb(DB_PATH)
  try {
    started.prepare('UPDATE step_run SET agent_started_at = ? WHERE id = ?').run(sqliteAgo(3), runId)
  } finally {
    started.close()
  }
  const running = await request.post('/api/test/run-state', { data: { run_id: runId, state: 'running', reason: null } })
  expect(running.ok()).toBeTruthy()
  await expect(pill).not.toHaveText('Queued', { timeout: 10_000 })
  await expect(heldCard.getByText(HELD_REASON)).toHaveCount(0)
  await expect(elapsed).toHaveText(/· usually ~10m$/)
  await expect(elapsed.locator('.card__usual--long')).toHaveCount(0)
})
