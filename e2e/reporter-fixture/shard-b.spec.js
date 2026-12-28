// HZ-1139: the failing third of the shard-selection run (see shard-a.spec.js).
import { test, expect } from '@playwright/test'

test('shard selection b fails', () => {
  expect(1).toBe(2)
})
