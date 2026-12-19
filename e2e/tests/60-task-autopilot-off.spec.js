// HZ-1049: the item page's "Turn off Autopilot for <id>" box on a Task-backed
// (sl) item. The server stores it on the item (work_item.autopilot_off) with no
// GitHub or farm call, so ticking survives a reload; unticking needs the gate
// PIN. The old "not available on sl items" line is gone, and the note has no
// GitHub label wording.
//
// The item sits at gate 3, which Autopilot never takes, so the caretaker
// leaves it alone in this Autopilot-on project. Sets its own PIN, because
// earlier specs rotate it; that locks the shared session, so the untick opens
// the PIN dialog.

import { test, expect, answerPinDialog } from '../fixtures/test-base.js'
import { openDb, insertProject, setGatePinDirect } from '../fixtures/seed.js'

const DB_PATH = process.env.HORIZON_E2E_DB
const ADMIN_EMAIL = 'admin@example.com'
const GATE_PIN = '604917'
const PROJECT = 'E2E Task Autopilot Co'
const REPO = 'e2e-task-autopilot-co/sl-app'
const ITEM = 'TAO-60'

test.beforeAll(() => {
  const db = openDb(DB_PATH)
  try {
    const projectId = insertProject(db, { name: PROJECT, enabled: true })
    db.prepare("UPDATE project SET autopilot = 'on' WHERE id = ?").run(projectId)
    db.prepare("INSERT INTO project_repo (project_id, repo, prefix, backend) VALUES (?, ?, 'TAO', 'sl')").run(projectId, REPO)
    // The backend is set on insert and never changes (db.js's trigger).
    db.prepare(
      `INSERT INTO work_item (id, title, priority, cursor, repo, project_id, task_id, backend)
       VALUES (?, 'E2E Task autopilot — off for one item', 'Medium', 3, ?, ?, '60', 'sl')`,
    ).run(ITEM, REPO, projectId)
    setGatePinDirect(db, ADMIN_EMAIL, GATE_PIN)
  } finally {
    db.close()
  }
})

// A connected repo row stays for the rest of the suite unless removed.
test.afterAll(() => {
  const db = openDb(DB_PATH)
  try {
    db.prepare('DELETE FROM project_repo WHERE repo = ?').run(REPO)
  } finally {
    db.close()
  }
})

function storedOff() {
  const db = openDb(DB_PATH)
  try {
    return db.prepare('SELECT autopilot_off FROM work_item WHERE id = ?').get(ITEM).autopilot_off
  } finally {
    db.close()
  }
}

const isToggle = (res) => res.request().method() === 'POST' && new URL(res.url()).pathname.endsWith(`/items/${ITEM}/autopilot-off`)

test('a Task-backed item: tick, reload and still ticked; untick through the PIN dialog', async ({ page }) => {
  const githubHits = []
  await page.route(/^https?:\/\/(?:[a-z0-9-]+\.)?github\.com\//i, (route) => {
    githubHits.push(route.request().url())
    route.abort('failed')
  })

  await page.goto(`/${ITEM.toLowerCase()}`)
  const box = page.getByRole('checkbox', { name: `Turn off Autopilot for ${ITEM}` })
  await expect(box).not.toBeChecked({ timeout: 10_000 })
  await expect(page.getByText(/not available on sl items/)).toHaveCount(0)

  // Tick: no PIN, and the off note shows with no GitHub label wording.
  const ticked = page.waitForResponse(isToggle)
  await box.click()
  expect((await ticked).status()).toBe(200)
  await expect(box).toBeChecked()
  const note = page.locator('.autopilot-off-note', { hasText: 'Autopilot is off for this item.' })
  await expect(note).toBeVisible()
  await expect(note).not.toContainText('label')
  await expect(note).not.toContainText('GitHub issue')
  expect(storedOff()).toBe(1)

  // The row is the state: a reload shows the box still ticked.
  await page.reload()
  await expect(box).toBeChecked({ timeout: 10_000 })

  // Untick: the server asks for the gate PIN; with it, the item is Autopilot's again.
  const unticked = page.waitForResponse((res) => isToggle(res) && res.status() === 200)
  await box.click()
  await answerPinDialog(page, GATE_PIN)
  await unticked
  await expect(box).not.toBeChecked()
  await expect(page.getByText("Autopilot handles this item's gates 5, 10, 13 and 15")).toBeVisible()
  expect(storedOff()).toBe(0)

  expect(githubHits).toEqual([])
})
