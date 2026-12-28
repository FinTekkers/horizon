// HZ-1139: one of three files run-shards.test.mjs shards (`--grep` picks all
// three, so the run stays sharded). run-shards.test.mjs runs only these.
import { test, expect } from '@playwright/test'

test('shard selection a passes', () => {
  expect(1).toBe(1)
})
