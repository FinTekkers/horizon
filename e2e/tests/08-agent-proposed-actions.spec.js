// HZ-1055: a web turn's proposed actions on the Agent screen, at phone
// (390px) and desktop (1280px) width.
//   1  The owner clicks Set priority and Send feedback; each click reaches the
//      item's own route with the owner's session, and after a reload each
//      item's event names the owner. Feedback proposed for the item whose
//      priority the owner just set still goes through: the owner's own click
//      does not make the reply's other proposal stale.
//   2  Open approval… opens the gate's own approval; with no PIN, then a wrong
//      PIN, /move refuses and the item stays at its gate.
//   3  A proposal made before the item changed is refused by the route
//      (409 item_changed); the reason shows on its row and the item is unchanged.
//   4  No request the page makes goes to a -via-whatsapp route or carries
//      x-wa-approval-secret.
//   5  Every proposal is a visible, clickable button: full width and on screen
//      at 390px with no sideways scroll, beside its row's text at 1280px.
//
// The e2e farm runs no project agent, so only the turn's GET is routed — to a
// reply built here from each item's live updatedAt, read through the API.
// Every click's request goes to the real server. The items sit at a gate, so
// nothing moves them under the spec. It sets its own gate PIN: earlier specs
// rotate the shared one, and afterAll verifies the shared session again.

import { test, expect, verifySharedSession } from '../fixtures/test-base.js'
import { openDb, insertItem, insertProject, setGatePinDirect } from '../fixtures/seed.js'
import { STEPS, stepIndexOf } from '../../domain/js/lifecycle.js'

const DB_PATH = process.env.HORIZON_E2E_DB
const ADMIN_EMAIL = 'admin@example.com'
const OWNER = 'Admin'
const GATE_PIN = '105508'
const WRONG_PIN = '000002'
const GATE_KEY = 'change.approve-design'
const GATE = stepIndexOf(GATE_KEY)
const PROJECT = 'E2E Proposed Actions'
const NOTE = 'Keep the header row in the CSV.'
const SIZES = { phone: { width: 390, height: 844 }, desktop: { width: 1280, height: 800 } }

const ids = (n) => ({ priority: `EPA-${n}1`, feedback: `EPA-${n}2`, stale: `EPA-${n}3`, gate: `EPA-${n}4` })
const WIDTHS = { phone: ids(1), desktop: ids(2) }
let projectId

const fromDb = (read) => {
  const db = openDb(DB_PATH)
  try {
    return read(db)
  } finally {
    db.close()
  }
}
const row = (id) => fromDb((db) => db.prepare('SELECT priority, cursor FROM work_item WHERE id = ?').get(id))
const feedbackCount = (id) => fromDb((db) => db.prepare('SELECT COUNT(*) AS n FROM feedback WHERE item_id = ?').get(id).n)

test.describe.configure({ mode: 'serial' })

test.beforeAll(() => {
  const db = openDb(DB_PATH)
  try {
    setGatePinDirect(db, ADMIN_EMAIL, GATE_PIN)
    // beforeAll re-runs in a fresh worker after a failed test; seed once.
    const seeded = db.prepare('SELECT id FROM project WHERE name = ?').get(PROJECT)
    if (seeded) {
      projectId = seeded.id
      return
    }
    projectId = insertProject(db, { name: PROJECT })
    for (const set of Object.values(WIDTHS)) {
      for (const [kind, id] of Object.entries(set)) insertItem(db, { id, title: `Proposal ${kind} fixture`, cursor: GATE, project_id: projectId })
    }
  } finally {
    db.close()
  }
})

test.afterAll(async () => {
  await verifySharedSession(GATE_PIN)
})

// The turn the agent would have finished, from the items as they are now.
async function turnFixture(page, turnId, set) {
  const items = (await (await page.request.get('/api/items')).json()).items
  const live = (id) => {
    const item = items.find((it) => it.id === id)
    expect(item?.last_activity_at, `${id} is on the board`).toBeTruthy()
    return { title: item.title, basis: { updatedAt: item.last_activity_at } }
  }
  return {
    turnId,
    projectId,
    status: 'done',
    reply: 'Here is what I would do. Nothing changes until you click.',
    notes: [],
    changeSetId: null,
    error: null,
    proposals: [
      { id: 'p1', type: 'set_priority', itemId: set.priority, ...live(set.priority), priority: 'High', fromPriority: 'Medium', label: 'Set priority High' },
      { id: 'p2', type: 'feedback', itemId: set.feedback, ...live(set.feedback), message: NOTE, label: 'Send feedback' },
      { id: 'p5', type: 'feedback', itemId: set.priority, ...live(set.priority), message: NOTE, label: 'Send feedback' },
      // Proposed before the item last changed.
      { id: 'p3', type: 'set_priority', itemId: set.stale, title: 'Proposal stale fixture', priority: 'High', fromPriority: 'Medium', label: 'Set priority High', basis: { updatedAt: '2020-01-01 00:00:00' } },
      {
        id: 'p4',
        type: 'open_gate',
        itemId: set.gate,
        ...live(set.gate),
        stepKey: GATE_KEY,
        gateLabel: STEPS[GATE].label,
        label: 'Open approval…',
        basis: { ...live(set.gate).basis, stepKey: GATE_KEY },
      },
    ],
  }
}

for (const [width, set] of Object.entries(WIDTHS)) {
  test(`at ${width} width: each proposal is a clickable button; priority and feedback act as the owner, a stale one shows the route's refusal, and the gate refuses no PIN and a wrong one`, async ({ page }) => {
    test.setTimeout(60_000)
    const size = SIZES[width]
    const turnId = `t_hz1055${width}`
    const sent = []
    page.on('request', (req) => sent.push({ url: req.url(), headers: req.headers() }))
    await page.setViewportSize(size)

    const turn = await turnFixture(page, turnId, set)
    await page.route(`**/api/project-agents/${projectId}/messages/${turnId}`, (route) => route.fulfill({ json: turn }))
    await page.goto(`/projects/${projectId}/agent`)
    await page.evaluate(
      ([key, id]) => sessionStorage.setItem(key, JSON.stringify([{ kind: 'turn', turnId: id, text: 'Bump it, note it, and get the gate moving.' }])),
      [`horizon.agent.${projectId}`, turnId],
    )
    await page.reload()

    const card = page.getByRole('region', { name: 'Proposed actions' })
    await expect(card).toBeVisible({ timeout: 15_000 })
    const rowOf = (chip, id) => card.getByRole('listitem', { name: `${chip} ${id}` })
    const rows = [
      [rowOf('Priority', set.priority), 'Set priority High', set.priority],
      [rowOf('Feedback', set.feedback), 'Send feedback', set.feedback],
      [rowOf('Priority', set.stale), 'Set priority High', set.stale],
      [rowOf('Gate', set.gate), 'Open approval…', set.gate],
      [rowOf('Feedback', set.priority), 'Send feedback', set.priority],
    ]

    // Metric 5: every proposal is a visible, enabled button, laid out per width.
    for (const [r, name, id] of rows) {
      const button = r.getByRole('button', { name })
      await expect(button).toBeVisible()
      await expect(button).toBeEnabled()
      await button.scrollIntoViewIfNeeded()
      const box = await button.boundingBox()
      const rowBox = await r.boundingBox()
      const keyBox = await r.getByText(id, { exact: true }).boundingBox()
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(size.width)
      if (width === 'phone') {
        // Stacked: full width of its row, under the text, a 44px tap target.
        expect(box.width).toBeGreaterThanOrEqual(rowBox.width - 28)
        expect(box.height).toBeGreaterThanOrEqual(44)
        expect(box.y).toBeGreaterThanOrEqual(keyBox.y + keyBox.height)
      } else {
        // Inline: on the same row as its item, to the right of the text.
        expect(box.x).toBeGreaterThan(keyBox.x + keyBox.width)
        expect(box.y).toBeLessThan(keyBox.y + keyBox.height)
        expect(keyBox.y).toBeLessThan(box.y + box.height)
      }
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)

    // Metric 1: the owner's clicks, on the real routes.
    await rows[0][0].getByRole('button', { name: 'Set priority High' }).click()
    await expect(rows[0][0].getByRole('status')).toHaveText(/^Priority is High · set by you at /)
    await rows[1][0].getByRole('button', { name: 'Send feedback' }).click()
    await expect(rows[1][0].getByRole('status')).toHaveText(/^Feedback sent · by you at /)
    await rows[4][0].getByRole('button', { name: 'Send feedback' }).click()
    await expect(rows[4][0].getByRole('status')).toHaveText(/^Feedback sent · by you at /)

    // Metric 3: the route refuses the stale one, and says why on its row.
    await rows[2][0].getByRole('button', { name: 'Set priority High' }).click()
    await expect(rows[2][0].getByRole('alert')).toHaveText(`Not done: the server refused it. ${set.stale} is unchanged. ${set.stale} changed after this was proposed`)
    await expect(rows[2][0].getByRole('button', { name: 'Set priority High' })).toBeDisabled()

    // Metric 2: the gate's own approval; no PIN, then a wrong PIN, are refused.
    const gateRow = rows[3][0]
    const pin = page.getByRole('dialog', { name: 'Enter your gate PIN' })
    const refused = `Not done: the server refused it. ${set.gate} is unchanged. the gate PIN was not accepted`
    await gateRow.getByRole('button', { name: 'Open approval…' }).click()
    const approval = page.getByRole('alertdialog', { name: 'Approve this gate?' })
    await expect(approval).toContainText(`${set.gate} · ${STEPS[GATE].label}`)
    await approval.getByRole('button', { name: 'Approve' }).click()
    await expect(pin).toBeVisible()
    await pin.getByRole('button', { name: 'Cancel' }).click()
    await expect(gateRow.getByRole('alert')).toHaveText(refused)

    await gateRow.getByRole('button', { name: 'Open approval…' }).click()
    await approval.getByRole('button', { name: 'Approve' }).click()
    await pin.getByLabel('Gate PIN').fill(WRONG_PIN)
    await pin.getByRole('button', { name: 'Continue' }).click()
    await expect(pin.getByRole('alert')).toHaveText('PIN incorrect — try again.')
    await pin.getByRole('button', { name: 'Cancel' }).click()
    await expect(gateRow.getByRole('alert')).toHaveText(refused)

    // After a reload: the writes stand and name the owner; nothing else moved.
    await page.reload()
    await expect(rowOf('Priority', set.priority).getByRole('status')).toHaveText(/^Priority is High · set by you at /, { timeout: 15_000 })
    await expect(rowOf('Feedback', set.feedback).getByRole('status')).toHaveText(/^Feedback sent · by you at /)
    const items = (await (await page.request.get('/api/items')).json()).items
    const events = (id) => items.find((it) => it.id === id).events.map(({ who, text }) => ({ who, text }))
    expect(events(set.priority)).toContainEqual({ who: OWNER, text: 'set the priority to High (was Medium)' })
    expect(events(set.priority)).toContainEqual({ who: OWNER, text: `left feedback: ${NOTE}` })
    expect(events(set.feedback)).toContainEqual({ who: OWNER, text: `left feedback: ${NOTE}` })
    expect(feedbackCount(set.feedback)).toBe(1)
    expect(row(set.priority).priority).toBe('High')
    expect(row(set.stale)).toEqual({ priority: 'Medium', cursor: GATE })
    expect(row(set.gate)).toEqual({ priority: 'Medium', cursor: GATE })
    expect(items.find((it) => it.id === set.gate).currentStepKey).toBe(GATE_KEY)

    // Metric 4: no request went to WhatsApp's routes or carried its secret.
    expect(sent.length).toBeGreaterThan(0)
    expect(sent.filter((r) => /-via-whatsapp/.test(r.url)).map((r) => r.url)).toEqual([])
    expect(sent.filter((r) => 'x-wa-approval-secret' in r.headers).map((r) => r.url)).toEqual([])
  })
}
