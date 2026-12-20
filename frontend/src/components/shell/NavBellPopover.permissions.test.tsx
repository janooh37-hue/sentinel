import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const capabilityState = vi.hoisted(() => ({ allowed: new Set<string>() }))
const awaitingReturnCount = vi.hoisted(() => vi.fn((enabled: boolean) => (enabled ? 3 : 0)))
const flagCount = vi.hoisted(() => vi.fn((enabled: boolean) => (enabled ? 4 : 0)))
const scanInboxCount = vi.hoisted(() => vi.fn((enabled: boolean) => (enabled ? 5 : 0)))
const scanBack = vi.hoisted(() => vi.fn((_scope: string, enabled: boolean) => ({
  books: [],
  isLoading: false,
  count: enabled ? 2 : 0,
  enabled,
})))

vi.mock('@/lib/api', () => ({
  api: {
    getLedgerUnreadRecent: vi.fn().mockResolvedValue({ items: [], total_unread: 0 }),
    getLedgerUnreadCount: vi.fn().mockResolvedValue({ count: 0 }),
    getDecisionNotices: vi.fn().mockResolvedValue({ items: [], total: 0 }),
    getBookPostNotices: vi.fn().mockResolvedValue({ items: [], total: 0, has_earlier: false }),
    getInmateRegisterAwaitingClose: vi.fn().mockResolvedValue({ months: [], count: 0 }),
    getInboxSummary: vi.fn().mockResolvedValue({ unread: 0 }),
    listAuthUsers: vi.fn().mockResolvedValue([]),
    getExpirySummary: vi.fn().mockResolvedValue({ urgent: 1 }),
    getApprovalSummary: vi.fn().mockResolvedValue({
      can_view_sent: false,
      available_received_kinds: ['approver'],
      signature: { count: 1, oldest: null },
      review: { count: 0, oldest: null },
      sent: { count: 0, oldest: null },
      returned_count: 0,
      actionable_count: 1,
    }),
    markAllLedgerRead: vi.fn().mockResolvedValue(undefined),
  },
  apiErrorMessage: (error: unknown) => String(error),
}))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({
    capabilities: capabilityState.allowed,
    isLoading: false,
    has: (capability: string) => capabilityState.allowed.has(capability),
  }),
}))
vi.mock('@/lib/authContext', () => ({
  useAuth: () => ({ status: 'authed', user: { id: 1 } }),
}))
vi.mock('@/lib/useIdentity', () => ({ useIdentity: () => ({ isAdmin: false }) }))
vi.mock('@/pages/leaves/useAwaitingReturnCount', () => ({
  useAwaitingReturnCount: (enabled: boolean) => ({ data: { count: awaitingReturnCount(enabled) } }),
}))
vi.mock('@/pages/ledger/outlook/useFlagCount', () => ({
  useFlagCount: (enabled: boolean) => ({ data: { count: flagCount(enabled) } }),
}))
vi.mock('@/pages/scanBack/useScanBack', () => ({
  useScanBack: (scope: string, enabled: boolean) => scanBack(scope, enabled),
}))
vi.mock('@/pages/scanInbox/useScanInboxCount', () => ({
  useScanInboxCount: (enabled: boolean) => ({ data: { total: scanInboxCount(enabled) } }),
}))

import { api } from '@/lib/api'
import { NavBellPopover } from './NavBellPopover'

beforeEach(() => {
  vi.clearAllMocks()
  capabilityState.allowed = new Set(['books.approve', 'employees.view'])
})

afterEach(() => localStorage.removeItem('bell-cleared:1'))

it.each([false, true])('clears expiry and other reminders without changing their source (phone=%s)', async (phone) => {
  capabilityState.allowed = new Set(['expiry.view', 'leaves.view', 'documents.scan'])
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const expiry = { expired: 2, critical: 1, urgent: 3 }
  const key = ['expiry', 'summary']
  client.setQueryData(key, expiry)
  const mount = () => render(
    <QueryClientProvider client={client}>
      <MemoryRouter><NavBellPopover phone={phone} /></MemoryRouter>
    </QueryClientProvider>,
  )
  const view = mount()
  await userEvent.click(screen.getByRole('button', { name: /Notifications/ }))
  expect(await screen.findByText('Expiring documents')).toBeVisible()
  expect(screen.getByText('Scan inbox')).toBeVisible()
  const clear = screen.getByRole('button', { name: 'Clear all' })
  await waitFor(() => expect(clear).toBeEnabled())
  await userEvent.click(clear)
  expect(screen.getByRole('button', { name: 'Notifications' })).toBeVisible()
  expect(screen.queryByText('Expiring documents')).not.toBeInTheDocument()
  expect(screen.queryByText('Scan inbox')).not.toBeInTheDocument()
  expect(client.getQueryData(key)).toEqual(expiry)
  view.unmount()
  mount()
  await userEvent.click(screen.getByRole('button', { name: 'Notifications' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Show cleared notifications' }))
  expect(screen.getByText('Expiring documents')).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: 'Clear all' }))
  act(() => { client.setQueryData(key, { expired: 3, critical: 0, urgent: 3 }) })
  expect(await screen.findByText('Expiring documents')).toBeVisible()
  expect(screen.queryByText('Scan inbox')).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Notifications, 3 unread' })).toBeVisible()
})

it('shows assigned approvals — assignment-aware, not merely books.approve — while other denied signals stay hidden', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <NavBellPopover />
        <Routes>
          <Route path="/books/approvals" element={<div>approvals-route</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )

  await waitFor(() => {
    expect(api.getLedgerUnreadCount).not.toHaveBeenCalled()
    expect(api.getLedgerUnreadRecent).not.toHaveBeenCalled()
    expect(api.getApprovalSummary).toHaveBeenCalledOnce()
    expect(api.getExpirySummary).not.toHaveBeenCalled()
  })
  expect(flagCount).toHaveBeenCalledWith(false)
  expect(awaitingReturnCount).toHaveBeenCalledWith(false)
  expect(scanBack).toHaveBeenCalledWith('mine', false)
  expect(scanInboxCount).toHaveBeenCalledWith(false)

  await userEvent.click(screen.getByRole('button', { name: /notification/i }))
  expect(screen.getByText('Needs your attention')).toBeVisible()
  await userEvent.click(screen.getByText('Needs your attention'))
  expect(screen.getByText('approvals-route')).toBeVisible()
  expect(screen.queryByText('Expiring documents')).not.toBeInTheDocument()
  expect(screen.queryByText('Awaiting return form')).not.toBeInTheDocument()
  expect(screen.queryByRole('link', { name: /View all in inbox/i })).not.toBeInTheDocument()
})

it('shows the approvals row for a review-only user lacking books.approve entirely', async () => {
  capabilityState.allowed = new Set(['employees.view'])
  vi.mocked(api.getApprovalSummary).mockResolvedValue({
    can_view_sent: false,
    available_received_kinds: ['reviewer'],
    signature: { count: 0, oldest: null },
    review: { count: 1, oldest: null },
    sent: { count: 0, oldest: null },
    returned_count: 0,
    actionable_count: 1,
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <NavBellPopover />
      </MemoryRouter>
    </QueryClientProvider>,
  )

  await waitFor(() => expect(api.getApprovalSummary).toHaveBeenCalledOnce())
  await userEvent.click(screen.getByRole('button', { name: /notification/i }))
  expect(screen.getByText('Needs your attention')).toBeVisible()
})

it('requires books.edit for scan-back and documents.scan for scan-inbox', async () => {
  capabilityState.allowed = new Set(['books.view'])
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <NavBellPopover />
      </MemoryRouter>
    </QueryClientProvider>,
  )

  expect(scanBack).toHaveBeenCalledWith('mine', false)
  expect(scanInboxCount).toHaveBeenCalledWith(false)
  expect(api.getLedgerUnreadCount).not.toHaveBeenCalled()
  expect(api.getLedgerUnreadRecent).not.toHaveBeenCalled()
  expect(flagCount).toHaveBeenCalledWith(false)
  await userEvent.click(screen.getByRole('button', { name: /notification/i }))
  expect(screen.queryByText('Signed copy not filed')).not.toBeInTheDocument()
  expect(api.getInmateRegisterAwaitingClose).not.toHaveBeenCalled()
  expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument()
  expect(screen.queryByText('Scan inbox')).not.toBeInTheDocument()
})

it('shows scan-inbox only when documents.scan is granted', async () => {
  capabilityState.allowed = new Set(['documents.scan'])
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <NavBellPopover />
      </MemoryRouter>
    </QueryClientProvider>,
  )

  expect(scanInboxCount).toHaveBeenCalledWith(true)
  await userEvent.click(screen.getByRole('button', { name: /notification/i }))
  expect(screen.getByText('Scan inbox')).toBeVisible()
})
