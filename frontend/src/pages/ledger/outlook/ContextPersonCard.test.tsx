import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import { ContextPersonCard } from './ContextPersonCard'

vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ has: (cap: string) => cap === 'leaves.view' || cap === 'employees.view' }),
}))

it('rechecks recent absence activity every time the Ledger card opens', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } })
  const employee = { id: 'G100', name_en: 'Test Guard', status: 'Active' }
  const detail = { employee, stats: { leaves_allowed_days: 30, leaves_taken_days: 0 } }
  const absence = { kind: 'absence', ref_id: 1, when: '2026-07-09', summary: 'Private absence' }
  vi.spyOn(api, 'getEmployee').mockResolvedValue(employee as never)
  vi.spyOn(api, 'getEmployeeDetail')
    .mockResolvedValueOnce({ ...detail, recent_activity: [absence] } as never)
    .mockResolvedValueOnce({ ...detail, recent_activity: [] } as never)
  try {
    render(<QueryClientProvider client={client}><ContextPersonCard employeeId="G100" /></QueryClientProvider>)
    const header = screen.getByTestId('cx-person-header')
    fireEvent.click(header)
    expect(await screen.findByText(/Private absence/)).toBeVisible()
    fireEvent.click(header)
    fireEvent.click(header)
    expect(screen.queryByText(/Private absence/)).toBeNull()
    expect(await screen.findByTestId('cx-status-badge')).toBeVisible()
    expect(screen.queryByText(/Private absence/)).toBeNull()
  } finally {
    vi.restoreAllMocks()
  }
})
