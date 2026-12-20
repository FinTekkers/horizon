// HZ-563 metric 1, end to end: the suite's user is ADMIN_EMAIL, so /api/auth/me
// says isAdmin and the account menu offers Farm health. This server has no
// FARM_URL, so the page is deterministically red — "Farm is not running" is
// checked before the services and disk, whatever this host's real load is.
// Box and service figures come from the real host, so only labels and
// structure are asserted, never values.

import { test, expect } from '../fixtures/test-base.js'

// HZ-595: the rows come from the seeded deploy targets (horizon and its
// horizon-farm extra service, ui-service; market-data-inputs has no service),
// then the box units. Each unit appears once.
const SERVICES = [
  'horizon-server',
  'horizon-farm',
  'fintekkers-ui',
  'nginx',
  'postgresql',
  'whatsapp-bridge',
  'earlyoom',
]

async function expectRedPage(page) {
  await expect(page.getByRole('heading', { level: 1, name: 'Farm health' })).toBeVisible()
  // The first reading may still be warming up: wait on the state, not a sleep.
  const overall = page.getByRole('region', { name: 'Overall' })
  await expect(overall).toHaveAttribute('data-state', 'red', { timeout: 20_000 })
  await expect(overall).toContainText('Farm is not running')
  const services = page.getByRole('region', { name: 'Services' })
  for (const name of SERVICES) await expect(services.getByText(name, { exact: true })).toBeVisible()
  await expect(services.getByRole('listitem')).toHaveCount(SERVICES.length)
  // HZ-969: with no farmd to ask, only the Design steps section says it can't
  // read the design state; Overall and Services above still rendered.
  const design = page.getByRole('region', { name: 'Design steps' })
  await expect(design.getByText('Design status unknown.')).toBeVisible()
  await expect(design.getByRole('heading', { name: 'Projects with the design sub-step' })).toBeVisible()
  await expectAgentModels(page)
  await expectFeatures(page)
  // HZ-1056: with no farmd there is no agent reading, so no Agent card.
  await expect(page.getByRole('region', { name: 'Agent', exact: true })).toHaveCount(0)
  await expectAgentReplies(page)
}

// HZ-1058: with no farmd to ask, no reply counts reach the page, so the Agent
// replies card reads Unknown and never turns the page red by itself.
async function expectAgentReplies(page) {
  const replies = page.getByRole('region', { name: 'Agent replies' })
  await expect(replies.getByRole('group', { name: 'Invalid agent replies: not measured' })).toBeVisible()
  await expect(replies.getByText('Unknown', { exact: true })).toBeVisible()
}

// HZ-1046: with no farmd to ask, Agent models says it can't read the farm's
// providers, and the dispatch order still renders from the server's own view.
async function expectAgentModels(page) {
  const models = page.getByRole('region', { name: 'Agent models' })
  await expect(models.getByText('Model status unknown.')).toBeVisible()
  const dispatch = models.getByRole('list', { name: 'Dispatch (implement step)' })
  await expect(dispatch.getByRole('listitem').first()).toBeVisible()
  await expect(models.getByText('Unknown until farmd answers.')).toBeVisible()
}

// HZ-1021: one read-only row per feature registry entry. Both entries are
// farmd's, design_backend and (HZ-1022) muse, and with no farmd to ask each
// reads off.
const FARMD_FEATURES = [
  ['design_backend', 'FARM_DESIGN_BACKEND'],
  ['muse', 'FARM_MUSE_BIN'],
]

async function expectFeatures(page) {
  const features = page.getByRole('region', { name: 'Features' })
  await expect(features.getByTestId('farm-health-feature-design_backend')).toContainText('farmd did not answer', { timeout: 20_000 })
  await expect(features.getByRole('listitem')).toHaveCount(FARMD_FEATURES.length)
  for (const [id, envName] of FARMD_FEATURES) {
    const row = features.getByTestId(`farm-health-feature-${id}`)
    await expect(row).toContainText('farmd did not answer')
    await expect(row.getByText('off', { exact: true })).toBeVisible()
    await expect(row.getByText(envName, { exact: true })).toBeVisible()
    await expect(row.getByText('/etc/horizon/farm.env', { exact: true })).toBeVisible()
  }
  for (const role of ['button', 'textbox', 'checkbox', 'switch']) await expect(features.getByRole(role)).toHaveCount(0)
}

test('an admin opens Farm health from the account menu; it reads red, and a reload keeps the page', async ({ page }) => {
  await page.goto('/')
  await page.locator('.topbar__avatar').click()
  const entry = page.getByRole('button', { name: /farm health/i })
  await expect(entry).toBeVisible()
  // The dot appears once the first reading lands, and it matches the page.
  await expect(entry.getByRole('img', { name: 'Unhealthy' })).toHaveAttribute('data-state', 'red', { timeout: 20_000 })
  await entry.click()

  await expect(page).toHaveURL(/\/farm-health$/)
  await expectRedPage(page)

  await page.reload()
  await expect(page).toHaveURL(/\/farm-health$/)
  await expectRedPage(page)

  await page.locator('.topbar__avatar').click()
  await expect(page.getByRole('button', { name: /farm health/i }).getByRole('img')).toHaveAttribute('data-state', 'red')
})

test('on a phone the page keeps every section, one card a row', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 1700 })
  await page.goto('/farm-health')
  await expectRedPage(page)
  for (const name of ['Capacity', 'Running now', 'Box', 'Capacity slots', 'Agent replies', 'Services', 'Recent', 'Agent models', 'Design steps', 'Features']) {
    await expect(page.getByRole('heading', { level: 2, name, exact: true })).toBeVisible()
  }
  // HZ-574: with no farm to ask, the Capacity slots card says so rather than
  // showing an empty table.
  const checkSlots = page.getByRole('region', { name: 'Capacity slots' })
  await expect(checkSlots.getByText('Farm not reachable — no capacity slot readings')).toBeVisible()
  await expect(checkSlots.getByText('Nothing waiting')).toBeVisible()
})

// HZ-1056 metric 4, on the screen: this server has no farmd, so farmd's agent
// block is stubbed onto the server's real reading.
const DEPLOYED = '7f3d1b0c2e4a6b8d0f1e3c5a7b9d2f4e6a8c0b1d'
const OLDER = 'a41c9e2d4f6b8a0c2e4d6f8b0a2c4e6d8f0b2a4c'

test('the Agent card shows the agent commit and whether it matches the deploy, and a reload keeps it', async ({ page }) => {
  let agent = {
    state: 'current',
    commit: DEPLOYED,
    startedCommit: OLDER,
    deployedCommit: DEPLOYED,
    match: true,
    whatsapp: null,
    drainStartedAt: null,
    drainLimitS: 600,
  }
  await page.route('**/api/admin/farm-health', async (route) => {
    const response = await route.fetch()
    if (!response.ok()) return route.fulfill({ response })
    return route.fulfill({ response, json: { ...(await response.json()), agent } })
  })
  await page.goto('/farm-health')
  const card = page.getByRole('region', { name: 'Agent', exact: true })
  await expect(card.getByText('On the deployed commit')).toBeVisible({ timeout: 20_000 })
  await expect(card.getByText('Match', { exact: true })).toBeVisible()
  await expect(card.getByText('7f3d1b0').first()).toBeVisible()
  await expect(card.getByText('a41c9e2')).toBeVisible()

  await page.reload()
  await expect(card.getByText('On the deployed commit')).toBeVisible({ timeout: 20_000 })

  agent = { ...agent, commit: OLDER, match: false }
  await page.reload()
  await expect(card.getByText('Stale')).toBeVisible({ timeout: 20_000 })
  await expect(card.getByText('No match', { exact: true })).toBeVisible()
  await expect(card.getByText('Match', { exact: true })).toHaveCount(0)
})
