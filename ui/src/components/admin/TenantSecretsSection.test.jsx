// HZ-1126: a member's project secrets are write-only. The list shows names,
// the value box is a password box that Replace opens empty, and a saved
// value is never left in the page.

import { expect, test, vi, afterEach } from 'vitest'
import { render, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import * as api from '../../api'
import TenantSecretsSection from './TenantSecretsSection'

vi.mock('../../api', () => ({
  listTenantSecrets: vi.fn(),
  setTenantSecret: vi.fn(),
  removeTenantSecret: vi.fn(),
}))

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

const PROJECT = { id: 5 }
const VALUE = 'ui-sentinel-value-hz1126'
const STORED = { secrets: [{ name: 'FINTEKKERS_API_KEY', updatedAt: '2026-12-23T10:00:00.000Z' }] }

test('names only; Replace opens an empty password box; a save leaves no value in the page', async () => {
  api.listTenantSecrets.mockResolvedValue(STORED)
  api.setTenantSecret.mockResolvedValueOnce({ ok: true, name: 'FINTEKKERS_API_KEY', action: 'replace' })
  const { container } = render(<TenantSecretsSection project={PROJECT} />)

  expect(await screen.findByText('FINTEKKERS_API_KEY')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Replace FINTEKKERS_API_KEY' }))
  const box = screen.getByLabelText('New value for FINTEKKERS_API_KEY')
  expect(box.type).toBe('password')
  expect(box.value).toBe('')
  fireEvent.change(box, { target: { value: VALUE } })
  fireEvent.click(screen.getByRole('button', { name: 'Replace secret' }))

  await screen.findByText('FINTEKKERS_API_KEY saved. The next run of this project gets it.')
  expect(api.setTenantSecret).toHaveBeenCalledWith(5, 'FINTEKKERS_API_KEY', VALUE)
  expect(screen.getByLabelText('Value').value).toBe('')
  expect(container.innerHTML).not.toContain(VALUE)
})

test('a refused name shows the server’s own words, and an empty project says so', async () => {
  api.listTenantSecrets.mockResolvedValue({ secrets: [] })
  api.setTenantSecret.mockRejectedValueOnce(
    Object.assign(new Error('reserved_secret_name'), { status: 400, serverMessage: 'PATH is set by the farm and cannot be a project secret' }),
  )
  render(<TenantSecretsSection project={PROJECT} />)
  expect(await screen.findByText('No secrets yet.')).toBeTruthy()
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'path' } })
  fireEvent.change(screen.getByLabelText('Value'), { target: { value: VALUE } })
  fireEvent.click(screen.getByRole('button', { name: 'Save secret' }))
  expect((await screen.findByRole('alert')).textContent).toBe('PATH is set by the farm and cannot be a project secret')
  expect(api.setTenantSecret).toHaveBeenCalledWith(5, 'PATH', VALUE)
  await waitFor(() => expect(api.listTenantSecrets).toHaveBeenCalledTimes(1))
})
