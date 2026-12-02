// HZ-547 metric lines 1, 3 and 4: a closed Plan's filed items through the real
// server. The item page's "From Plan" pill opens the board filtered to that
// Plan (its open items, with the chip). The filter survives a reload. Clearing
// the chip drops `plan=` from the URL, and a reload does not bring it back.
// At 390px the board with the Plan picker, the board with the chip, a card
// with the From Plan chip and the item page with the pill all fit with no
// sideways scroll. HZ-934: a second Plan's title is over 100 characters, so
// the picker's longest option would widen the page without its viewport cap.
//
// Its own fixtures, seeded straight into the DB: a closed Plan that filed two
// open items (paused, so no mock agent moves them) and one closed item, and a
// closed Plan with a long title that filed one closed item.

import { test, expect, waitForFonts } from '../fixtures/test-base.js'
import { openDb, insertItem, insertSpawn } from '../fixtures/seed.js'
import { endIndex, requiredStepIndex } from '../../domain/js/lifecycle.js'
import { filtersDialog, openFilters } from '../fixtures/board-filters.js'

const DB_PATH = process.env.HORIZON_E2E_DB
const PLAN = 'PF-PLAN'
const PLAN_TITLE = 'E2E fixture — adjusted cost basis'
// HZ-934: a second closed Plan with a 100+ character title, so the picker has
// a long option. It filed one closed item, which planProgress needs to list it.
const LONG_PLAN = 'PF-LONG'
const LONG_PLAN_TITLE = 'E2E fixture — adjusted cost basis for every lot held across all taxable and retirement accounts this year'
const LONG_CHILD = 'PF-LONG-1'
const OPEN = ['PF-1', 'PF-2']
const CLOSED = 'PF-3'
const PHONE = { width: 390, height: 844 }

test.beforeAll(() => {
  const db = openDb(DB_PATH)
  try {
    // beforeAll re-runs in a fresh worker after a failed test; seed once.
    if (db.prepare('SELECT 1 FROM work_item WHERE id = ?').get(PLAN)) return
    insertItem(db, { id: PLAN, title: PLAN_TITLE, cursor: endIndex('plan'), kind: 'plan' })
    const intake = requiredStepIndex('Approve & prioritize this work')
    for (const id of OPEN) insertItem(db, { id, title: `E2E fixture — filed item ${id}`, cursor: intake, paused: 1 })
    insertItem(db, { id: CLOSED, title: 'E2E fixture — filed item already shipped', cursor: endIndex('change') })
    ;[...OPEN, CLOSED].forEach((childId, seq) => insertSpawn(db, { parentId: PLAN, childId, requestKey: 'plan:pf', seq }))
    insertItem(db, { id: LONG_PLAN, title: LONG_PLAN_TITLE, cursor: endIndex('plan'), kind: 'plan' })
    insertItem(db, { id: LONG_CHILD, title: 'E2E fixture — filed item of the long Plan', cursor: endIndex('change') })
    insertSpawn(db, { parentId: LONG_PLAN, childId: LONG_CHILD, requestKey: 'plan:pf-long', seq: 0 })
  } finally {
    db.close()
  }
})

// HZ-984: the Plan picker and its chip live in the Filters popover; the
// board shows the choice as a removable chip in the Active filters row.
const planChip = (page) => page.locator('.board__plan-chip')
const planFilterChip = (page) => page.getByRole('group', { name: 'Active filters' }).locator('.board__chip-label', { hasText: /^Plan: / })
const closeFilters = (page) => filtersDialog(page).getByRole('button', { name: 'Done' }).click()
const cardIds = async (page) => (await page.locator('.card .card__id').allTextContents()).sort()
const planParam = (page) => new URL(page.url()).searchParams.get('plan')

async function expectFilteredBoard(page) {
  await expect(planFilterChip(page)).toHaveText(`Plan: ${PLAN}`)
  await openFilters(page)
  await expect(planChip(page)).toHaveText(`${PLAN} · ${PLAN_TITLE} ×`)
  await closeFilters(page)
  await expect(page.locator('.card .card__id')).toHaveCount(OPEN.length)
  expect(await cardIds(page)).toEqual(OPEN)
  expect(planParam(page)).toBe(PLAN)
}

async function expectNoSideScroll(page) {
  await waitForFonts(page)
  const { scroll, client } = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
  }))
  expect(scroll).toBeLessThanOrEqual(client)
}

test("the pill opens the closed Plan's board, which survives a reload until the chip is cleared", async ({ page }) => {
  await page.goto(`/${OPEN[0].toLowerCase()}`)
  const pill = page.getByRole('link', { name: `From Plan ${PLAN} · 1 of 3 done` })
  await expect(pill).toBeVisible()
  await pill.click()
  await expectFilteredBoard(page)
  await expect(page.locator('.board__meta')).toHaveText(`2 of 2 open items from Plan ${PLAN}`)

  await page.reload()
  await expectFilteredBoard(page)

  await openFilters(page)
  await page.getByRole('button', { name: 'Clear the Plan filter' }).click()
  await expect(planChip(page)).toHaveCount(0)
  await closeFilters(page)
  await expect(planFilterChip(page)).toHaveCount(0)
  expect(planParam(page)).toBeNull()
  await page.reload()
  await openFilters(page)
  await expect(page.getByRole('combobox', { name: 'Plan' })).toBeVisible()
  await expect(planChip(page)).toHaveCount(0)
  expect(planParam(page)).toBeNull()
})

test('at 390px the picker, the chip, the card chip and the pill fit with no sideways scroll', async ({ page }) => {
  expect(LONG_PLAN_TITLE.length).toBeGreaterThan(100)
  await page.setViewportSize(PHONE)
  await page.goto('/')
  await openFilters(page)
  await expect(page.getByRole('combobox', { name: 'Plan' }).getByRole('option', { name: `${LONG_PLAN} · ${LONG_PLAN_TITLE}` })).toHaveCount(1)
  await expectNoSideScroll(page)
  await closeFilters(page)

  await page.goto(`/?plan=${PLAN}`)
  await expectFilteredBoard(page)
  await expect(page.getByRole('link', { name: `From Plan ${PLAN}`, exact: true }).first()).toBeVisible()
  await expectNoSideScroll(page)

  await page.goto(`/${OPEN[0].toLowerCase()}`)
  await expect(page.getByRole('link', { name: `From Plan ${PLAN} · 1 of 3 done` })).toBeVisible()
  await expectNoSideScroll(page)
})
