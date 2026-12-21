// HZ-1057 metric line 4, end to end: on a No reply turn, one Retry click
// sends the same text as one new turn and calls no action route; both turns
// remain after a reload. Numbered mid-range, as the suite's globalTimeout cuts
// the last-numbered specs.
//
// The e2e server has no farmd (FARM_URL is empty), so the conversation routes
// are stubbed with page.route: the first message's turn fails no_reply, and
// Retry's turn stays pending. The history stub stands in for Horizon's stored
// thread (HZ-1061), holding each sent turn as the server would, with its
// errorCode. The spec uses a project of its own. Every request is recorded.

import { test, expect } from '../fixtures/test-base.js'
import { openDb, insertProject } from '../fixtures/seed.js'

const DB_PATH = process.env.HORIZON_E2E_DB
const PROJECT = 'E2E Agent Retry'
const DESKTOP = { width: 1024, height: 640 }
const FAILED = 't_e2efail01'
const RETRIED = 't_e2eretry1'
let projectId

test.beforeAll(() => {
  const db = openDb(DB_PATH)
  try {
    // beforeAll re-runs in a fresh worker after a failed test; seed once.
    projectId = db.prepare('SELECT id FROM project WHERE name = ?').get(PROJECT)?.id ?? insertProject(db, { name: PROJECT })
  } finally {
    db.close()
  }
})

test('HZ-1057 metric 4: one Retry click on a No reply turn sends the same text as one new turn and calls no action route; both turns remain after a reload', async ({ page }) => {
  const TEXT = `Why did the check fail? ${Date.now()}`
  const sent = []
  const nonGets = []
  const turnOf = (turnId) => {
    const base = { turnId, projectId, reply: null, notes: [], changeSetId: null }
    return turnId === FAILED
      ? { ...base, status: 'failed', error: 'no reply within 600 s; nothing was changed', errorCode: 'no_reply' }
      : { ...base, status: 'pending', error: null, errorCode: null }
  }
  await page.route(`**/api/project-agents/${projectId}/history*`, (route) =>
    route.fulfill({
      json: {
        projectId,
        channel: 'web',
        limit: 200,
        turns: sent.map(({ text }, i) => ({ ...turnOf(i === 0 ? FAILED : RETRIED), text, at: '2026-12-20 10:00:00' })),
        resets: [],
      },
    }),
  )
  page.on('request', (req) => {
    if (req.method() !== 'GET') nonGets.push(`${req.method()} ${new URL(req.url()).pathname}`)
  })
  await page.route(`**/api/project-agents/${projectId}/messages`, (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    sent.push(route.request().postDataJSON())
    const turnId = sent.length === 1 ? FAILED : RETRIED
    return route.fulfill({ status: 202, json: { turnId, projectId, status: 'pending' } })
  })
  await page.route(
    (url) => new RegExp(`/api/project-agents/${projectId}/messages/t_[a-z0-9]+$`).test(url.pathname),
    (route) => route.fulfill({ status: 200, json: turnOf(new URL(route.request().url()).pathname.split('/').pop()) }),
  )

  await page.setViewportSize(DESKTOP)
  await page.goto(`/projects/${projectId}/agent`)
  await page.getByRole('textbox', { name: 'Message the agent' }).fill(TEXT)
  await page.getByRole('button', { name: 'Send' }).click()

  const failure = page.getByRole('alert').filter({ hasText: 'No reply after 10 minutes' })
  await expect(failure).toBeVisible({ timeout: 10_000 })
  await expect(failure.getByText('no_reply', { exact: true })).toBeVisible()
  await failure.getByRole('button', { name: 'Retry' }).click()

  await expect(failure.getByText('Retried below')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0)
  await expect(page.getByText(TEXT, { exact: true })).toHaveCount(2)
  await expect.poll(() => sent).toEqual([{ text: TEXT }, { text: TEXT }])
  await expect(page.getByLabel('The agent is replying')).toHaveCount(1)

  await page.reload()
  await expect(page.getByText(TEXT, { exact: true })).toHaveCount(2, { timeout: 10_000 })
  await expect(failure).toBeVisible({ timeout: 10_000 })
  await expect(failure.getByText('Retried below')).toBeVisible()
  await expect(page.getByLabel('The agent is replying')).toHaveCount(1)

  // Exactly the two sends; never a plan, apply, approve, change-set, priority or feedback call.
  expect(sent).toHaveLength(2)
  expect(nonGets.filter((r) => /\/messages$/.test(r))).toHaveLength(2)
  expect(nonGets.filter((r) => /plan|apply|approve|change-set|priority|feedback|gates/.test(r))).toEqual([])
})
