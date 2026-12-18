// HZ-969 metrics 1-4, on the page: Farm health's Design steps section, drawn
// by the whole FarmHealthPage from a snapshot shaped like GET
// /api/admin/farm-health's (the mock API's fixture, with its design block
// replaced per case).

import { expect, test, afterEach } from 'vitest'
import { render, cleanup, within, screen } from '@testing-library/react'
import { getFarmHealth } from '../api/mockApi'
import FarmHealthPage from './FarmHealthPage'
import { STUDIO_NOT_ANSWERING } from '../../../domain/js/designCanvas.js'

afterEach(cleanup)

const AT = '2026-11-22T10:42:00Z'
const PROBE_FAILED = { state: 'failed', checkedAt: AT, label: 'needs `/design-login`', fresh: true }
const PROJECTS = [
  { name: 'Horizon', file: 'farm/projects/horizon/steps.json', definitions: 'on', design: 'on', label: 'Design the screens', repos: ['FinTekkers/horizon'], labels: [], paths: [] },
  { name: 'UI Service', file: null, definitions: 'on', design: 'off', label: null, repos: [], labels: [], paths: [] },
]
const BASE = {
  status: 'ok',
  chosen: 'studio',
  tool: 'html',
  fallbackFrom: 'studio',
  reason: 'Meta Studio (`meta`) is not installed on this box',
  htmlReady: true,
  htmlReason: null,
  probe: PROBE_FAILED,
  maxAgeS: 7 * 86400,
  projectsStatus: 'ok',
  projects: PROJECTS,
  roundsStatus: 'ok',
  rounds: [],
}

async function renderDesign(design) {
  const data = { ...(await getFarmHealth()), design: { ...BASE, ...design } }
  render(<FarmHealthPage health={{ data, error: null, loading: false }} onRefresh={() => {}} onOpenItem={() => {}} />)
  return screen.getByRole('region', { name: 'Design steps' })
}

const toolLine = (section) => within(within(section).getByRole('region', { name: 'Tool in use' })).getByTestId('farm-health-design-tool')

test('metric 1: Studio chosen with no meta names Studio, Horizon pages and the reason', async () => {
  const section = await renderDesign({})
  expect(toolLine(section).textContent).toBe('Studio chosen, meta not installed → drawing Horizon pages')
  const tool = within(section).getByRole('region', { name: 'Tool in use' })
  expect(tool.textContent).toContain('Meta Studio (meta) is not installed on this box')
  expect(tool.textContent).toContain('Rounds useHorizon pages')
})

test('metric 1: a missing capture worker is said on the tool row', async () => {
  const section = await renderDesign({ htmlReady: false, htmlReason: 'the farm capture worker is not installed (cd farm/capture && npm ci)' })
  expect(toolLine(section).textContent).toContain('but the capture worker is missing')
  expect(within(section).getByRole('region', { name: 'Tool in use' }).textContent).toContain('the farm capture worker is not installed')
})

test('metric 2: a failed probe shows its time and label, and the tool row never reads Claude Design', async () => {
  const section = await renderDesign({ chosen: 'claude', fallbackFrom: 'claude', reason: 'the Claude Design probe failed: needs `/design-login`' })
  const probe = within(section).getByRole('region', { name: 'Claude Design probe' })
  expect(probe.textContent).toContain('22 Nov, 10:42 UTC')
  expect(probe.textContent).toContain('needs /design-login')
  expect(within(probe).getByText('Failed')).toBeTruthy()
  expect(toolLine(section).textContent).toBe('Claude chosen, probe failed → drawing Horizon pages')
  expect(toolLine(section).textContent).not.toContain('Claude Design')
})

test('metric 2: a stale probe reads older than 7 days, and the tool row never reads Claude Design', async () => {
  const section = await renderDesign({
    chosen: 'claude',
    fallbackFrom: 'claude',
    reason: 'the Claude Design probe on this box is out of date; run it again',
    probe: { state: 'passed', checkedAt: '2026-11-13T14:10:00Z', label: null, fresh: false },
  })
  const probe = within(section).getByRole('region', { name: 'Claude Design probe' })
  expect(probe.textContent).toContain('13 Nov, 14:10 UTC')
  expect(probe.textContent).toContain('older than 7 days')
  expect(toolLine(section).textContent).not.toContain('Claude Design')
})

test('metric 2: a fresh passed probe with claude chosen reads Claude Design', async () => {
  const section = await renderDesign({
    chosen: 'claude',
    tool: 'claude',
    fallbackFrom: null,
    reason: null,
    probe: { state: 'passed', checkedAt: '2026-11-20T09:00:00Z', label: null, fresh: true },
  })
  expect(toolLine(section).textContent).toBe('Claude chosen → drawing with Claude Design')
})

test('metric 3: the design project lists its repo and the other reads off', async () => {
  const section = await renderDesign({})
  const projects = within(section).getByRole('region', { name: 'Projects with the design sub-step' })
  const [horizon, ui] = within(projects).getAllByRole('row').slice(1)
  expect(horizon.textContent).toContain('FinTekkers/horizon')
  expect(within(horizon).getByText('On')).toBeTruthy()
  expect(within(ui).getByText('Off')).toBeTruthy()
  expect(ui.textContent).not.toContain('FinTekkers/horizon')
  expect(projects.textContent).toContain('1 of 2 on')
})

test('metric 4: rounds read ran and skipped with item, tool and why; none reads No design rounds yet', async () => {
  let section = await renderDesign({
    rounds: [
      { itemId: 'HZ-969', round: 1, kind: 'run', tool: 'html', fallbackFrom: 'studio', why: '`meta` not installed', at: '2026-11-22T12:31:00Z' },
      { itemId: 'US-327', round: 1, kind: 'skip', tool: null, fallbackFrom: null, why: 'No UI change', at: '2026-11-22T11:05:00Z' },
    ],
  })
  const rounds = within(section).getByRole('region', { name: 'Last design rounds' })
  const [ran, skipped] = within(rounds).getAllByRole('row').slice(1)
  expect(within(ran).getByRole('link', { name: 'HZ-969' })).toBeTruthy()
  expect(ran.textContent).toContain('Horizon page')
  expect(ran.textContent).toContain('fell back from Studio')
  expect(within(ran).getByText('Ran')).toBeTruthy()
  expect(ran.textContent).toContain('meta not installed')
  expect(within(skipped).getByRole('link', { name: 'US-327' })).toBeTruthy()
  expect(skipped.textContent).toContain('None')
  expect(within(skipped).getByText('Skipped')).toBeTruthy()
  expect(skipped.textContent).toContain('No UI change')
  cleanup()

  section = await renderDesign({ rounds: [] })
  expect(within(within(section).getByRole('region', { name: 'Last design rounds' })).getByText('No design rounds yet.')).toBeTruthy()
})

test('an unknown design reading reads Design status unknown in this section only', async () => {
  const section = await renderDesign({ status: 'unknown', chosen: null, tool: null, fallbackFrom: null, probe: {} })
  expect(section.textContent).toContain('Design status unknown')
  expect(screen.getByRole('region', { name: 'Overall' })).toBeTruthy()
  expect(screen.getByRole('region', { name: 'Services' })).toBeTruthy()
})

// HZ-1033 metric 5: with FARM_DESIGN_BACKEND unset the tool card shows the
// waterfall — the tool rounds use now and each earlier tool with its reason.
test('metric 5: a waterfall ending on Horizon pages names the tool and both skip reasons', async () => {
  const section = await renderDesign({
    chosen: 'waterfall',
    tool: 'html',
    fallbackFrom: 'claude',
    skipped: [
      { tool: 'claude', code: 'claude_probe_stale' },
      { tool: 'studio', code: 'studio_not_installed' },
    ],
    reason: null,
    probe: { state: 'passed', checkedAt: '2026-11-13T14:10:00Z', label: null, fresh: false },
  })
  expect(within(section).getByText('On, drawing Horizon pages')).toBeTruthy()
  expect(toolLine(section).textContent).toBe('Waterfall → Claude Design and Studio skipped → drawing Horizon pages')
  const tool = within(section).getByRole('region', { name: 'Tool in use' })
  const rungs = within(within(tool).getByRole('list', { name: 'Design tools in order' })).getAllByRole('listitem')
  expect(rungs.map((li) => li.textContent)).toEqual([
    '1Claude DesignSkipped: the Claude Design probe on this box is out of date',
    '2StudioSkipped: Meta Studio (meta) is not installed on this box',
    '3Horizon pageRounds use this now',
  ])
  expect(tool.textContent).toContain('FARM_DESIGN_BACKEND is unset (unset means the waterfall)')
  expect(tool.textContent).toContain('Run the Claude Design probe again; a pass turns it on for 7 days.')
  const probe = within(section).getByRole('region', { name: 'Claude Design probe' })
  expect(probe.textContent).toContain('No, because it is older than 7 days')
})

test('metric 5: a waterfall drawing with Claude Design marks the later tools not reached', async () => {
  const section = await renderDesign({
    chosen: 'waterfall',
    tool: 'claude',
    fallbackFrom: null,
    skipped: [],
    reason: null,
    probe: { state: 'passed', checkedAt: '2026-11-20T09:00:00Z', label: null, fresh: true },
  })
  expect(within(section).getByText('On, drawing with Claude Design')).toBeTruthy()
  expect(toolLine(section).textContent).toBe('Waterfall → drawing with Claude Design')
  const rungs = within(within(section).getByRole('list', { name: 'Design tools in order' })).getAllByRole('listitem')
  expect(rungs.map((li) => li.textContent)).toEqual([
    '1Claude DesignRounds use this now · probe passed 20 Nov, 09:00 UTC',
    '2StudioNot reached',
    '3Horizon pageNot reached · ready',
  ])
})

test('a waterfall round in the history names the tools it skipped', async () => {
  const section = await renderDesign({
    rounds: [{ itemId: 'HZ-1033', round: 1, kind: 'run', tool: 'studio', fallbackFrom: null, skipped: ['claude_probe_missing'], why: 'b', at: '2026-11-22T12:31:00Z' }],
  })
  const [row] = within(within(section).getByRole('region', { name: 'Last design rounds' })).getAllByRole('row').slice(1)
  expect(row.textContent).toContain('skipped Claude Design')
  expect(row.textContent).not.toContain('fell back')
})

// ---- HZ-1046: whether each tool can run here, and the Studio check ----

const WATERFALL = { chosen: 'waterfall', tool: 'claude', fallbackFrom: null, reason: null, skipped: [], probe: { state: 'passed', checkedAt: AT, label: null, fresh: true } }
const tools = (studio) => [
  { tool: 'claude', available: true, code: null },
  studio,
  { tool: 'html', available: true, code: null },
]
const rungText = (section, tool) => within(section).getByTestId(`farm-health-design-rung-${tool}`).querySelector('.farm-health__rung-state').textContent

test('HZ-1046: with Claude Design in use, a rung not reached says whether its tool can run here', async () => {
  let section = await renderDesign({ ...WATERFALL, tools: tools({ tool: 'studio', available: false, code: 'studio_not_installed' }), studio: { state: 'not_installed', checkedAt: null } })
  expect(rungText(section, 'studio')).toBe("Not reached · can't run here: Meta Studio (meta) is not installed on this box")
  expect(rungText(section, 'html')).toBe('Not reached · can run here')
  expect(within(section).getByTestId('farm-health-design-rung-studio').className).toContain('farm-health__rung--cant')
  cleanup()
  section = await renderDesign({ ...WATERFALL, tools: tools({ tool: 'studio', available: true, code: null }), studio: { state: 'answers', checkedAt: '2026-11-22T10:39:00Z' } })
  expect(rungText(section, 'studio')).toBe('Not reached · can run here · Studio answers (checked 22 Nov, 10:39 UTC)')
  expect(within(section).getByTestId('farm-health-design-rung-studio').className).toContain('farm-health__rung--can')
})

test('HZ-1046: Studio in use but not answering turns the badge amber; the rung shows the state and time', async () => {
  for (const state of STUDIO_NOT_ANSWERING) {
    const section = await renderDesign({
      ...WATERFALL,
      tool: 'studio',
      skipped: [{ tool: 'claude', code: 'claude_probe_missing' }],
      tools: tools({ tool: 'studio', available: true, code: null }),
      studio: { state, checkedAt: '2026-11-22T10:37:00Z' },
    })
    const badge = within(section).getByText('Studio is not answering; design rounds may fail')
    expect(badge.className).toContain('farm-health__design-badge--amber')
    expect(rungText(section, 'studio')).toContain('(checked 22 Nov, 10:37 UTC)')
    expect(within(section).getByTestId('farm-health-design-rung-studio').className).toContain('farm-health__rung--amber')
    cleanup()
  }
  // The same answer while Claude Design is in use leaves the badge green.
  const section = await renderDesign({ ...WATERFALL, tools: tools({ tool: 'studio', available: true, code: null }), studio: { state: 'refused', checkedAt: AT } })
  expect(within(section).queryByText('Studio is not answering; design rounds may fail')).toBeNull()
})

test('HZ-1046: a pinned box lists every tool on this box', async () => {
  const section = await renderDesign({
    chosen: 'html',
    tool: 'html',
    fallbackFrom: null,
    reason: null,
    tools: [
      { tool: 'claude', available: false, code: 'claude_probe_stale' },
      { tool: 'studio', available: true, code: null },
      { tool: 'html', available: true, code: null },
    ],
    studio: { state: 'answers', checkedAt: '2026-11-22T10:39:00Z' },
  })
  const list = within(section).getByRole('list', { name: 'Tools on this box' })
  expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
    "Claude DesignCan't run here: the Claude Design probe on this box is out of date",
    'StudioCan run here · Studio answers (checked 22 Nov, 10:39 UTC)',
    'Horizon pageCan run here',
  ])
})
