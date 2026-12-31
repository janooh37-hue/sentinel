import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { beforeEach, expect, it, vi } from 'vitest'

import { feedbackApi, type FeedbackMineItem } from '@/lib/feedback'
import i18n from '@/lib/i18n'
import { NavBellPopover } from './NavBellPopover'

const auth = vi.hoisted(() => ({ scoped_role: null as 'inmate_reporter' | 'fleet_reporter' | null }))
const capabilityState = vi.hoisted(() => ({ allowed: new Set<string>() }))

vi.mock('@/lib/authContext', () => ({
  useAuth: () => ({ status: 'authed', user: { id: 7, role: 'operator', scoped_role: auth.scoped_role } }),
}))
vi.mock('@/lib/api', () => ({
  api: {
    getDecisionNotices: vi.fn().mockResolvedValue({ items: [], total: 0 }),
    getLedgerUnreadRecent: vi.fn().mockResolvedValue({ items: [], total_unread: 0 }),
  },
  apiErrorMessage: (error: unknown) => String(error),
}))
vi.mock('@/lib/feedback', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  feedbackApi: { listMine: vi.fn(), listInbox: vi.fn() },
}))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ has: (cap: string) => capabilityState.allowed.has(cap) }),
}))
vi.mock('@/lib/useIdentity', () => ({ useIdentity: () => ({ isAdmin: false }) }))
vi.mock('@/lib/useApprovalSummary', () => ({ useApprovalSummary: () => ({ data: undefined }) }))
vi.mock('@/pages/leaves/useAwaitingReturnCount', () => ({ useAwaitingReturnCount: () => 0 }))
vi.mock('@/pages/ledger/outlook/useFlagCount', () => ({ useFlagCount: () => 0 }))
vi.mock('@/pages/scanBack/useScanBack', () => ({ useScanBack: () => ({ count: 0 }) }))
vi.mock('@/pages/scanInbox/useScanInboxCount', () => ({ useScanInboxCount: () => 0 }))
vi.mock('@/pages/books/useInboxCount', () => ({ useInboxSummary: () => ({ data: { unread: 0 } }) }))
vi.mock('@/pages/application/statistics/useInmateRegister', () => ({
  useInmateAwaitingClose: () => ({ data: { count: 0, months: [] } }),
}))

function mine(id: number, unread: boolean): FeedbackMineItem {
  return {
    version: 1,
    category: 'general',
    confirmed_at: null,
    id,
    ref: `FB-${String(id).padStart(4, '0')}`,
    kind: 'problem',
    summary: 'Synthetic summary',
    status: 'planned',
    closure_reason: null,
    stops_work: false,
    created_at: '2026-12-01T08:00:00Z',
    activity_at: '2026-12-02T08:00:00Z',
    unread,
    tracked_with_related: false,
  }
}

function LocationProbe() {
  return <span data-testid="location">{useLocation().pathname}</span>
}

function renderBell(portal_phones: number | null = 0) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  if (!auth.scoped_role && portal_phones !== null) {
    client.setQueryData(['notifications', 'counts'], { decisions: 0, feedback_mine: 2, feedback_inbox: 4, portal_phones })
  }
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <NavBellPopover />
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return client
}

beforeEach(async () => {
  vi.clearAllMocks()
  auth.scoped_role = null
  capabilityState.allowed = new Set()
  await i18n.changeLanguage('en')
  vi.mocked(feedbackApi.listMine).mockResolvedValue([mine(1, true), mine(2, false), mine(3, true)])
})

it('has no Feedback inbox row or inbox request without feedback.manage', async () => {
  renderBell()
  await userEvent.click(await screen.findByRole('button', { name: 'Notifications, 2 unread' }))

  expect(screen.getByRole('button', { name: /My feedback/ })).toHaveTextContent('2 submissions have an update')
  expect(screen.queryByText('Feedback inbox')).not.toBeInTheDocument()
  expect(feedbackApi.listInbox).not.toHaveBeenCalled()
})

it('counts unread inbox submissions for a feedback.manage holder and opens the Feedback inbox', async () => {
  capabilityState.allowed = new Set(['feedback.manage'])
  renderBell()
  await userEvent.click(await screen.findByRole('button', { name: 'Notifications, 6 unread' }))

  expect(feedbackApi.listMine).not.toHaveBeenCalled()
  expect(feedbackApi.listInbox).not.toHaveBeenCalled()
  const row = screen.getByRole('button', { name: /Feedback inbox/ })
  expect(row).toHaveTextContent('4 unread submissions')
  await userEvent.click(row)
  expect(screen.getByTestId('location')).toHaveTextContent('/feedback-inbox')
})

it('hides a cached phone count and its action after access ends', async () => {
  renderBell(1)
  await userEvent.click(await screen.findByRole('button', { name: 'Notifications, 2 unread' }))
  expect(screen.queryByRole('button', { name: /Phone waiting for approval/ })).toBeNull()
  expect(screen.getByRole('button', { name: /My feedback/ })).toBeVisible()
})

it('shows an employee phone that waits for approval and opens the requests', async () => {
  capabilityState.allowed.add('portal.manage')
  renderBell(1)
  await userEvent.click(await screen.findByRole('button', { name: 'Notifications, 3 unread' }))
  const row = screen.getByRole('button', { name: /Phone waiting for approval/ })
  expect(row).toHaveTextContent('1 employee can’t open their page yet')
  await userEvent.click(row)
  expect(screen.getByTestId('location')).toHaveTextContent('/employee-requests')
})

it('keeps a dismissed phone hidden while counts reload', async () => {
  capabilityState.allowed.add('portal.manage')
  try {
    renderBell(1)
    await userEvent.click(await screen.findByRole('button', { name: 'Notifications, 3 unread' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Clear all' }))
    cleanup()
    const client = renderBell(null)
    client.setQueryData(['notifications', 'counts'], { decisions: 0, feedback_mine: 2, portal_phones: 1 })
    await userEvent.click(screen.getByRole('button', { name: 'Notifications' }))
    await screen.findByRole('button', { name: 'Show cleared notifications' })
    expect(screen.queryByText('Phone waiting for approval')).toBeNull()
  } finally {
    localStorage.removeItem('bell-cleared:7')
  }
})

it('keeps cleared fleet feedback hidden while a new session reloads the same list', async () => {
  auth.scoped_role = 'fleet_reporter'
  vi.mocked(feedbackApi.listMine).mockResolvedValue([mine(5, true)])
  try {
    renderBell()
    await userEvent.click(await screen.findByRole('button', { name: 'Notifications, 1 unread' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Clear all' }))
    expect(screen.queryByText('My feedback')).not.toBeInTheDocument()
    cleanup()
    renderBell()
    await userEvent.click(screen.getByRole('button', { name: 'Notifications' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Show cleared notifications' }))
    expect(screen.getByText('My feedback')).toBeVisible()
  } finally {
    localStorage.removeItem('bell-cleared:7')
  }
})

it('shows My feedback in the fleet reporter bell and opens /feedback', async () => {
  auth.scoped_role = 'fleet_reporter'
  vi.mocked(feedbackApi.listMine).mockResolvedValue([mine(5, true)])
  renderBell()
  await userEvent.click(await screen.findByRole('button', { name: 'Notifications, 1 unread' }))

  await userEvent.click(screen.getByRole('button', { name: /My feedback/ }))
  await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/feedback$/))
  expect(feedbackApi.listInbox).not.toHaveBeenCalled()
})
