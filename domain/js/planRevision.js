// HZ-988: a Plan's revisions — each change of direction on its outcome,
// changes list, metric and guardrails (server/src/planRevision.js). This is
// the one diff between two revisions. The server stores its result with each
// revision, so a revision's diff is a fact frozen at write time; the UI shows
// that stored diff and never works one out.

// The four fields a revision records, in display order.
export const PLAN_REVISION_FIELDS = ['outcome', 'changes', 'metric', 'guardrails']

const sameValue = (a, b) =>
  Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((x, i) => x === b[i]) : a === b

// The fields that differ between `prev` and `next`, each as { old, new }: {}
// when nothing changed. `changes` compares element by element, so a reorder
// is a change.
export function diffPlanFields(prev, next) {
  const diff = {}
  for (const field of PLAN_REVISION_FIELDS) {
    if (!sameValue(prev[field], next[field])) diff[field] = { old: prev[field], new: next[field] }
  }
  return diff
}
