// HZ-1045: GitHub's spelling of "this item changes screens", in one place,
// like autopilotOffLabel.js: the label NAME github.js adds or removes, and the
// read-back the issue sync runs. work_item.ui is the last synced copy of it,
// as autopilot_off is of its label — except that, unlike every other label
// but the lane, it is re-read only until the item passes its first gate
// (uiWork.js applyUiChange).
//
// Direction of dependency: store.js and github.js import this. Neither is
// imported BY this.

export const UI_LABEL = 'ui'

// Matched case-insensitively, so a hand-typed `UI` counts too. Label objects
// or names.
export function uiFromLabels(labels) {
  return (labels || []).some((label) => String(typeof label === 'string' ? label : label?.name || '').toLowerCase() === UI_LABEL)
}
