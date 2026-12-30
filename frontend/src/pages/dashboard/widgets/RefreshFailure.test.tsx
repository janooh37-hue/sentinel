import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'

import { api, ApiError } from '@/lib/api'
import i18n from '@/lib/i18n'
import { ReturningWidget } from './ReturningWidget'

vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ has: () => true }) }))

const item = {
  employee_id: 'G1', employee_name_en: 'Test Employee', employee_name_ar: null, leave_id: 1,
  leave_type: 'Annual', start_date: '2026-12-01', end_date: '2026-12-30', days_remaining: 1,
}

afterEach(() => { vi.restoreAllMocks() })

it.each([[503, true], [403, false]])('a widget whose refresh fails with %i keeps its rows and count: %s', async (status, kept) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(['dashboard'], { upcoming_leave_ends: [item, { ...item, leave_id: 2, employee_id: 'G2' }] }, { updatedAt: 1 })
  vi.spyOn(api, 'getDashboardSummary').mockRejectedValue(new ApiError(status, 'FAILED', 'failed'))
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter><ReturningWidget tier="list" rows={5} /></MemoryRouter>
    </QueryClientProvider>,
  )
  if (kept) {
    expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('common.refreshFailed'))
    expect(screen.getByRole('button', { name: i18n.t('common.retry') })).toBeVisible()
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent(/2$/)
  } else {
    await vi.waitFor(() => expect(screen.getByRole('heading', { level: 3 })).not.toHaveTextContent(/2$/))
    expect(screen.queryByText('Test Employee')).toBeNull()
    expect(screen.queryByText(i18n.t('common.refreshFailed'))).toBeNull()
  }
})
