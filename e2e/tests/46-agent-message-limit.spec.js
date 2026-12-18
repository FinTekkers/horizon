// HZ-1059 metric lines 2–5 and guardrail 4, end to end on the Agent screen at
// /projects/<id>/agent, at desktop and phone width.
//   2  The composer shows the 20,000 limit and a live count; a pasted
//      1,945-char check log reads 1,945 / 20,000.
//   3  20,001 chars: Send is off, the alert names 20,000, Enter sends nothing;
//      one character fewer and Send is back.
//   4  A 400 message_too_long names the limit, not only "The message was not
//      sent."
//   5  The 1,945-char paste is sent whole and the agent's reply shows.
//   guardrail 4: a 500 with a stack trace shows only the fixed sentence.
//
// The e2e server has no farmd, so the two agent routes are page.route stubs:
// the real server never sees these requests. The project is written straight
// to the DB, as 84-agent-screen writes its own.

import { test, expect } from '../fixtures/test-base.js'
import { openDb, insertProject, insertProjectRepo } from '../fixtures/seed.js'

const DB_PATH = process.env.HORIZON_E2E_DB
const PHONE = { width: 375, height: 667 }
const DESKTOP = { width: 1024, height: 640 }
const PROJECT = 'E2E Message Limit'
const REPO = 'e2e-limit/shop'
const REPLY = 'Two checks failed, both in test_cart.py.'
const LOG_LINES = [
  'check run 4821 · SS-214 · branch ss-214-cart-totals',
  '== lint ==',
  'src/cart/test_cart.py:4:1 F401 decimal.ROUND_UP imported but unused',
  '== unit tests ==',
  'tests/test_cart.py::test_cart_totals FAILED',
  'E   AssertionError: assert 19.989 == 19.99',
  '1 failed, 127 passed in 6.42s',
]
const checkLog = (n) => {
  let out = ''
  while (out.length < n) out += LOG_LINES.join('\n') + '\n'
  return out.slice(0, n)
}

let projectId
test.beforeAll(() => {
  const db = openDb(DB_PATH)
  try {
    // beforeAll re-runs in a fresh worker after a failed test; seed once.
    projectId = db.prepare('SELECT id FROM project WHERE name = ?').get(PROJECT)?.id
    if (projectId) return
    projectId = insertProject(db, { name: PROJECT })
    insertProjectRepo(db, { projectId, repo: REPO, prefix: 'EML' })
  } finally {
    db.close()
  }
})

// A connected repo left behind is polled for the rest of the suite.
test.afterAll(() => {
  const db = openDb(DB_PATH)
  try {
    db.prepare('DELETE FROM project_repo WHERE repo = ?').run(REPO)
  } finally {
    db.close()
  }
})

// Stubs the agent: each POST answers the next of `answers` (the last repeats),
// and every turn read answers done with REPLY. Returns the POSTed bodies.
async function stubAgent(page, answers) {
  const posts = []
  await page.route('**/api/project-agents/*/messages', (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    posts.push(route.request().postDataJSON())
    const { status, body } = answers[Math.min(posts.length, answers.length) - 1]
    return route.fulfill({ status, contentType: typeof body === 'string' ? 'text/plain' : 'application/json', body: typeof body === 'string' ? body : JSON.stringify(body) })
  })
  await page.route('**/api/project-agents/*/messages/*', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ turnId: 't_limit00001', projectId, status: 'done', reply: REPLY, notes: [], changeSetId: null, error: null }) }),
  )
  return posts
}

const ACCEPTED = { status: 202, body: { turnId: 't_limit00001', projectId: 0, status: 'pending' } }
const composer = (page) => page.getByLabel('Message the agent')
const sendButton = (page) => page.getByRole('button', { name: 'Send' })
const counter = (page, text) => page.locator('.compose__count', { hasText: text })

async function openAgent(page, size) {
  await page.setViewportSize(size)
  await page.goto(`/projects/${projectId}/agent`)
  await expect(composer(page)).toBeEnabled({ timeout: 10_000 })
}

for (const [name, size] of [
  ['desktop', DESKTOP],
  ['phone', PHONE],
]) {
  test(`metrics 2, 3 and 5 at ${name} width: the count is live, over the limit nothing is sent, and a 1,945-char paste gets a reply`, async ({ page }) => {
    const posts = await stubAgent(page, [ACCEPTED])
    await openAgent(page, size)
    await expect(counter(page, '0 / 20,000')).toBeVisible()

    // Over the limit: Send off, the alert names 20,000, Enter posts nothing.
    await composer(page).fill('x'.repeat(20001))
    await expect(counter(page, '20,001 / 20,000')).toBeVisible()
    await expect(sendButton(page)).toBeDisabled()
    await expect(page.getByRole('alert')).toContainText('20,000')
    await composer(page).press('Enter')
    // Recovery: one character fewer and Send is back.
    await composer(page).press('Backspace')
    await expect(counter(page, '20,000 / 20,000')).toBeVisible()
    await expect(page.getByRole('alert')).toHaveCount(0)
    await expect(sendButton(page)).toBeEnabled()
    expect(posts).toEqual([])

    // The paste: counted, sent whole, answered.
    await composer(page).fill('')
    await composer(page).focus()
    const log = checkLog(1945)
    await page.keyboard.insertText(log)
    await expect(counter(page, '1,945 / 20,000')).toBeVisible()
    await sendButton(page).click()
    await expect(page.getByText(REPLY)).toBeVisible()
    expect(posts).toHaveLength(1)
    expect(posts[0].text).toHaveLength(1945)
    expect(posts[0].text).toBe(log.trim())
    await expect(page.getByRole('button', { name: 'Show all · 1,945 characters' })).toBeVisible()
  })
}

test('metric 4 and guardrail 4: a server refusal names the limit; a 500 with a stack trace shows only the fixed sentence', async ({ page }) => {
  const posts = await stubAgent(page, [
    { status: 400, body: { error: 'message_too_long', limit: 20000 } },
    { status: 500, body: 'Error: boom\n    at relayTurn (/srv/app.js:1757:12)' },
  ])
  await openAgent(page, DESKTOP)

  await composer(page).fill('Here is the full deploy log from last night.')
  await sendButton(page).click()
  const refused = page.locator('.msg--owner .banner--error')
  await expect(refused).toHaveText('Not sent: the server counts this message as over the 20,000-character limit. Your text is back in the box below.')
  await expect(composer(page)).toHaveValue('Here is the full deploy log from last night.')

  await sendButton(page).click()
  await expect(refused).toHaveCount(2)
  await expect(refused.nth(1)).toHaveText('The message was not sent.')
  const thread = await page.locator('.agent__thread').innerText()
  expect(thread).not.toContain('at ')
  expect(thread).not.toContain('Error:')
  expect(posts).toHaveLength(2)
})
