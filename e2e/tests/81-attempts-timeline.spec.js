// HZ-983 metric line 1 and the stand-in for metric line 5 (the owner explains
// LM-522 from the page alone): an item shaped like LM-522 shows, on the real
// item page, its four implement attempts with their triggers and review
// verdicts, and attempt 4's "reverts attempt 3" and "same result as attempt
// 2" flags — the same after a reload, so it comes from the server. Guardrail
// 4 on the page: a host path and a token-shaped string seeded into the rows
// never show. The timeline is shot at desktop and phone, light and dark, for
// the design comparison at "Accept the code"; the same screen is
// `attempts-timeline` in .horizon/screenshots.json.
//
// The item is written straight to the DB (fixtures/attempts-seed.js) and is
// paused at a gate, so no gate is approved and no PIN is needed. GitHub's
// compare is canned through /api/test/github-compare and cleared after.

import { test, expect } from '../fixtures/test-base.js'
import { openDb } from '../fixtures/seed.js'
import { seedAttempts, ATTEMPTS_ID, ATTEMPTS_COMPARE, ATTEMPTS_SECRETS, ATTEMPTS_SEND_BACK } from '../fixtures/attempts-seed.js'

const DB_PATH = process.env.HORIZON_E2E_DB
const VIEWPORTS = { desktop: { width: 1024, height: 640 }, phone: { width: 375, height: 667 } }

test.beforeAll(() => {
  const db = openDb(DB_PATH)
  try {
    seedAttempts(db)
  } finally {
    db.close()
  }
})

const timeline = (page) => page.getByRole('region', { name: 'Attempts' })
const attempt = (page, n) => timeline(page).getByRole('list', { name: 'Implement attempts' }).getByRole('listitem', { name: `Attempt ${n}`, exact: true })

async function expectLm522Timeline(page) {
  await expect(timeline(page).getByRole('heading', { name: 'Attempts (4)' })).toBeVisible({ timeout: 10_000 })
  const rows = [
    ['Approval', 'no review'],
    ['Retry', 'Review passed'],
    ['Owner send-back', 'Review failed'],
    ['Automated review send-back · 1/3', 'Review passed'],
  ]
  for (const [i, [trigger, verdict]] of rows.entries()) {
    const top = attempt(page, i + 1).locator('.attempts-timeline__top')
    await expect(top.getByText(trigger, { exact: true })).toBeVisible()
    await expect(top.getByText(verdict, { exact: true })).toBeVisible()
  }
  await expect(attempt(page, 1)).toContainText('Stopped by a guardrail rule, then resumed')
  await expect(attempt(page, 3)).toContainText(ATTEMPTS_SEND_BACK)
  await expect(attempt(page, 4)).toContainText('Reverts attempt 3 · restores 8 of 8 lines · undoes your send-back')
  await expect(attempt(page, 4)).toContainText('Same result as attempt 2')
  for (const n of [1, 2, 3]) await expect(attempt(page, n).locator('.attempts-timeline__flag')).toHaveCount(0)
  await expect(timeline(page).getByRole('note')).toContainText('Attempt 4 undid your send-back in attempt 3.')
}

async function expectNoSecrets(page) {
  const text = await page.locator('body').innerText()
  for (const secret of ATTEMPTS_SECRETS) expect(text).not.toContain(secret)
  expect(text).not.toContain('repo check(s) passed')
}

test('an LM-522-shaped item shows attempts 1-4 with triggers, verdicts and both flags, after a reload too', async ({ page, request }, testInfo) => {
  const canned = await request.post('/api/test/github-compare', { data: { compare: ATTEMPTS_COMPARE } })
  expect(canned.ok()).toBeTruthy()
  try {
    await page.goto(`/${ATTEMPTS_ID.toLowerCase()}`)
    await expect(page.locator('.tracker__id')).toHaveText(ATTEMPTS_ID, { timeout: 10_000 })
    await expectLm522Timeline(page)
    await expectNoSecrets(page)

    await page.reload()
    await expect(page.locator('.tracker__id')).toHaveText(ATTEMPTS_ID, { timeout: 10_000 })
    await expectLm522Timeline(page)
    await expectNoSecrets(page)

    // The theme follows prefers-color-scheme as the page loads, so each theme reloads.
    for (const [viewport, size] of Object.entries(VIEWPORTS)) {
      for (const colorScheme of ['light', 'dark']) {
        await page.setViewportSize(size)
        await page.emulateMedia({ colorScheme })
        await page.reload()
        if (colorScheme === 'dark') await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
        else await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'dark')
        await expect(attempt(page, 4)).toContainText('Same result as attempt 2', { timeout: 10_000 })
        const file = testInfo.outputPath(`attempts-timeline-${viewport}-${colorScheme}.png`)
        // A full-page shot, so the sticky header never covers the timeline.
        await page.screenshot({ path: file, fullPage: true })
        await testInfo.attach(`attempts-timeline-${viewport}-${colorScheme}`, { path: file, contentType: 'image/png' })
      }
    }
    await page.emulateMedia({ colorScheme: 'light' })
  } finally {
    await request.post('/api/test/github-compare', { data: { compare: null } })
  }
})
