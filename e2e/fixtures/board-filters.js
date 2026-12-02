import { expect } from '@playwright/test'

// HZ-984: the board's filters live behind one Filters button. These open its
// popover and reach a control inside it, the way a person clicks.

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export const filtersButton = (page) => page.getByRole('button', { name: /^Filters/ })
export const filtersDialog = (page) => page.getByRole('dialog', { name: 'Filters' })

export async function openFilters(page) {
  const dialog = filtersDialog(page)
  if (!(await dialog.isVisible())) await filtersButton(page).click()
  await expect(dialog).toBeVisible()
  return dialog
}

// A "Show" checklist row; its accessible name is the label, then its count.
export function showRow(page, label) {
  return filtersDialog(page).getByRole('checkbox', { name: new RegExp(`^${escape(label)}( \\d+)?$`) })
}

// Tick or untick one Show row, then press Done.
export async function toggleShow(page, label) {
  await openFilters(page)
  await showRow(page, label).click()
  await filtersDialog(page).getByRole('button', { name: 'Done' }).click()
  await expect(filtersDialog(page)).toHaveCount(0)
}

// A Priority or Kind chip inside the popover.
export function popoverChip(page, group, name) {
  return filtersDialog(page).getByRole('group', { name: group }).getByRole('button', { name, exact: true })
}
