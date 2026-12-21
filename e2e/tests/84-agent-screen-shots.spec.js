// HZ-993 metric line 2: the Agent screen's five stages from the design canvas —
// empty, drafting, Plan created, filing a subset, applying a change set — are
// the `agent-*` screens in .horizon/screenshots.json, each at the desktop and
// phone viewports in light and dark: 20 shots, whose baselines the farm's
// capture keeps. HZ-1057 adds `agent-turn-failed`, a stored thread with two
// failed turns named by their cause, the last a No reply with its Retry: 24. Each shot is loaded the way farm/capture/worker.mjs loads it
// (`load`, then the screen's own waitFor) and its anchors are then read once,
// with no auto-wait, so a waitFor that settles before the data would fail
// here. Both themes are checked, as each shot's theme is part of its baseline.
//
// The rows are fixtures/agent-screens-seed.js's, as e2e/screenshots/seed.mjs
// seeds them for the capture. Stage 5's revision 2 and its change set are
// recorded through the real route, as the capture's seed records them through
// the same server code. The spec sets its own gate PIN: earlier specs rotate
// the shared one.

import { readFileSync } from 'node:fs'
import { test, expect, verifySharedSession } from '../fixtures/test-base.js'
import { openDb, setGatePinDirect } from '../fixtures/seed.js'
import { seedAgentScreens, AGENT_CHANGE_SET_PLAN, AGENT_PROJECT, AGENT_PROJECT_ID, FAILED_PROJECT, FAILED_TURNS, FILE_PLAN, MEMBERS } from '../fixtures/agent-screens-seed.js'

const DB_PATH = process.env.HORIZON_E2E_DB
const ADMIN_EMAIL = 'admin@example.com'
const GATE_PIN = '993417'
const CONFIG = JSON.parse(readFileSync(new URL('../../.horizon/screenshots.json', import.meta.url), 'utf8'))
const VIEWPORTS = Object.fromEntries(CONFIG.viewports.map((v) => [v.name, { width: v.width, height: v.height }]))
const STAGES = ['agent-empty', 'agent-drafting', 'agent-plan-created', 'agent-file-subset', 'agent-change-set', 'agent-turn-failed']

const pane = (page) => page.getByRole('complementary', { name: 'Plan' })
const tab = (page, name) => page.getByRole('tab', { name: new RegExp(`^${name}`), selected: true })

// Every locator must be visible the moment the screen's waitFor is.
const ANCHORS = {
  'agent-empty': (page, viewport) => [
    page.getByRole('note', { name: `Project: ${AGENT_PROJECT}` }),
    page.getByRole('button', { name: 'Draft a Plan' }),
    viewport === 'phone' ? tab(page, 'Conversation') : pane(page).getByText('No Plan in this conversation'),
  ],
  'agent-drafting': (page, viewport) => [
    page.getByRole('region', { name: 'Proposed Plan' }).getByRole('button', { name: 'Create Plan' }),
    page.getByRole('region', { name: 'Proposed Plan' }).getByText('Starts at revision 1, first gate: Approve & prioritize'),
    viewport === 'phone' ? tab(page, 'Conversation') : pane(page).getByText('Not saved'),
  ],
  'agent-plan-created': (page, viewport) => [
    pane(page).getByText('Revision 1', { exact: true }),
    pane(page).getByText('Gate 1 of 4 · Approve & prioritize'),
    pane(page).getByText('3 held · 0 filed'),
    viewport === 'phone' ? tab(page, 'Plan') : page.getByText('Talk to the agent about AW-40'),
  ],
  'agent-file-subset': (page, viewport) => [
    page.getByRole('dialog', { name: `File items from ${FILE_PLAN}` }).getByLabel('Gate PIN'),
    page.getByRole('checkbox', { name: 'File #3' }),
    page.getByRole('button', { name: 'File 3 items' }),
    ...(viewport === 'phone' ? [page.locator('.composer--sheet .composer__grab')] : []),
  ],
  'agent-change-set': (page, viewport) => [
    page.getByRole('region', { name: 'Change set' }).getByRole('button', { name: 'Apply change set…' }),
    page.getByRole('region', { name: 'Change set' }).getByText(`${MEMBERS[1]}: Saved addresses on the account page`),
    viewport === 'phone' ? page.getByRole('tab', { name: 'Plan, 2 proposed changes' }) : pane(page).getByText('2 proposed changes'),
  ],
  'agent-turn-failed': (page) => [
    page.getByRole('note', { name: `Project: ${FAILED_PROJECT}` }),
    page.getByText(FAILED_TURNS[0][1], { exact: true }),
    page.getByRole('alert').filter({ hasText: 'The agent is not running' }).getByText('agent_not_running', { exact: true }),
    page.getByRole('alert').filter({ hasText: 'No reply after 10 minutes' }).getByRole('button', { name: 'Retry' }),
  ],
}

const shots = CONFIG.screens
  .filter((screen) => STAGES.includes(screen.name))
  .flatMap((screen) =>
    (screen.viewports || Object.keys(VIEWPORTS)).flatMap((viewport) => (screen.themes || CONFIG.themes).map((theme) => ({ screen, viewport, theme }))),
  )

test.beforeAll(() => {
  const db = openDb(DB_PATH)
  try {
    setGatePinDirect(db, ADMIN_EMAIL, GATE_PIN)
    // beforeAll re-runs in a fresh worker after a failed test; seed once.
    if (!db.prepare('SELECT 1 FROM project WHERE id = ?').get(AGENT_PROJECT_ID)) seedAgentScreens(db)
  } finally {
    db.close()
  }
})
test.afterAll(() => verifySharedSession(GATE_PIN))

test('the canvas stages, at both viewports in both themes, show their seeded state as soon as their waitFor does', async ({ page }) => {
  test.setTimeout(90_000)
  expect(Object.keys(ANCHORS)).toEqual(STAGES)
  expect(shots).toHaveLength(24)
  const recorded = await page.request.post(`/api/items/${AGENT_CHANGE_SET_PLAN}/plan-revisions`, { data: {}, headers: { 'x-human-key': GATE_PIN } })
  expect(recorded.ok(), await recorded.text()).toBe(true)

  for (const { screen, viewport, theme } of shots) {
    const label = `${screen.name} / ${viewport} / ${theme}`
    await page.setViewportSize(VIEWPORTS[viewport])
    await page.emulateMedia({ colorScheme: theme })
    await page.goto(screen.path, { waitUntil: 'load' })
    await page.locator(screen.waitFor).first().waitFor({ state: 'visible' })
    for (const anchor of ANCHORS[screen.name](page, viewport)) {
      expect(await anchor.isVisible(), `${label}: ${anchor}`).toBe(true)
    }
    expect(await page.getByRole('button', { name: /^Project filter/ }).count(), `${label}: a project switcher`).toBe(0)
    expect(await page.locator('html').getAttribute('data-theme'), label).toBe(theme === 'dark' ? 'dark' : null)
  }
})
