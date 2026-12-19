import { test, expect } from '../fixtures/test-base.js'
import { openDb, insertItem, insertStepRun } from '../fixtures/seed.js'
import { IMPLEMENT_STEP_INDEX } from '../../domain/js/lifecycle.js'

// HZ-54: reproduces the scenario the ticket was filed against verbatim — six
// step_run rows dispatched (status='active'), one agent actually running,
// five sitting in the farm's queue — and proves the *board*, not just the
// drawer, tells them apart.
//
// The e2e server runs with FARM_URL unset (no live farm daemon — see
// playwright.config.js), so nothing ever calls the real farm's /runs/status.
// HORIZON_TEST_HOOKS=1 registers a test-only route that lets this spec seed
// the orchestrator's run-state cache directly, exactly the shape a real farm
// reply would populate (see orchestrator.js's setRunStateForTest) — no tmux
// name involved anywhere in this path, same as production.
//
// Filename note: the reject flow below needs a working gate PIN, and later
// specs overwrite the shared one in the DB with setGatePinDirect (see
// global-setup.js) — this file must keep sorting before them.
const DB_PATH = process.env.HORIZON_E2E_DB

const SIX_ROWS = [
  { id: 'QW-22', state: 'running', reason: null },
  { id: 'QW-50', state: 'queued', reason: 'waiting for a free agent slot (4/4 in use)' },
  { id: 'QW-46', state: 'queued', reason: 'waiting for a free agent slot (4/4 in use)' },
  { id: 'QW-51', state: 'queued', reason: 'waiting for a free agent slot (4/4 in use)' },
  { id: 'QW-38', state: 'queued', reason: 'waiting for the PM agent' },
  { id: 'QW-28', state: 'queued', reason: 'waiting for a free agent slot (4/4 in use)' },
]

test('one running and five queued dispatched steps render as one working card and five Queued cards, and a queued step can be rejected like a running one', async ({
  page,
  request,
}) => {
  const db = openDb(DB_PATH)
  const runIds = {}
  try {
    for (const row of SIX_ROWS) {
      insertItem(db, { id: row.id, title: `E2E fixture — ${row.id} dispatched step`, priority: 'Medium', cursor: IMPLEMENT_STEP_INDEX })
      runIds[row.id] = insertStepRun(db, {
        itemId: row.id,
        stepIndex: IMPLEMENT_STEP_INDEX,
        attempt: 1,
        agent: 'Eng',
        status: 'active',
        startedAt: '2026-01-01 00:00:00',
      })
    }
  } finally {
    db.close()
  }

  for (const row of SIX_ROWS) {
    if (row.state === 'running') continue // running is the default — nothing to seed
    const res = await request.post('/api/test/run-state', {
      data: { run_id: runIds[row.id], state: row.state, reason: row.reason },
    })
    expect(res.ok()).toBeTruthy()
  }

  await page.goto('/')

  for (const row of SIX_ROWS) {
    const card = page.locator('.card').filter({ has: page.locator('.card__id', { hasText: row.id }) })
    await expect(card).toBeVisible({ timeout: 10_000 })
    if (row.state === 'queued') {
      await expect(card.locator('.status-pill')).toHaveText('Queued')
      await expect(card.locator('.status-pill')).toHaveAttribute('title', row.reason)
    } else {
      await expect(card.locator('.status-pill')).toHaveText('Eng agent')
    }
  }

  // Reject/cancel on a queued row: farm/farmd.py's /steps/cancel already
  // removes a task from any queue state, so this needs no special-casing —
  // proving it here closes the exact gap flagged in review.
  const target = 'QW-50'
  await page.goto(`/${target.toLowerCase()}`)
  const stepCard = page.locator('.step-card', { has: page.locator('.step-card__label', { hasText: 'Specialist agent implements' }) })
  await expect(stepCard).toHaveClass(/step-card--queued/)
  await expect(stepCard).toContainText('Queued')

  // HZ-711: Retry (was Request changes) opens the Move dialog for this step.
  await stepCard.getByRole('button', { name: 'Retry', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: `Retry this step · ${target}` })
  await dialog.getByLabel('Note for the step (optional)').fill('Please try a different approach.')
  await dialog.getByRole('button', { name: 'Retry', exact: true }).click()
  await expect(dialog).toHaveCount(0)

  // The step re-dispatches under a fresh step_run with no cached farm state,
  // so it reads "In progress…" again, then completes (mock agents are fast)
  // and the item moves on to the next gate.
  await expect(page.locator('.step-card--awaiting')).toContainText('Accept the code', { timeout: 15_000 })
})

// HZ-1079: a step waiting behind other runs names its place in the farm's
// queue (the reply's `position`), on the item page and the Board pill, with
// no failure wording or danger styling — and keeps it across a reload. A
// queued reply with no position (an older farm) still reads plain "Queued".
const POSITIONED = [
  { id: 'QW-60', position: 2, label: 'Queued behind 2 runs' },
  { id: 'QW-61', position: undefined, label: 'Queued' },
]

test('a queued step shows "Queued behind N runs" from the farm queue position, with no failure styling, after a reload too', async ({
  page,
  request,
}) => {
  const db = openDb(DB_PATH)
  const runIds = {}
  try {
    for (const row of POSITIONED) {
      insertItem(db, { id: row.id, title: `E2E fixture — ${row.id} waiting in the queue`, priority: 'Medium', cursor: IMPLEMENT_STEP_INDEX })
      runIds[row.id] = insertStepRun(db, {
        itemId: row.id,
        stepIndex: IMPLEMENT_STEP_INDEX,
        attempt: 1,
        agent: 'Eng',
        status: 'active',
        startedAt: '2026-01-01 00:00:00',
      })
    }
  } finally {
    db.close()
  }
  for (const row of POSITIONED) {
    const res = await request.post('/api/test/run-state', {
      data: { run_id: runIds[row.id], state: 'queued', reason: 'waiting for a free agent slot (3/3 in use)', lane: 'runs', position: row.position },
    })
    expect(res.ok()).toBeTruthy()
  }

  await page.goto('/')
  for (const row of POSITIONED) {
    const card = page.locator('.card').filter({ has: page.locator('.card__id', { hasText: row.id }) })
    await expect(card.locator('.status-pill')).toHaveText(row.label, { timeout: 10_000 })
  }

  for (const row of POSITIONED) {
    await page.goto(`/${row.id.toLowerCase()}`)
    for (const pass of ['first load', 'reload']) {
      if (pass === 'reload') await page.reload()
      const stepCard = page.locator('.step-card', { has: page.locator('.step-card__label', { hasText: 'Specialist agent implements' }) })
      const meta = stepCard.locator('.step-card__meta')
      await expect(stepCard).toHaveClass(/step-card--queued/)
      await expect(meta).toHaveText(new RegExp(`^${row.label} ·`))
      await expect(stepCard).not.toHaveClass(/ran-ahead-failed/)
      await expect(stepCard).not.toContainText(/Failed|never picked up/i)
      await expect(meta).toHaveAttribute('style', /color: var\(--muted\)/)
    }
  }
})
