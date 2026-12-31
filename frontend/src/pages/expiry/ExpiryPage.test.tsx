import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'

import { api, ApiError, type ExpiryItem } from '@/lib/api'
import i18n from '@/lib/i18n'
import { ExpiryPage } from './ExpiryPage'

vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ has: () => false }) }))

function LocationProbe(): React.JSX.Element {
  const loc = useLocation()
  return <span data-testid="location">{loc.pathname}{loc.search}</span>
}

const expired: ExpiryItem = {
  employee_id: 'G1', name_en: 'Test Employee', name_ar: 'موظف', doc_type: 'passport',
  expiry_date: '2026-09-30', days_remaining: -1, bucket: 'expired',
}

afterEach(async () => {
  vi.restoreAllMocks()
  await i18n.changeLanguage('en')
})

it.each(['en', 'ar'])('keeps overdue documents and their dates in both expiry windows in %s', async (language) => {
  await i18n.changeLanguage(language)
  vi.spyOn(api, 'getExpiry').mockImplementation(async (within) => [expired, {
    ...expired, employee_id: 'G2', doc_type: 'uae_id', bucket: 'soon',
    expiry_date: within === 30 ? '2026-10-31' : '2026-12-30', days_remaining: within ?? 90,
  }])
  const user = userEvent.setup()
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter><ExpiryPage /></MemoryRouter>
    </QueryClientProvider>,
  )
  await screen.findByText('2026-12-30')
  expect(screen.queryByRole('button', { name: i18n.t('expiry.bulk.title') })).toBeNull()
  expect(screen.getByText(expired.expiry_date)).toBeVisible()
  await user.click(screen.getByRole('combobox', { name: i18n.t('expiry.filters.window') }))
  await user.click(await screen.findByRole('option', { name: i18n.t('expiry.filters.window30') }))
  await screen.findByText('2026-10-31')
  expect(screen.getByText(expired.expiry_date)).toHaveAttribute('dir', 'ltr')
  expect(screen.queryByText('2026-12-30')).toBeNull()
})

it('switches between board and list and remembers the choice in the URL', async () => {
  vi.spyOn(api, 'getExpiry').mockResolvedValue([expired])
  const getBoard = vi.spyOn(api, 'getExpiryBoard').mockResolvedValue({ items: [], missing: [] })
  const user = userEvent.setup()
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/expiry']}>
        <ExpiryPage />
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  expect(await screen.findByRole('heading', { name: 'Document Expiry' })).toBeInTheDocument()
  expect(getBoard).not.toHaveBeenCalled()

  await user.click(screen.getByRole('tab', { name: 'Board' }))
  await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/expiry?view=board'))
  expect(getBoard).toHaveBeenCalledWith(90)
  expect(await screen.findByRole('heading', { name: 'Renewals' })).toBeInTheDocument()
  expect(
    screen.getByText('Training certificates are renewed by another course and stay in the list.'),
  ).toBeInTheDocument()

  await user.click(screen.getByRole('tab', { name: 'List' }))
  await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/expiry$/))
  expect(await screen.findByRole('heading', { name: 'Document Expiry' })).toBeInTheDocument()
})

it.each([
  ['a busy server keeps the last list and says so', 503, true],
  ['a refusal takes the list away', 403, false],
])('when a refresh fails, %s', async (_label, status, kept) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(['expiry', 90, 'all'], [expired], { updatedAt: 1 })
  vi.spyOn(api, 'getExpiry').mockRejectedValue(new ApiError(status, 'FAILED', 'failed'))
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter><ExpiryPage /></MemoryRouter>
    </QueryClientProvider>,
  )
  if (kept) {
    expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('common.refreshFailed'))
    expect(screen.getByText('Test Employee')).toBeVisible()
  } else {
    expect(await screen.findByText(i18n.t('common.loadError'))).toBeVisible()
    expect(screen.queryByText('Test Employee')).toBeNull()
  }
})
