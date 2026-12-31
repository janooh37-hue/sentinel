import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import i18n from '@/lib/i18n'
import { orgApi } from './adminApi'
import { OrgAdmin } from './OrgAdmin'

vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ has: () => true }) }))
vi.mock('@/lib/authContext', () => ({ useAuth: () => ({ user: { id: 1 } }) }))
vi.mock('./Departments', () => ({ Departments: () => null }))

afterEach(() => vi.restoreAllMocks())

it('shows UTC-tagged settings history in office time', async () => {
  vi.spyOn(orgApi, 'admin').mockResolvedValue({ departments: [], designations: [], people: [] } as never)
  vi.spyOn(orgApi, 'audit').mockResolvedValue([
    { id: 1, actor: 'Test Admin', action: 'department', target: 'x', at: '2026-12-30T20:30:00Z' },
  ])
  render(<QueryClientProvider client={new QueryClient()}><OrgAdmin /></QueryClientProvider>)
  await screen.findByRole('heading', { name: i18n.t('ledger.org.title') })
  fireEvent.click(screen.getByRole('button', { name: i18n.t('ledger.org.settingsAudit') }))
  expect(await screen.findByText('31/12/2026, 00:30')).toBeVisible()
})
