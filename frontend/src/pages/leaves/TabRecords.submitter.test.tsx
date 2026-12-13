import { setTimeout as delay } from 'node:timers/promises'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { api, ApiError } from '@/lib/api'
import type * as ApiModule from '@/lib/api'
import type { LeaveRead } from '@/lib/api'
import i18n from '@/lib/i18n'
import { TabRecords } from './TabRecords'

let compact: boolean
beforeEach(() => {
  compact = true
  const matchMedia = window.matchMedia
  vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
    ...matchMedia(query),
    matches: compact && query === '(width < 48rem)',
  }))
})
const granted = vi.hoisted(() => new Set(['leaves.view']))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ has: (cap: string) => granted.has(cap), isLoading: false }),
}))
vi.mock('@/components/notify/SendButton', () => ({ SendButton: () => null }))
vi.mock('@/lib/api', async (original) => {
  const actual = await original<typeof ApiModule>()
  return {
    ...actual,
    api: {
      ...actual.api,
      getLeave: vi.fn(),
      listLeaves: vi.fn().mockResolvedValue({ items: [], total: 0 }),
    },
  }
})

const leave: LeaveRead = {
  id: 1,
  employee_id: 'G100',
  employee_name_en: 'Leave subject',
  employee_name_ar: 'الموظف',
  leave_type: 'Annual Leave',
  start_date: '2026-11-20',
  end_date: '2026-11-29',
  days: 10,
  status: 'Approved',
  created_at: '2026-10-19T10:00:00',
  submitted_by_g: 'G200',
  request_date: null,
  doc_path: null,
  certificate_path: null,
}

function renderDrawer(submittedBy: string | null, status: LeaveRead['status'] = leave.status) {
  vi.mocked(api.getLeave).mockResolvedValue({ ...leave, status, submitted_by_g: submittedBy })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/leaves?open=1']}>
        <TabRecords />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return client
}

afterEach(async () => {
  vi.restoreAllMocks()
  vi.mocked(api.listLeaves).mockResolvedValue({ items: [], total: 0, limit: 500, offset: 0 })
  granted.delete('leaves.edit')
  granted.delete('leaves.delete')
  await i18n.changeLanguage('en')
})

describe('leave editor refresh', () => {
  it.each([
    ['mobile', 503], ['desktop', 503], ['mobile', 401], ['mobile', 403], ['mobile', 404], ['desktop', 403],
  ] as const)('protects a pending edit on %s when refresh returns %s', async (surface, status) => {
    const phone = surface === 'mobile'
    compact = phone
    granted.add('leaves.edit')
    if (!phone) {
      vi.mocked(api.listLeaves).mockResolvedValue({
        items: [{ ...leave, status: 'Pending', has_certificate: false }], total: 1, limit: 500, offset: 0,
      })
    }
    const client = renderDrawer('G200', 'Pending')
    fireEvent.click(await screen.findByRole('button', { name: i18n.t('leaves.edit.action') }))
    const editor = await screen.findByRole('dialog', { name: i18n.t('leaves.edit.title') })
    const notes = within(editor).getByRole('textbox', { name: i18n.t('leaves.report.notes') })
    fireEvent.change(notes, { target: { value: 'Keep these dates' } })
    const error = new ApiError(status, `HTTP_${status}`, 'Refresh failed')
    if (phone) vi.mocked(api.getLeave).mockRejectedValue(error)
    else vi.mocked(api.listLeaves).mockRejectedValue(error)
    const queryKey = phone ? ['leave', 1] : ['leaves-list', 'report-all']
    await act(async () => {
      await client.refetchQueries({ queryKey })
      await delay(0)
    })
    if (status === 503) {
      expect(editor).toBeInTheDocument()
      expect(screen.getByDisplayValue('Keep these dates')).toBeInTheDocument()
      expect(await screen.findByText(i18n.t('leaves.refreshFailed'))).toBeInTheDocument()
    } else {
      await waitFor(() => expect(editor).not.toBeInTheDocument())
      expect(screen.queryByText('G200')).toBeNull()
      expect(screen.queryByDisplayValue('Keep these dates')).toBeNull()
    }
  })
})

describe('mobile leave submission details', () => {
  it('retries a failed deep link and keeps decision and delete controls out of a viewer’s drawer', async () => {
    vi.mocked(api.getLeave).mockRejectedValueOnce(new Error('offline'))
    renderDrawer('G200')
    const drawer = within(await screen.findByRole('dialog'))
    fireEvent.click(await drawer.findByRole('button', { name: 'Retry' }))
    expect(await drawer.findByText('G200')).toBeVisible()
    expect(drawer.queryByRole('textbox')).toBeNull()
    expect(drawer.queryByRole('button', { name: i18n.t('leaves.amend.action') })).toBeNull()
    expect(drawer.queryByRole('button', { name: 'Delete' })).toBeNull()
  })

  it('allows separate delete permission but Escape only backs out of confirmation', async () => {
    granted.add('leaves.delete')
    renderDrawer('G200')
    const drawer = within(await screen.findByRole('dialog'))
    fireEvent.click(await drawer.findByRole('button', { name: 'Delete' }))
    expect(drawer.getByRole('button', { name: 'Confirm delete' })).toBeVisible()
    expect(drawer.getByRole('button', { name: 'Cancel' })).toHaveFocus()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(drawer.getByRole('button', { name: 'Delete' })).toBeVisible()
    expect(drawer.queryByRole('textbox')).toBeNull()
  })

  it.each(['en', 'ar'])('shows the original filer beside the date in %s', async (language) => {
    await i18n.changeLanguage(language)
    renderDrawer('G200')
    const dateArea = (await screen.findByText(i18n.t('leaves.report.filed'))).parentElement!
    expect(within(dateArea).getByText(i18n.t('leaves.report.submittedBy'))).toBeVisible()
    expect(within(dateArea).getByText('G200')).toHaveAttribute('dir', 'ltr')
    expect(within(dateArea).queryByText('G100')).not.toBeInTheDocument()
    expect(within(dateArea).getByText(/2026/)).toBeVisible()
  })

  it.each(['en', 'ar'])('keeps only the date for unknown filers in %s', async (language) => {
    await i18n.changeLanguage(language)
    renderDrawer(null)
    const dateArea = (await screen.findByText(i18n.t('leaves.report.filed'))).parentElement!
    expect(within(dateArea).getByText(/2026/)).toBeVisible()
    expect(within(dateArea).queryByText(i18n.t('leaves.report.submittedBy'))).not.toBeInTheDocument()
    expect(within(dateArea).queryByText('G100')).not.toBeInTheDocument()
  })
})
