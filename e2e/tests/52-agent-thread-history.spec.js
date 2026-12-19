// HZ-1061 metric line 2: Horizon keeps the Agent-screen thread, so a new
// browser context of the owner opens the Agent screen and shows the existing
// thread, in order, and sessionStorage holds no thread entry before or after
// a turn. A horizon.agent.<id> key an older build left is removed on load.
//
// The thread is seeded straight into project_agent_turn, in a project only
// this spec uses (the table is append-only, so rows would leak into any
// shared project). The e2e server runs with no farm (FARM_URL ''), so the
// turn sent here is stubbed with page.route on POST …/messages and
// GET …/messages/:turnId; that a sent turn is stored and read back from
// another session is proven by server/test/project-agent-history.test.mjs.

import { test, expect } from '../fixtures/test-base.js'
import { openDb, insertAgentTurn, insertProject } from '../fixtures/seed.js'

const DB_PATH = process.env.HORIZON_E2E_DB
const PROJECT = 'E2E Agent Thread'
const STUB_TURN = 't_e2estub0001'
const SEEDED = [
  ['t_e2ethread01', 'owner', 'What is blocked on the thread project?'],
  ['t_e2ethread01', 'reply', 'Nothing is blocked; two items are running.'],
  ['t_e2ethread02', 'owner', 'Which item lands first?'],
  ['t_e2ethread02', 'reply', 'The export item lands first.'],
]
const IN_ORDER = SEEDED.map(([, , text]) => text)
let projectId

test.beforeAll(() => {
  const db = openDb(DB_PATH)
  try {
    projectId = insertProject(db, { name: PROJECT })
    for (const [turnId, kind, text] of SEEDED) insertAgentTurn(db, { projectId, turnId, kind, text })
  } finally {
    db.close()
  }
})

const threadKeys = (page) => page.evaluate(() => Object.keys(sessionStorage).filter((k) => k.startsWith('horizon.agent.')))
const conversation = (page) => page.getByRole('region', { name: 'Conversation' })

async function expectSeededThread(page) {
  const thread = conversation(page)
  for (const text of IN_ORDER) await expect(thread.getByText(text, { exact: true })).toBeVisible({ timeout: 10_000 })
  const bodies = await thread.locator('.msg__body').allTextContents()
  const at = IN_ORDER.map((text) => bodies.findIndex((b) => b.includes(text)))
  expect(at).toEqual([...at].sort((a, b) => a - b))
}

test('metric 2: a new browser context shows the stored thread in order, and sessionStorage holds no thread entry before or after a turn', async ({ browser }) => {
  const context = await browser.newContext({ baseURL: process.env.HORIZON_E2E_BASE_URL, storageState: process.env.HORIZON_E2E_STORAGE_STATE })
  const page = await context.newPage()
  try {
    // The stubbed turn: farmd queues it, then answers it done.
    await page.route(`**/api/project-agents/${projectId}/messages`, (route) =>
      route.request().method() === 'POST'
        ? route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ turnId: STUB_TURN, projectId, status: 'pending' }) })
        : route.continue(),
    )
    await page.route(`**/api/project-agents/${projectId}/messages/${STUB_TURN}`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ turnId: STUB_TURN, projectId, status: 'done', reply: 'Stubbed agent reply.', notes: [], changeSetId: null, error: null }),
      }),
    )

    // A key an older build left in this tab, set before the screen loads.
    await page.goto('/')
    await page.evaluate((key) => sessionStorage.setItem(key, '[{"kind":"turn","turnId":"t_legacy0001","text":"Legacy tab thread"}]'), `horizon.agent.${projectId}`)
    expect(await threadKeys(page)).toEqual([`horizon.agent.${projectId}`])

    await page.goto(`/projects/${projectId}/agent`)
    await expectSeededThread(page)
    await expect(conversation(page).getByText('Legacy tab thread')).toHaveCount(0)
    await expect.poll(() => threadKeys(page)).toEqual([])

    await page.getByRole('textbox', { name: 'Message the agent' }).fill('Stubbed owner turn')
    await page.getByRole('button', { name: 'Send' }).click()
    await expect(conversation(page).getByText('Stubbed owner turn', { exact: true })).toBeVisible()
    await expect(conversation(page).getByText('Stubbed agent reply.', { exact: true })).toBeVisible({ timeout: 10_000 })
    expect(await threadKeys(page)).toEqual([])

    await page.reload()
    await expectSeededThread(page)
    expect(await threadKeys(page)).toEqual([])
  } finally {
    await context.close()
  }
})
