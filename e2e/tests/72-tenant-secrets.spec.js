// HZ-1126: a tenant project's member stores a secret for their project's
// runs from Admin → "Your project's secrets", in the real UI against the real
// server. Every save and remove asks for the gate PIN; the list shows names
// only, and the value is never in the page again — not after the save, not
// after a reload. A wrong PIN changes nothing, and a farm-set name (PATH) is
// refused with the server's own words.
//
// The server writes under HORIZON_E2E_TENANT_SECRETS_ROOT (playwright.config.js),
// never /etc/horizon; it never makes that root itself, so this spec does.
// The member sets their own gate PIN first: earlier specs rotate the suite's.

import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect, answerPinDialog } from '../fixtures/test-base.js'
import { openDb, insertProject, insertMemberSession, setGatePinDirect } from '../fixtures/seed.js'

const DB_PATH = process.env.HORIZON_E2E_DB
const BASE_URL = process.env.HORIZON_E2E_BASE_URL
const SECRETS_ROOT = process.env.HORIZON_E2E_TENANT_SECRETS_ROOT
const EMAIL = 'e2e-tenant-secrets@example.com'
const PIN = '726172'
const NAME = 'FINTEKKERS_API_KEY'
const SENTINEL = 'e2e-secret-sentinel-hz1126-9f3a'
const REPLACED = 'e2e-secret-replaced-hz1126-1b7c'

let member
let projectId
test.beforeAll(() => {
  rmSync(SECRETS_ROOT, { recursive: true, force: true })
  mkdirSync(SECRETS_ROOT, { mode: 0o700, recursive: true })
  const db = openDb(DB_PATH)
  try {
    projectId = insertProject(db, { name: 'E2E Secrets Co' })
    db.prepare("UPDATE project SET isolation = 'tenant' WHERE id = ?").run(projectId)
    member = insertMemberSession(db, { email: EMAIL, name: 'Secrets Member', projectIds: [projectId] })
    db.prepare('UPDATE user SET active_project_id = ? WHERE id = ?').run(projectId, member.userId)
    setGatePinDirect(db, EMAIL, PIN)
  } finally {
    db.close()
  }
})

test.afterAll(() => {
  rmSync(SECRETS_ROOT, { recursive: true, force: true })
})

const pinDialog = (page) => page.getByRole('dialog', { name: 'Enter your gate PIN' })
const secretsList = (page) => page.getByRole('list', { name: 'Secrets' })
const stored = () => readFileSync(join(SECRETS_ROOT, String(projectId), NAME), 'utf8')

test('a member adds, replaces and removes a secret with the PIN; the value is never shown again', async ({ browser }) => {
  const context = await browser.newContext({ baseURL: BASE_URL, storageState: { cookies: [], origins: [] } })
  await context.addCookies([{ name: 'horizon_session', value: member.token, url: BASE_URL }])
  const page = await context.newPage()
  try {
    await page.goto('/admin')
    await page.getByRole('button', { name: "Your project's secrets" }).click()
    await expect(page).toHaveURL(/\/admin\/secrets$/)
    await expect(page.getByRole('heading', { name: "Your project's secrets" })).toBeVisible()
    // The empty state.
    await expect(page.getByText('No secrets yet.')).toBeVisible()

    // Add, with the PIN: the name shows, the value does not.
    await page.getByLabel('Name').fill(NAME)
    await page.getByLabel('Value').fill(SENTINEL)
    await page.getByRole('button', { name: 'Save secret' }).click()
    await answerPinDialog(page, PIN)
    await expect(secretsList(page).getByText(NAME, { exact: true })).toBeVisible()
    await expect(page.getByLabel('Value')).toHaveValue('')
    expect(await page.content()).not.toContain(SENTINEL)
    expect(stored()).toBe(SENTINEL)

    // A reload keeps the name, and still no value anywhere.
    await page.reload()
    await expect(secretsList(page).getByText(NAME, { exact: true })).toBeVisible()
    await expect(page.getByLabel('Value')).toHaveValue('')
    expect(await page.content()).not.toContain(SENTINEL)
    const updated = await secretsList(page).locator('.api-token-row__dates').textContent()

    // Replace with a wrong PIN: refused, and nothing changed.
    await page.getByRole('button', { name: `Replace ${NAME}` }).click()
    await expect(page.getByLabel(`New value for ${NAME}`)).toHaveValue('')
    await page.getByLabel(`New value for ${NAME}`).fill(REPLACED)
    await page.getByRole('button', { name: 'Replace secret' }).click()
    await expect(pinDialog(page)).toBeVisible()
    await pinDialog(page).getByLabel('Gate PIN').fill('000000')
    await pinDialog(page).getByRole('button', { name: 'Continue' }).click()
    await expect(pinDialog(page).getByText('PIN incorrect — try again.')).toBeVisible()
    await pinDialog(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(page.getByRole('alert')).toHaveText('Your gate PIN is needed. Find it in Your PIN and API tokens.')
    expect(stored()).toBe(SENTINEL)
    await page.reload()
    await expect(secretsList(page).locator('.api-token-row__dates')).toHaveText(updated)

    // A farm-set name is refused in the server's words, and no row is added.
    await page.getByLabel('Name').fill('PATH')
    await page.getByLabel('Value').fill('/tmp/elsewhere')
    await page.getByRole('button', { name: 'Save secret' }).click()
    await answerPinDialog(page, PIN)
    await expect(page.getByRole('alert')).toHaveText('PATH is set by the farm and cannot be a project secret')
    await expect(secretsList(page).getByRole('listitem')).toHaveCount(1)

    // Remove, with the PIN: gone, across a reload.
    await page.getByRole('button', { name: `Remove ${NAME}` }).click()
    await answerPinDialog(page, PIN)
    await expect(page.getByText(`${NAME} removed.`)).toBeVisible()
    await page.reload()
    await expect(page.getByText('No secrets yet.')).toBeVisible()
    await expect(secretsList(page)).toHaveCount(0)
    expect(await page.content()).not.toContain(SENTINEL)
  } finally {
    await context.close()
  }
})
