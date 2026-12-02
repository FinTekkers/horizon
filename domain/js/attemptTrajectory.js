// HZ-983: whether an implement attempt is on a better trajectory than the ones
// before it — the two rules behind the attempts timeline's flags on the item
// page. Pure: no I/O, no env. server/src/attemptTimeline.js hands it each
// attempt's diffs (from GitHub's compare API) and shows what it returns.
//
// A diff here is a list of files, as compare returns them:
//   [{ filename, patch, blobSha, truncated }]
// `patch` is the unified hunk text with no file header; `truncated` marks a
// file GitHub sent without a patch (too large, or binary). Truncated files are
// left out of the revert measure on both sides — a partial patch must never
// count as "restored" or "not restored".
//
// - Reverts attempt k: attempt N's own diff (from the previous attempt's head
//   to its head) restores at least REVERT_THRESHOLD of the lines attempt k's
//   own diff changed. A line is restored when k added it and N removes it, or
//   k removed it and N adds it back, matched per file as a multiset.
// - Same result as attempt k: attempt N leaves the same files with the same
//   blob contents as attempt k, each measured from the default branch.
// For both, k is earlier than N and the latest qualifying k wins.

export const REVERT_THRESHOLD = 0.5

// One hunk's added and removed lines, without their +/- marker. Trailing
// whitespace is ignored, so a re-indented line end still matches.
export function patchLines(patch) {
  const added = []
  const removed = []
  for (const line of String(patch ?? '').split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) added.push(line.slice(1).trimEnd())
    else if (line.startsWith('-')) removed.push(line.slice(1).trimEnd())
  }
  return { added, removed }
}

// file -> { added, removed } for every comparable file in `files`.
export function changedLines(files) {
  const byFile = new Map()
  for (const file of files ?? []) {
    if (!file || typeof file.filename !== 'string' || file.truncated) continue
    byFile.set(file.filename, patchLines(file.patch))
  }
  return byFile
}

function counts(lines) {
  const map = new Map()
  for (const line of lines) map.set(line, (map.get(line) ?? 0) + 1)
  return map
}

// How many of `earlier`'s matched lines `later` takes back: the multiset
// intersection, so a line added twice and removed once restores one.
function overlap(earlierLines, laterLines) {
  const later = counts(laterLines)
  let n = 0
  for (const [line, count] of counts(earlierLines)) n += Math.min(count, later.get(line) ?? 0)
  return n
}

// { restored, changed, ratio } — ratio is null when the earlier diff changed
// no comparable line, so an empty attempt is never "reverted".
export function revertRatio(earlierFiles, laterFiles) {
  const earlier = changedLines(earlierFiles)
  const later = changedLines(laterFiles)
  let restored = 0
  let changed = 0
  for (const [file, { added, removed }] of earlier) {
    changed += added.length + removed.length
    const next = later.get(file)
    if (!next) continue
    restored += overlap(added, next.removed) + overlap(removed, next.added)
  }
  return { restored, changed, ratio: changed === 0 ? null : restored / changed }
}

// rows: [{ attempt, stepFiles }] in attempt order; stepFiles is null when the
// attempt's diff is unknown (no code pushed, or GitHub could not say).
// -> Map(attempt N -> { attempt: k, restored, changed } | null)
export function revertsAttempt(rows) {
  const out = new Map()
  rows.forEach((row, i) => {
    let found = null
    if (row.stepFiles) {
      for (let j = i - 1; j >= 0 && !found; j--) {
        const earlier = rows[j]
        if (!earlier.stepFiles || earlier.attempt >= row.attempt) continue
        const { restored, changed, ratio } = revertRatio(earlier.stepFiles, row.stepFiles)
        if (ratio !== null && ratio >= REVERT_THRESHOLD) found = { attempt: earlier.attempt, restored, changed }
      }
    }
    out.set(row.attempt, found)
  })
  return out
}

// file -> blob sha (or 'removed') for an attempt's whole result against the
// default branch. Every file counts here, truncated or not: a blob sha says
// the content is identical without needing its patch.
export function resultMap(files) {
  const map = new Map()
  for (const file of files ?? []) {
    if (!file || typeof file.filename !== 'string') continue
    map.set(file.filename, file.status === 'removed' ? 'removed' : String(file.blobSha ?? ''))
  }
  return map
}

function sameMap(a, b) {
  if (a.size === 0 || a.size !== b.size) return false
  for (const [file, sha] of a) if (!sha || b.get(file) !== sha) return false
  return true
}

// rows: [{ attempt, resultFiles }] in attempt order; resultFiles null when
// unknown. -> Map(attempt N -> k | null). An empty result never matches.
export function sameResultAs(rows) {
  const out = new Map()
  const maps = rows.map((row) => (row.resultFiles ? resultMap(row.resultFiles) : null))
  rows.forEach((row, i) => {
    let found = null
    if (maps[i]) {
      for (let j = i - 1; j >= 0 && found === null; j--) {
        if (maps[j] && rows[j].attempt < row.attempt && sameMap(maps[i], maps[j])) found = rows[j].attempt
      }
    }
    out.set(row.attempt, found)
  })
  return out
}
