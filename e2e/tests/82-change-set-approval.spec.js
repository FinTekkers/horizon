// HZ-990 metric lines 3 and 5, and its Done means, end to end. A Plan whose
// drafts revise its three filed items records revision 1, which builds its
// change set (HZ-989): three edits, one of which drops a backticked value, so
// it carries one content-loss flag. One item is then edited by hand. The
// owner opens the set from the Revisions panel: one line per change, the flag
// on its line, and the PIN field disabled until the flag has been read. One
// PIN applies the set. The two untouched items are edited and each says, in
// its Activity, which Plan revision changed it and who approved it; the
// hand-edited item is skipped, named and left as it was. Reopened, the set
// shows as applied with nothing left to approve.
//
// Its own fixtures, seeded straight into the DB, every item paused so no mock
// agent moves it. The members sit on an sl-backend repo, so no GitHub call
// can happen. The spec sets its own gate PIN: earlier specs rotate the shared
// one, and verifies the shared session with it again afterwards.

import { test, expect, answerPinDialog, verifySharedSession } from '../fixtures/test-base.js'
import { openDb, insertItem, insertProject, insertProjectRepo, insertSpawn, setGatePinDirect } from '../fixtures/seed.js'
import { firstStepIndex } from '../../domain/js/lifecycle.js'
import { filedText } from '../../domain/js/planDraft.js'

const DB_PATH = process.env.HORIZON_E2E_DB
const ADMIN_EMAIL = 'admin@example.com'
const GATE_PIN = '990417'
const SL_REPO = 'e2e-change-set-co/sl-plan'
const PLAN = 'CSET-990'
const A = 'CSET-991'
const B = 'CSET-992'
const C = 'CSET-993'
const SHARED = ['A change set edits only what it names.']
const HAND_TEXT = 'Rewritten by hand after the proposal.'

const draft = (n, title, overrides = {}) => ({
  id: `#${n}`,
  repo: SL_REPO,
  title,
  outcome: `${title}: true once it ships.`,
  metric: [`${title} one.`, `${title} two.`, `${title} three.`],
  guardrails: [`${title} rule one.`, `${title} rule two.`, `${title} rule three.`],
  depends_on: [],
  must_also_cover: [],
  ...overrides,
})
const DRAFTS = {
  [A]: draft(1, 'Change set member A'),
  [B]: draft(2, 'Change set member B', { guardrails: ['Member B rule one.', '`CSET_FLAG` stays set.', 'Member B rule three.'] }),
  [C]: draft(3, 'Change set member C'),
}

test.beforeAll(() => {
  const db = openDb(DB_PATH)
  try {
    setGatePinDirect(db, ADMIN_EMAIL, GATE_PIN)
    // beforeAll re-runs in a fresh worker after a failed test; seed once.
    if (db.prepare('SELECT 1 FROM work_item WHERE id = ?').get(PLAN)) return
    const project = insertProject(db, { name: 'E2E Change sets' })
    insertProjectRepo(db, { projectId: project, repo: SL_REPO, prefix: 'CSET' })
    db.prepare("UPDATE project_repo SET backend = 'sl' WHERE repo = ?").run(SL_REPO)
    insertItem(db, {
      id: PLAN,
      title: 'E2E fixture — a Plan with a change set',
      kind: 'plan',
      cursor: firstStepIndex('plan'),
      paused: 1,
      project_id: project,
      desc: 'Members match the Plan.',
      metric: '1. Every member matches the Plan.',
      guardrails: '- Hand edits are never overwritten.',
    })
    for (const [key, d] of Object.entries(DRAFTS)) {
      const text = filedText(d, SHARED, PLAN)
      // An sl item's backend is set on insert and never changes, so not insertItem.
      db.prepare(
        `INSERT INTO work_item (id, title, priority, desc, metric, guardrails, cursor, repo, paused, project_id, kind, backend)
         VALUES (?, ?, 'Medium', ?, ?, ?, ?, ?, 1, ?, 'change', 'sl')`,
      ).run(key, d.title, text.outcome, text.metric, text.guardrails, firstStepIndex('change'), SL_REPO, project)
      insertSpawn(db, { parentId: PLAN, childId: key, requestKey: 'plan:file', seq: Number(d.id.slice(1)) })
    }
    db.prepare("INSERT INTO plan_draft (item_id, version, doc_json, source, created_by) VALUES (?, 1, ?, 'agent', 'PM agent')").run(
      PLAN,
      JSON.stringify({
        items: [
          { ...DRAFTS[A], revises: A, metric: ['Change set member A, sharper.', ...DRAFTS[A].metric.slice(1)] },
          { ...DRAFTS[B], revises: B, guardrails: ['Member B rule one.', 'Member B rule three.', 'Member B rule four.'] },
          { ...DRAFTS[C], revises: C, outcome: 'Change set member C: narrower now.' },
        ],
        shared_guardrails: SHARED,
        open_questions: [],
      }),
    )
  } finally {
    db.close()
  }
})

test.afterAll(() => verifySharedSession(GATE_PIN))

const revisions = (page) => page.getByRole('region', { name: 'Revisions' })
const changeSet = (page) => revisions(page).locator('.change-set')

async function openPlan(page) {
  await page.goto(`/${PLAN.toLowerCase()}`)
  await expect(revisions(page)).toBeVisible({ timeout: 10_000 })
}

test('one PIN applies the change set: flags first, the hand-edited item skipped and named, each applied item says who approved it', async ({ page }) => {
  await openPlan(page)
  // The region shows before its revisions load; wait for them, or a busy
  // host reads the button as absent and never records revision 1.
  const recordFirst = revisions(page).getByRole('button', { name: 'Record revision 1' })
  await expect(recordFirst.or(changeSet(page)).first()).toBeVisible({ timeout: 10_000 })
  if (await recordFirst.isVisible()) {
    await recordFirst.click()
    const pin = page.getByRole('dialog', { name: 'Enter your gate PIN' })
    await expect(pin.or(changeSet(page)).first()).toBeVisible()
    if (await pin.isVisible()) await answerPinDialog(page, GATE_PIN)
  }
  await expect(changeSet(page)).toContainText('Awaiting approval', { timeout: 10_000 })

  // A hand edit after the proposal.
  const db = openDb(DB_PATH)
  try {
    db.prepare('UPDATE work_item SET desc = ? WHERE id = ?').run(HAND_TEXT, C)
  } finally {
    db.close()
  }
  await page.reload()
  await expect(changeSet(page)).toContainText('1 item hand-edited since the proposal', { timeout: 10_000 })

  await changeSet(page).getByRole('button', { name: 'Review change set' }).click()
  const dialog = page.getByRole('dialog', { name: 'Approve change set' })
  const lines = dialog.getByRole('list', { name: 'Changes' }).getByRole('listitem')
  await expect(lines).toHaveCount(3)
  await expect(lines.filter({ hasText: B })).toContainText('Content loss: guardrails loses a reference value')
  await expect(lines.filter({ hasText: C })).toContainText('Will be skipped')
  await expect(dialog.getByRole('region', { name: 'Content-loss flags' })).toBeVisible()
  await expect(dialog.getByLabel('Gate PIN')).toBeDisabled()

  await dialog.getByRole('checkbox', { name: 'I have read the 1 content-loss flag' }).check()
  await expect(dialog.getByLabel('Gate PIN')).toBeEnabled()
  await dialog.getByLabel('Gate PIN').fill(GATE_PIN)
  await dialog.getByRole('button', { name: 'Apply 2 changes' }).click()
  await expect(dialog).toBeHidden()

  const result = changeSet(page).getByRole('list', { name: 'Apply result' })
  await expect(result.getByRole('listitem').filter({ hasText: A })).toContainText('Done')
  await expect(result.getByRole('listitem').filter({ hasText: B })).toContainText('Done')
  await expect(result.getByRole('listitem').filter({ hasText: C })).toContainText('Skipped')
  await expect(result.getByRole('listitem').filter({ hasText: C })).toContainText('edited by hand after the proposal')

  // Reloaded: each applied item's Activity names the Plan revision and approver.
  for (const key of [A, B]) {
    await page.goto(`/${key.toLowerCase()}`)
    await expect(page.getByText(new RegExp(`Changed by Plan ${PLAN} revision 1, approved by .+ at \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC\\.`))).toBeVisible({ timeout: 10_000 })
  }
  await expect(page.getByText('Member B rule four.', { exact: false }).first()).toBeVisible()
  await page.goto(`/${C.toLowerCase()}`)
  await expect(page.getByText(HAND_TEXT)).toBeVisible({ timeout: 10_000 })
  await expect(page.getByText(/Changed by Plan /)).toHaveCount(0)

  // Reopened: applied, and nothing is left to approve.
  await openPlan(page)
  await expect(changeSet(page)).toContainText('Applied · approved by', { timeout: 10_000 })
  await expect(changeSet(page).getByRole('button', { name: 'Review change set' })).toHaveCount(0)
})
