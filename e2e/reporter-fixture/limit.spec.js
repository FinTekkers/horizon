// HZ-1139: an expectation that never comes true fails at the expect limit the
// fixture config imports from the real one — about 10 s, not the old 30 s
// per-test limit. jsonl-reporter.test.mjs runs only this file and reads its
// duration from the finished line.
import { test, expect } from '@playwright/test'

test('a stuck expectation fails at the expect limit', async () => {
  await expect.poll(() => false).toBe(true)
})
