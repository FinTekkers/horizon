import { test, expect } from '../fixtures/test-base.js'
import { showRow, openFilters, toggleShow } from '../fixtures/board-filters.js'

test('board renders phase columns and seeded work items', async ({ page }) => {
  await page.goto('/')

  for (const name of ['Plan', 'Technical Plan', 'Execute', 'Deploy', 'Review']) {
    await expect(page.locator('.col__name', { hasText: new RegExp(`^${name}$`) })).toBeVisible()
  }

  await expect(page.getByText('E2E fixture — awaiting intake gate')).toBeVisible()
  await expect(page.getByText('E2E fixture — mid technical plan')).toBeVisible()

  // Closed items are hidden by default (HZ-143) — the Filters popover's
  // Closed row counts them and ticking it shows them (HZ-984).
  await expect(page.getByText('E2E fixture — already closed')).toHaveCount(0)
  await openFilters(page)
  await expect(showRow(page, 'Closed')).not.toBeChecked()
  await toggleShow(page, 'Closed')
  await expect(page.getByText('E2E fixture — already closed')).toBeVisible()
})
