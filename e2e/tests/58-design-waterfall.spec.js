// HZ-1033 metric 3 and guardrail 4, the owner's click path: a design round on
// a box with FARM_DESIGN_BACKEND unset walked the waterfall past Claude Design
// (its probe failed) and Studio (no `meta`) and drew a Horizon page. The farm's
// result is POSTed to the farm callback with the suite's farm secret, so the
// server's provenance check and the design_skipped column are on the path.
// Each skip's reason carries a token and a host path, as a careless farm might
// send: the card names the tool and both skips in the card's own words, after
// a reload too, and neither the token nor the path reaches the page.
//
// The item is seeded at its design sub-step with the run in flight, as the
// server leaves it when it dispatches the round; there is no farm here, so the
// design page's shots are fulfilled in the browser.

import { test, expect } from '../fixtures/test-base.js'
import { openDb, insertItem, insertProject, insertStepRun } from '../fixtures/seed.js'
import { requiredStepIndex } from '../../domain/js/lifecycle.js'

const DB_PATH = process.env.HORIZON_E2E_DB
const SERVER = `http://localhost:${process.env.HORIZON_E2E_PORT}`
const FARM = { 'x-farm-secret': process.env.HORIZON_E2E_FARM_SECRET }
const ID = 'HZ-E2E-WATERFALL'
const FIRST_GATE = requiredStepIndex('Approve & prioritize this work')
const SUB = { id: 'design-screens', label: 'Design the screens', kind: 'opening', anchor: 1, persona: null, output: 'design' }
const PAGE_LINK = `/api/items/${ID}/design-page`
const LEAKS = ['sk-ant-test123', '/home/ubuntu/x']
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64')
const sqliteNow = () => new Date().toISOString().replace('T', ' ').slice(0, 19)

// The item at its design sub-step with an active run, or null when an earlier
// worker already finished the round.
function seedRun() {
  const db = openDb(DB_PATH)
  try {
    if (db.prepare('SELECT 1 FROM work_item WHERE id = ?').get(ID)) return null
    const projectId = insertProject(db, { name: 'E2E Design waterfall' })
    db.prepare('UPDATE project SET definitions_enabled = 1 WHERE id = ?').run(projectId)
    insertItem(db, { id: ID, title: 'E2E fixture — a design round that walked the waterfall', cursor: SUB.anchor, project_id: projectId })
    db.prepare('UPDATE work_item SET substeps_json = ?, substep_cursor = ?, substep_pending_json = ? WHERE id = ?').run(
      JSON.stringify([SUB]),
      SUB.id,
      JSON.stringify({ returnKey: null, brief: 'Draw the board.', kind: 'run', overrideReason: null, who: 'Horizon' }),
      ID,
    )
    const runId = Number(insertStepRun(db, { itemId: ID, stepIndex: SUB.anchor, attempt: 1, agent: 'PM', status: 'active', startedAt: sqliteNow() }))
    db.prepare('UPDATE step_run SET substep_id = ? WHERE id = ?').run(SUB.id, runId)
    return runId
  } finally {
    db.close()
  }
}

test('a waterfall round’s card names its tool and both skips, after a reload too, with no token or path', async ({ page, request }) => {
  const runId = seedRun()
  if (runId != null) {
    const res = await request.post(`${SERVER}/api/farm/steps/${runId}/complete`, {
      headers: FARM,
      data: {
        summary: 'drew the screens as a Horizon page',
        artifacts: {
          artifact_md: `**Design page:** [Open the design page](${PAGE_LINK}) · round 1\n\nNew design page.`,
          design: {
            tool: 'html',
            system: 'horizon-production',
            fallback_from: 'claude',
            skipped: [
              { tool: 'claude', code: 'claude_probe_failed', reason: `the probe failed: ${LEAKS[0]} in ${LEAKS[1]}` },
              { tool: 'studio', code: 'studio_not_installed', reason: `no meta under ${LEAKS[1]}` },
            ],
          },
          design_page: { round: 1, sha256: '1'.repeat(64), bytes: 120, shots: { desktop: 'page-r1-desktop.png', phone: 'page-r1-phone.png' } },
        },
      },
    })
    expect(res.status()).toBe(200)
    // The design panel is the first gate's; the steps in between are not this test's.
    const db = openDb(DB_PATH)
    try {
      db.prepare('UPDATE work_item SET cursor = ?, substep_cursor = NULL WHERE id = ?').run(FIRST_GATE, ID)
    } finally {
      db.close()
    }
  }
  await page.context().route(`**${PAGE_LINK}/shots/*`, (route) => route.fulfill({ status: 200, contentType: 'image/png', body: PNG }))

  async function expectCard() {
    const panel = page.getByTestId('design-panel')
    await expect(panel).toBeVisible({ timeout: 15_000 })
    await expect(panel.getByTestId('design-tool')).toHaveText('Drawn with Horizon page (horizon-production)')
    const skips = panel.getByRole('list', { name: 'Tools skipped before Horizon page' }).getByRole('listitem')
    await expect(skips).toHaveCount(2)
    await expect(skips.nth(0)).toContainText('Claude Design')
    await expect(skips.nth(0)).toContainText('the Claude Design probe failed on this box')
    await expect(skips.nth(1)).toContainText('Meta Studio')
    await expect(skips.nth(1)).toContainText('Meta Studio (meta) is not installed on this box')
    const row = page.getByTestId('substep-row').filter({ hasText: SUB.label })
    await expect(row.getByTestId('substep-tool')).toHaveText('Drawn with Horizon page (horizon-production) · Claude Design and Meta Studio skipped')
    const text = await page.locator('body').innerText()
    for (const leak of LEAKS) expect(text).not.toContain(leak)
  }

  await page.goto(`/${ID.toLowerCase()}`)
  await expectCard()
  await page.reload()
  await expectCard()
})
