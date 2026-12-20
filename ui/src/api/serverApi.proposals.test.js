// HZ-1055 guardrail 3: an Agent-screen proposal's click posts to the item's
// own owner route with this session, and its body holds exactly the fields
// that route takes — the value, plus the ifUpdatedAt basis it checks.

import { afterEach, beforeEach, expect, test, vi } from 'vitest'

let fetchMock

beforeEach(() => {
  fetchMock = vi.fn(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) }))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

test('setItemPriority and sendItemFeedback post only the route’s own fields', async () => {
  const serverApi = await import('./serverApi')
  await serverApi.setItemPriority('HZ-12', 'High', { ifUpdatedAt: '2026-12-17 10:02:11' })
  await serverApi.sendItemFeedback('HZ-12', 'Keep the header row.', { ifUpdatedAt: '2026-12-17 10:02:11' })

  const [[priorityUrl, priority], [feedbackUrl, feedback]] = fetchMock.mock.calls
  expect(priorityUrl).toMatch(/\/api\/items\/HZ-12\/priority$/)
  expect(feedbackUrl).toMatch(/\/api\/items\/HZ-12\/feedback$/)
  expect(JSON.parse(priority.body)).toEqual({ priority: 'High', ifUpdatedAt: '2026-12-17 10:02:11' })
  expect(JSON.parse(feedback.body)).toEqual({ message: 'Keep the header row.', ifUpdatedAt: '2026-12-17 10:02:11' })
  for (const init of [priority, feedback]) {
    expect(init.method).toBe('POST')
    expect(init.headers['x-horizon-csrf']).toBe('1')
    expect(Object.keys(init.headers).filter((h) => /secret|approval/i.test(h))).toEqual([])
  }
})

test('a refusal rejects with the route’s own error code', async () => {
  fetchMock.mockResolvedValueOnce({ ok: false, status: 409, json: () => Promise.resolve({ error: 'item_changed' }) })
  const serverApi = await import('./serverApi')
  const err = await serverApi.setItemPriority('HZ-12', 'High', { ifUpdatedAt: 'old' }).catch((e) => e)
  expect([err.message, err.status]).toEqual(['item_changed', 409])
})
