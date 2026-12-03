// HZ-984: the board's filters live behind one Filters button. These helpers
// open its popover (if it is not open yet) and reach a control inside it, so
// a test reads as the click path a person takes.

import { fireEvent, screen, within } from '@testing-library/react'

export function openFilters() {
  const open = screen.queryByRole('dialog', { name: 'Filters' })
  if (open) return within(open)
  fireEvent.click(screen.getByRole('button', { name: /^Filters/ }))
  return within(screen.getByRole('dialog', { name: 'Filters' }))
}

// A "Show" checklist row by its label (the row's count follows the label).
export function showRow(label) {
  return openFilters().getByRole('checkbox', { name: (name) => name === label || name.startsWith(`${label} `) })
}

export function toggleShow(label) {
  fireEvent.click(showRow(label))
}

// A Priority, Kind or Plan control inside the popover.
export function popoverChip(group, name) {
  return within(openFilters().getByRole('group', { name: group })).getByRole('button', { name })
}

export function choosePlan(id) {
  fireEvent.change(openFilters().getByRole('combobox', { name: 'Plan' }), { target: { value: id } })
}

export function filtersButton() {
  return screen.getByRole('button', { name: /^Filters/ })
}
