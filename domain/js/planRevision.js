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

// The rows of a line diff from `oldLines` to `newLines`, in order: each kept
// line once ('eq'), each removed one ('del') and each added one ('add'). The
// 'eq' and 'del' rows give back `oldLines` exactly, and the 'eq' and 'add'
// rows `newLines`. The Revisions panel shows it, and HZ-989's change sets
// store it (domain/js/planChangeSet.js).
export function lineDiff(oldLines, newLines) {
  const n = oldLines.length
  const m = newLines.length
  const lcs = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = oldLines[i] === newLines[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
    }
  }
  const rows = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      rows.push({ op: 'eq', text: oldLines[i++] })
      j++
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) rows.push({ op: 'del', text: oldLines[i++] })
    else rows.push({ op: 'add', text: newLines[j++] })
  }
  while (i < n) rows.push({ op: 'del', text: oldLines[i++] })
  while (j < m) rows.push({ op: 'add', text: newLines[j++] })
  return rows
}
