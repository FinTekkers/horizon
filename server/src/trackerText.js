// HO-875: the text every Tracker adapter writes the same way — moved out of
// github.js unchanged so the sl adapter (backends/slTracker.js) shares one
// copy instead of a duplicate that could drift. A leaf: it imports nothing.

// Every comment Horizon posts carries this marker in its footer, so comment
// ingestion (GitHub's and sl's) can skip Horizon's own text.
export const HORIZON_FOOTER = 'posted by Horizon_'

// HZ-921: heads the one Effort & cost stats comment on an item's tracker
// record (server/src/statsComment.js). Each adapter's upsertStatsComment finds
// that comment by it, so a re-post never adds a second one.
export const STATS_MARKER = '<!-- horizon-stats v1 -->'

// An item's body in Horizon's section format. Inverse of parseIssueBody in
// store.js.
export function composeIssueBody({ outcome, metric, guardrails }) {
  return [
    '## Outcome',
    outcome.trim(),
    '',
    '## Success metric',
    metric.trim(),
    '',
    '## Guardrails',
    guardrails?.trim() || '_Defaults apply (tests, linters, e2e must pass)._',
  ].join('\n')
}

// HZ-990: the body with whole sections replaced — { field: { before, after } }
// for desc ('## Outcome'), metric and guardrails. A change set's edit adds and
// drops lines, so it is spliced section by section, unlike the caretaker's
// line edits: every other byte of the body stays as it was. Each named section
// must appear exactly once and still read `before` (whitespace at its ends
// aside), else { ok: false, code: 'stale_body' } and nothing is changed.
const SECTION_HEADINGS = { desc: 'outcome', metric: 'success metric', guardrails: 'guardrails' }
export function spliceIssueSections(body, sections) {
  const lines = String(body ?? '').split('\n')
  const headingOf = (line) => (/^##\s/.test(line) ? line.replace(/^##\s+/, '').trim().toLowerCase() : null)
  const replacements = []
  for (const [field, { before, after }] of Object.entries(sections)) {
    const heading = SECTION_HEADINGS[field]
    const starts = lines.flatMap((line, i) => (headingOf(line) === heading ? [i + 1] : []))
    if (starts.length !== 1) return { ok: false, code: 'stale_body', detail: `the issue body has no single ${field} section` }
    let end = starts[0]
    while (end < lines.length && headingOf(lines[end]) === null) end++
    const current = lines.slice(starts[0], end).join('\n').replace(/\r/g, '').trim()
    if (current !== String(before ?? '').trim()) return { ok: false, code: 'stale_body', detail: `the ${field} section has changed since the proposal` }
    const text = String(after ?? '').trim().split('\n')
    replacements.push({ start: starts[0], end, text: end < lines.length ? [...text, ''] : text })
  }
  for (const { start, end, text } of replacements.sort((a, b) => b.start - a.start)) lines.splice(start, end - start, ...text)
  return { ok: true, body: lines.join('\n') }
}
