// HZ-335: a card held up by an open dependency reads Blocked, names its
// blocker as a link inside the card, and fits the card in desktop and phone
// layouts (light only, HZ-924: dark is the screenshot capture's). Read-only:
// global-setup.js seeds DEP-2 (at implement) depending on DEP-1;
// 13-dependencies.spec.js reads the same edge.

import { test, expect, waitForFonts } from '../fixtures/test-base.js'
import { openDb, insertItem, insertDependency } from '../fixtures/seed.js'
import { filtersDialog, openFilters, showRow, toggleShow } from '../fixtures/board-filters.js'

const DB_PATH = process.env.HORIZON_E2E_DB

// HZ-467: a change item plans while its dependency is open, so one at the
// intake gate is not Blocked — but the edge stays listed and removable.
test.beforeAll(() => {
  const db = openDb(DB_PATH)
  try {
    insertItem(db, { id: 'DEPPLAN-1', title: 'E2E fixture — open blocker of a planning item', cursor: 6 })
    insertItem(db, { id: 'DEPPLAN-2', title: 'E2E fixture — plans past its open blocker', cursor: 3 })
    insertDependency(db, { itemId: 'DEPPLAN-2', dependsOnId: 'DEPPLAN-1' })
  } finally {
    db.close()
  }
})

const PHONE = { width: 375, height: 667 }

const card = (page, id) => page.locator('.card', { has: page.locator('.card__id', { hasText: new RegExp(`^${id}$`) }) })

test('a blocked card reads Blocked and keeps its blocker link inside the card in desktop and phone layouts', async ({
  page,
}) => {
  await page.goto('/')
  const blocked = card(page, 'DEP-2')

  async function expectLayout(label) {
    await blocked.scrollIntoViewIfNeeded()
    await expect(blocked.locator('.status-pill'), label).toHaveText('Blocked')
    await expect(blocked.locator('.status-pill'), label).toBeVisible()
    await expect(blocked.getByRole('button', { name: 'Pause work' }), label).toHaveCount(0)
    await expect(blocked.locator('.card__elapsed'), label).toHaveCount(0)
    const link = blocked.locator('.dep-pill--blocked').getByRole('link', { name: 'DEP-1' })
    await expect(link, label).toBeVisible()
    await waitForFonts(page)
    const cardBox = await blocked.boundingBox()
    const linkBox = await link.boundingBox()
    expect(linkBox.x, `${label}: link starts outside the card`).toBeGreaterThanOrEqual(cardBox.x)
    expect(linkBox.y, `${label}: link starts outside the card`).toBeGreaterThanOrEqual(cardBox.y)
    expect(linkBox.x + linkBox.width, `${label}: link ends outside the card`).toBeLessThanOrEqual(cardBox.x + cardBox.width)
    expect(linkBox.y + linkBox.height, `${label}: link ends outside the card`).toBeLessThanOrEqual(cardBox.y + cardBox.height)
    const { scroll, client } = await blocked.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }))
    expect(scroll, `${label}: card overflows horizontally`).toBeLessThanOrEqual(client)
  }

  await expectLayout('desktop')

  await page.setViewportSize(PHONE)
  // HZ-586: a phone shows one column at a time; DEP-2's is Execute.
  await page.getByRole('tab', { name: /^Execute, / }).click()
  await expectLayout('phone')
})

test("board: the Blocked by dependencies filter, and a planning item's open blocker", async ({ page }) => {
  // HZ-669: the off-by-default Blocked by dependencies filter hides held cards,
  // counts them, survives a reload, and its chip turns it back off.
  await test.step('the Blocked by dependencies filter hides blocked cards, stays on after a reload, and its chip turns it off', async () => {
    await page.goto('/')
    const bar = page.getByRole('group', { name: 'Active filters' })
    const hidingChip = bar.locator('.board__chip-label', { hasText: /^Hiding blocked$/ })
    await expect(card(page, 'DEP-2')).toBeVisible()
    await expect(hidingChip).toHaveCount(0)

    async function expectFilterOn() {
      await expect(card(page, 'DEP-2')).toHaveCount(0)
      await expect(card(page, 'DEPPLAN-2')).toBeVisible()
      // Other specs seed blocked items too; the row counts at least DEP-2.
      await openFilters(page)
      await expect(showRow(page, 'Blocked by a dependency')).not.toBeChecked()
      await expect(showRow(page, 'Blocked by a dependency')).toHaveAccessibleName(/^Blocked by a dependency [1-9]\d*$/)
      await filtersDialog(page).getByRole('button', { name: 'Done' }).click()
      await expect(hidingChip).toHaveCount(1)
    }

    try {
      // HZ-984: on means show, so unticking the row hides blocked cards.
      await toggleShow(page, 'Blocked by a dependency')
      await expectFilterOn()

      await page.reload()
      await expectFilterOn()

      await bar.getByRole('button', { name: 'Remove Hiding blocked filter' }).click()
      await expect(card(page, 'DEP-2')).toBeVisible()
      await expect(hidingChip).toHaveCount(0)
    } finally {
      // Leave the shared board as other specs expect it.
      await page.evaluate(() => localStorage.removeItem('horizon_board_filters_v2'))
    }
  })

  await test.step('a planning item with an open blocker is not Blocked, and keeps its blocker link and remove control', async () => {
    await page.goto('/')
    const planning = page.locator('.card', { hasText: 'E2E fixture — plans past its open blocker' })

    async function expectCard() {
      await planning.scrollIntoViewIfNeeded()
      await expect(planning.locator('.status-pill')).toBeVisible()
      await expect(planning.locator('.status-pill')).not.toHaveText('Blocked')
      await expect(planning.locator('.dep-pill--blocked').getByRole('link', { name: 'DEPPLAN-1' })).toBeVisible()
    }
    async function expectItemPage() {
      await expect(page.locator('.tracker__id')).toHaveText('DEPPLAN-2')
      await expect(page.locator('.tracker__status')).not.toHaveText('Blocked')
      await expect(page.locator('.dep-detail__id')).toHaveText('DEPPLAN-1')
      await expect(page.getByRole('button', { name: 'Remove dependency on DEPPLAN-1' })).toBeVisible()
    }

    await expectCard()
    await planning.locator('.card__title').click()
    await expectItemPage()

    await page.reload()
    await expectItemPage()
    await page.getByRole('button', { name: 'Back to board' }).click()
    await expectCard()
  })
})
