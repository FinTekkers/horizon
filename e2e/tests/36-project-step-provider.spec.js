// HZ-370 / HZ-1035: a project's Settings → Runs on, end to end. The form
// shows the project default and only the steps that override it. Three edits
// — change the default, add one override, remove another — go out in one
// Save: the summary lists three lines, the save dialog takes the gate PIN
// once, exactly one request is sent, and all three survive a reload. A wrong
// PIN is refused by the route (server/test/gate-pin-routes.test.mjs) and in
// the dialog (ui ProjectRunsOn.test.jsx).
//
// Its own project with no repo and no items, so no mock agent ever runs a PM
// step against it. Sets its own PIN: earlier specs rotate it.

import { test, expect, adminProjectPath } from '../fixtures/test-base.js'
import { openDb, insertProject, setGatePinDirect } from '../fixtures/seed.js'
import { STEPS, requiredStepIndex } from '../../domain/js/lifecycle.js'

const DB_PATH = process.env.HORIZON_E2E_DB
const ADMIN_EMAIL = 'admin@example.com'
const GATE_PIN = '738105'
const PROJECT = 'E2E Runs On'
// Steps read off the table (domain-one-declaration.test.mjs).
const OUTCOME = 0
const PLAN = requiredStepIndex('Draft implementation plan')
const ARCH = requiredStepIndex('Architecture review')

test.beforeAll(() => {
  const db = openDb(DB_PATH)
  try {
    // beforeAll re-runs in a fresh worker after a failed test; seed once, and
    // put the Runs on columns back each time.
    if (!db.prepare('SELECT 1 FROM project WHERE name = ?').get(PROJECT)) insertProject(db, { name: PROJECT, enabled: false })
    db.prepare('UPDATE project SET runs_on_default = ?, provider_defaults_json = ? WHERE name = ?').run(
      'claude',
      JSON.stringify({ [OUTCOME]: 'muse', [ARCH]: 'claude' }),
      PROJECT,
    )
    setGatePinDirect(db, ADMIN_EMAIL, GATE_PIN)
  } finally {
    db.close()
  }
})

test('three edits, one Save: one PIN, one request, and all three survive a reload', async ({ page, request }) => {
  await page.goto(await adminProjectPath(page, PROJECT, { tab: 'settings' }))
  const card = page.getByRole('region', { name: 'Runs on', exact: true })
  const overrides = card.getByRole('list', { name: 'Step overrides' })
  // Today's two per-step rows open as the two overrides; no other step has a select.
  await expect(overrides.getByRole('listitem')).toHaveCount(2, { timeout: 10_000 })
  await expect(card.getByRole('combobox', { name: 'Project default provider' })).toHaveValue('claude')
  await expect(card.getByRole('combobox', { name: `${STEPS[PLAN].label} provider` })).toHaveCount(0)

  // 1. The default: Claude → Muse.
  await card.getByRole('combobox', { name: 'Project default provider' }).selectOption('muse')
  // 2. Add an override for the plan step, on Claude.
  await card.getByRole('button', { name: 'Add override' }).click()
  const picker = card.getByRole('listbox', { name: 'Pick a step to override' })
  await expect(picker.getByRole('group')).toHaveCount(3)
  await picker.getByRole('option', { name: STEPS[PLAN].label, exact: true }).click()
  await card.getByRole('combobox', { name: `${STEPS[PLAN].label} provider` }).selectOption('claude')
  // 3. Remove the Architecture review override.
  await card.getByRole('button', { name: `Remove ${STEPS[ARCH].label} override` }).click()

  // The page's summary (the save dialog repeats it in its own list).
  const summary = card.locator('.project-runs-on__draft[aria-live] li')
  await expect(summary).toHaveText([
    'Default: Claude → Muse',
    `${STEPS[PLAN].label}: override added (Claude)`,
    `${STEPS[ARCH].label}: override removed, uses project default`,
  ])

  const sent = []
  page.on('request', (req) => {
    if (/\/api\/projects\/\d+\/runs-on$/.test(new URL(req.url()).pathname)) sent.push(req.postDataJSON())
  })
  await card.getByRole('button', { name: 'Save 3 changes' }).click()
  const dialog = page.getByRole('dialog', { name: `Save Runs on for ${PROJECT}` })
  await expect(dialog).toHaveCount(1)
  await expect(dialog.locator('li')).toHaveText(await summary.allTextContents())
  await dialog.getByLabel('Gate PIN').fill(GATE_PIN)
  await dialog.getByRole('button', { name: 'Save 3 changes' }).click()

  await expect(card.getByRole('status')).toHaveText('Saved 3 changes.')
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole('dialog', { name: 'Enter your gate PIN' })).toHaveCount(0)
  await expect(card.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
  expect(sent).toEqual([
    {
      changes: [
        { target: 'default', from: 'claude', to: 'muse' },
        { target: PLAN, from: 'default', to: 'claude' },
        { target: ARCH, from: 'claude', to: 'default' },
      ],
    },
  ])

  await page.reload()
  await expect(card.getByRole('combobox', { name: 'Project default provider' })).toHaveValue('muse', { timeout: 10_000 })
  await expect(card.getByRole('combobox', { name: `${STEPS[PLAN].label} provider` })).toHaveValue('claude')
  await expect(card.getByRole('combobox', { name: `${STEPS[ARCH].label} provider` })).toHaveCount(0)
  await expect(overrides.getByRole('listitem')).toHaveCount(2)
  const projects = (await (await request.get('/api/items')).json()).projects
  const stored = projects.find((p) => p.name === PROJECT)
  expect(stored.runsOnDefault).toBe('muse')
  expect(stored.providerDefaults).toEqual({ [OUTCOME]: 'muse', [PLAN]: 'claude' })
})
