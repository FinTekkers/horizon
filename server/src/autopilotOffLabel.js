// GitHub's spelling of "Autopilot is off for this item" (HZ-544), in one
// place, like priorityLabels.js and kindLabels.js: the label NAME github.js
// adds or removes, and the read-back the issue sync runs on every webhook and
// poll. On a GitHub item the label is the only stored state —
// work_item.autopilot_off is the last sync's copy of it, as `priority` is of
// the priority label. HZ-1049: on a Task-backed (sl) item the row is the
// state; the Task's label only seeds it at filing (store.recordTask).
//
// Direction of dependency: store.js and github.js import this. Neither is
// imported BY this.

export const AUTOPILOT_OFF_LABEL = 'autopilot-off'

// Matched case-insensitively, so a hand-typed `Autopilot-Off` counts too.
export function autopilotOffFromLabels(labels) {
  return (labels || []).some((label) => String(label?.name || '').toLowerCase() === AUTOPILOT_OFF_LABEL)
}

// HZ-1049: the activity line for either path — the GitHub sync names the
// label it read, a Task-backed item's toggle (store.setItemAutopilotOff) has
// none — so both say the same thing.
export function autopilotOffEventText(off, label = null) {
  const text = off ? 'Autopilot turned off for this item' : 'Autopilot handed this item back'
  if (!label) return text
  return off ? `${text} (label ${label})` : `${text} (label ${label} removed)`
}
