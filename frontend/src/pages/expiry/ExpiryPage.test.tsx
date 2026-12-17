import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'

import { api, type ExpiryItem } from '@/lib/api'
import i18n from '@/lib/i18n'
import { ExpiryPage } from './ExpiryPage'

vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ has: () => false }) }))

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
