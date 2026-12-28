// HZ-949: a browser-free Playwright project for jsonl-reporter.test.mjs.
// Outside ./tests, so the real suite never runs it. Same reporter list as the
// real config; FIXTURE_NO_JSONL=1 leaves out the JSON lines (the baseline).
// HZ-1139: same time limits as the real config, imported, not copied — the
// limit spec below proves what a stuck expectation costs.
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { e2eReporters } from '../reporters.js'
import { E2E_TIMEOUT, E2E_ACTION_TIMEOUT, E2E_NAVIGATION_TIMEOUT, E2E_EXPECT_TIMEOUT } from '../playwright.config.js'

export default {
  testDir: '.',
  workers: 1,
  retries: 0,
  timeout: E2E_TIMEOUT,
  expect: { timeout: E2E_EXPECT_TIMEOUT },
  use: { actionTimeout: E2E_ACTION_TIMEOUT, navigationTimeout: E2E_NAVIGATION_TIMEOUT },
  outputDir: process.env.FIXTURE_OUTPUT_DIR || join(tmpdir(), 'horizon-reporter-fixture-results'),
  reporter: e2eReporters(process.env.HORIZON_TEST_REPORT_DIR, { jsonl: !process.env.FIXTURE_NO_JSONL }),
}
