import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { api, type DecisionNotice, type NotificationCounts } from '@/lib/api'
import i18n from '@/lib/i18n'
import { NavBellPopover } from './NavBellPopover'

const auth = vi.hoisted(() => ({ role: 'staff', scoped_role: null as 'inmate_reporter' | 'fleet_reporter' | null, canViewBooks: false }))
vi.mock('@/lib/authContext', () => ({
  useAuth: () => ({ status: 'authed', user: { id: 7, role: auth.role, scoped_role: auth.scoped_role } }),
}))
vi.mock('@/lib/api', () => ({
  api: {
    getDecisionNotices: vi.fn(),
    getBookPostNotices: vi.fn(),
    markBookPostNoticesSeen: vi.fn().mockResolvedValue(undefined),
    getLedgerUnreadRecent: vi.fn(),
    getLedgerUnreadCount: vi.fn(),
    getApprovalSummary: vi.fn(),
    getNotificationCounts: vi.fn(),
    getInmateRegisterAwaitingClose: vi.fn(),
    getInboxSummary: vi.fn(),
    markBookSeen: vi.fn().mockResolvedValue(undefined),
    markDecisionsSeen: vi.fn().mockResolvedValue(undefined),
    markAllLedgerRead: vi.fn().mockResolvedValue(undefined),
  },
  apiErrorMessage: (error: unknown) => String(error),
}))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({
    has: (cap: string) => cap === 'ledger.view' || ((cap === 'books.view' || cap === 'books.ledger') && auth.canViewBooks),
  }),
}))
vi.mock('@/lib/useIdentity', () => ({ useIdentity: () => ({ isAdmin: false }) }))
vi.mock('@/lib/useApprovalSummary', () => ({ useApprovalSummary: () => ({ data: undefined }) }))
vi.mock('@/pages/leaves/useAwaitingReturnCount', () => ({ useAwaitingReturnCount: () => ({ data: { count: 0 } }) }))
vi.mock('@/pages/ledger/outlook/useFlagCount', () => ({ useFlagCount: () => ({ data: { count: 0 } }) }))
vi.mock('@/pages/scanBack/useScanBack', () => ({ useScanBack: () => ({ count: 0 }) }))
vi.mock('@/pages/scanInbox/useScanInboxCount', () => ({ useScanInboxCount: () => ({ data: { total: 0 } }) }))
vi.mock('@/pages/books/useInboxCount', () => ({ useInboxSummary: () => ({ data: { unread: 0 } }) }))
vi.mock('@/pages/application/statistics/useInmateRegister', () => ({ useInmateAwaitingClose: () => ({ data: { count: 0, months: [] } }) }))

function notice(overrides: Partial<DecisionNotice> = {}): DecisionNotice {
  return {
    book_id: 48,
    version_id: 5,
    ref_number: 'GS-0048',
    subject: 'Leave request',
    verdict: 'approved',
    is_report: false,
    decided_at: '2026-10-27T09:00:00Z',
    decider_name: 'Manager Khalid',
    decider_name_ar: 'خالد',
    note: null,
    ...overrides,
  }
}

function LocationProbe() {
  const location = useLocation()
  return <span data-testid="location">{location.pathname}{location.search}</span>
}

const counts: NotificationCounts = {
  approvals: 0, decisions: 1, emails: 0, inbox: 0, leaves: 0, scans: 0,
  feedback_mine: 0, feedback_inbox: 0,
  monthly_reviews: 0, monthly_approvals: 0, book_post: 0, portal_phones: 0,
}

function renderBell(phone = false, decisionCount = 1) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  qc.setQueryData(['notifications', 'counts'], { ...counts, decisions: decisionCount })
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter><NavBellPopover phone={phone} /><LocationProbe /></MemoryRouter>
    </QueryClientProvider>,
  )
  return qc
}

beforeEach(async () => {
  vi.clearAllMocks()
  auth.role = 'staff'
  auth.scoped_role = null
  auth.canViewBooks = false
  await i18n.changeLanguage('en')
  vi.mocked(api.getLedgerUnreadCount).mockResolvedValue({ count: 0 })
  vi.mocked(api.getLedgerUnreadRecent).mockResolvedValue({ items: [], total_unread: 0 })
  vi.mocked(api.getDecisionNotices).mockImplementation(async after =>
    after ? { items: [], total: 0 } : { items: [notice()], total: 1 })
  vi.mocked(api.getBookPostNotices).mockResolvedValue({ items: [], total: 0, has_earlier: false })
})

it('uses the live correspondence count and acknowledges the specific notice when opened', async () => {
  auth.canViewBooks = true
  vi.mocked(api.getDecisionNotices).mockResolvedValue({ items: [], total: 0 })
  vi.mocked(api.getBookPostNotices).mockResolvedValue({
    has_earlier: false,
    items: [{
      id: 37, kind: 'forward', url: '/ledger?tab=books&post=12', created_at: '2026-10-27T09:00:00Z',
    }],
    total: 1,
  })
  const qc = renderBell(true, 0)
  act(() => { qc.setQueryData(['notifications', 'counts'], { ...counts, decisions: 0, book_post: 1 }) })
  const bell = await screen.findByRole('button', { name: 'Notifications, 1 unread' })
  expect(api.getBookPostNotices).not.toHaveBeenCalled()
  await userEvent.click(bell)
  await userEvent.click(await screen.findByRole('button', { name: name => name.startsWith(i18n.t('ledger.post.notices.forward')) }))
  expect(screen.getByTestId('location')).toHaveTextContent('/ledger?tab=books&post=12')
  expect(api.markBookPostNoticesSeen).toHaveBeenCalledWith([37])
})

it('clears correspondence locally and counts arrivals beyond the preview without acknowledging it', async () => {
  auth.canViewBooks = true
  vi.mocked(api.getDecisionNotices).mockResolvedValue({ items: [], total: 0 })
  const post = { id: 37, kind: 'forward' as const, url: '/ledger?tab=books&post=12', created_at: '2026-10-27T09:00:00Z' }
  vi.mocked(api.getBookPostNotices).mockImplementation(async afterId => afterId === 37
    ? { items: [], total: 0, has_earlier: true }
    : { items: [post], total: 1, has_earlier: false })
  const qc = renderBell(false, 0)
  await userEvent.click(screen.getByRole('button', { name: 'Notifications' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Clear all' }))
  expect(await screen.findByRole('button', { name: 'Show cleared notifications' })).toBeVisible()
  expect(api.markBookPostNoticesSeen).not.toHaveBeenCalled()
  vi.mocked(api.getBookPostNotices).mockResolvedValue({
    items: [43, 42, 41, 40, 39].map(id => ({ ...post, id })), total: 6, has_earlier: false,
  })
  await act(async () => { await qc.invalidateQueries({ queryKey: ['book-post', 'notices'] }) })
  expect(await screen.findByRole('button', { name: 'Notifications, 6 unread' })).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Show cleared notifications' })).not.toBeInTheDocument()
})

it('keeps the closed badge live without loading previews, then loads both feeds on open', async () => {
  vi.mocked(api.getLedgerUnreadCount).mockResolvedValue({ count: 2 })
  vi.mocked(api.getLedgerUnreadRecent).mockResolvedValue({
    items: [{
      id: 9, subject: 'Updated roster', counterparty: 'HR',
      counterparty_name: null, entry_date: '2026-10-27', preview: '', attachment_count: 0,
    }],
    total_unread: 2,
  })
  const qc = renderBell(false, 0)
  expect(await screen.findByRole('button', { name: 'Notifications, 2 unread' })).toBeVisible()

  act(() => { qc.setQueryData(['notifications', 'counts'], counts) })
  const bell = await screen.findByRole('button', { name: 'Notifications, 3 unread' })
  expect(bell).toBeVisible()
  expect(api.getDecisionNotices).not.toHaveBeenCalled()
  expect(api.getLedgerUnreadRecent).not.toHaveBeenCalled()

  await userEvent.click(bell)
  expect(await screen.findByRole('button', { name: /Approved · GS-0048/ })).toBeVisible()
  expect(await screen.findByRole('button', { name: /Updated roster/ })).toBeVisible()
})

it('distinguishes an unavailable decision feed from a successful empty inbox and retries only that feed', async () => {
  vi.mocked(api.getDecisionNotices).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ items: [], total: 0 })
  renderBell()
  await userEvent.click(screen.getByRole('button', { name: /Notifications/ }))
  const retry = await screen.findByRole('button', { name: 'Retry' })
  expect(screen.queryByText('No unread notifications')).not.toBeInTheDocument()
  await userEvent.click(retry)
  expect(await screen.findByText('No unread notifications')).toBeVisible()
  expect(api.getLedgerUnreadRecent).toHaveBeenCalledOnce()
})

it.each([false, true])('shows verdict and reference, counts the decision and marks its pinned record seen on click (phone=%s)', async (phone) => {
  const qc = renderBell(phone)
  await userEvent.click(await screen.findByRole('button', { name: 'Notifications, 1 unread' }))
  const row = await screen.findByRole('button', { name: /Approved · GS-0048/ })
  expect(row).toHaveTextContent('Leave request')
  expect(row).toHaveTextContent('By Manager Khalid')
  expect(screen.queryByText('No unread notifications')).not.toBeInTheDocument()
  const invalidation = vi.spyOn(qc, 'invalidateQueries')
  await userEvent.click(row)
  await waitFor(() => expect(api.markBookSeen).toHaveBeenCalledWith(48))
  expect(invalidation).toHaveBeenCalledWith({ queryKey: ['notifications', 'decisions'] })
  expect(screen.getByTestId('location')).toHaveTextContent('/books/48?version_id=5&tab=sent&status=all&sort=newest&page=1')
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})

it.each(['returned', 'rejected'] as const)('shows a %s verdict and the manager note', async (verdict) => {
  vi.mocked(api.getDecisionNotices).mockResolvedValue({ items: [notice({ verdict, note: 'Correct the dates' })], total: 1 })
  renderBell()
  await userEvent.click(await screen.findByRole('button', { name: 'Notifications, 1 unread' }))
  expect(await screen.findByRole('button', { name: new RegExp(`${verdict} · GS-0048`, 'i') })).toHaveTextContent('Correct the dates')
})

it('labels approved reports Reviewed and uses Arabic manager names with English fallback', async () => {
  await i18n.changeLanguage('ar')
  vi.mocked(api.getDecisionNotices).mockResolvedValue({ items: [notice({ is_report: true }), notice({ book_id: 49, ref_number: 'GS-0049', decider_name_ar: null })], total: 2 })
  renderBell(false, 2)
  await userEvent.click(await screen.findByRole('button', { name: /الإشعارات، 2/ }))
  expect(await screen.findByRole('button', { name: /تمت المراجعة · GS-0048/ })).toHaveTextContent('بواسطة خالد')
  expect(screen.getByRole('button', { name: /تمت الموافقة · GS-0049/ })).toHaveTextContent('Manager Khalid')
})

it('links remaining decisions to Sent without showing more than five rows', async () => {
  const items = Array.from({ length: 5 }, (_, index) => notice({ book_id: index + 1, ref_number: `GS-${index + 1}` }))
  vi.mocked(api.getDecisionNotices).mockResolvedValue({ items, total: 8 })
  renderBell(false, 8)
  await userEvent.click(await screen.findByRole('button', { name: 'Notifications, 8 unread' }))
  expect(await screen.findAllByRole('button', { name: /Approved · GS-/ })).toHaveLength(5)
  const more = screen.getByRole('link', { name: '+3 more decisions' })
  expect(more).toHaveAttribute('href', '/books/approvals?tab=sent')
  await userEvent.click(more)
  expect(screen.getByTestId('location')).toHaveTextContent('/books/approvals?tab=sent')
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})

it('replaces an acknowledged decision with a newer one when the unread total stays level', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderBell()
    await user.click(await screen.findByRole('button', { name: 'Notifications, 1 unread' }))
    expect(await screen.findByRole('button', { name: /Approved · GS-0048/ })).toBeVisible()
    // Another device acknowledged GS-0048 while a manager decided GS-0049.
    vi.mocked(api.getDecisionNotices).mockResolvedValue({
      items: [notice({ book_id: 49, ref_number: 'GS-0049', decided_at: '2026-10-28T09:00:00Z' })],
      total: 1,
    })
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(await screen.findByRole('button', { name: /Approved · GS-0049/ })).toBeVisible()
    expect(screen.queryByRole('button', { name: /GS-0048/ })).not.toBeInTheDocument()
  } finally {
    vi.useRealTimers()
  }
})

afterEach(() => localStorage.removeItem('bell-cleared:7'))

function mailbox(ids: number[]) {
  let unread = ids
  vi.mocked(api.getLedgerUnreadCount).mockImplementation(async (_, afterId = 0) => ({
    count: unread.filter(id => id > afterId).length,
  }))
  vi.mocked(api.getLedgerUnreadRecent).mockImplementation(async () => ({
    items: unread.slice(0, 5).map(id => ({
      id, subject: `Mail ${id}`, counterparty: 'HR', counterparty_name: null,
      entry_date: id === 10 ? '2026-10-26' : '2026-10-27', preview: '', attachment_count: 0,
    })),
    total_unread: unread.length,
  }))
  return async (qc: QueryClient, next: number[]) => {
    unread = next
    await act(async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['ledger-unread-count'] }),
        qc.invalidateQueries({ queryKey: ['ledger', 'unread-recent'] }),
      ])
    })
  }
}

it('requires a complete preview before clearing and can clear after Retry', async () => {
  mailbox([7, 6, 5, 4, 3, 2, 1])
  vi.mocked(api.getLedgerUnreadRecent).mockRejectedValueOnce(new Error('offline'))
  renderBell()
  await userEvent.click(await screen.findByRole('button', { name: 'Notifications, 8 unread' }))
  const retry = await screen.findByRole('button', { name: 'Retry' })
  const clear = await screen.findByRole('button', { name: 'Clear all' })
  expect(clear).toBeDisabled()
  await userEvent.click(retry)
  expect(await screen.findByText('Mail 7')).toBeVisible()
  expect(clear).toBeEnabled()
  await userEvent.click(clear)
  expect(await screen.findByRole('button', { name: 'Notifications' })).toBeVisible()
  expect(screen.queryByText('Mail 7')).not.toBeInTheDocument()
})

it('clears mail, decisions and overflow without marking read, then shows a replacement decision', async () => {
  mailbox([9, 8, 7, 6, 5, 4, 3])
  vi.mocked(api.getLedgerUnreadRecent).mockResolvedValue({
    items: [{
      id: 9, subject: 'Updated roster', counterparty: 'HR',
      counterparty_name: null, entry_date: '2026-10-27', preview: '', attachment_count: 0,
    }],
    total_unread: 7,
  })
  const qc = renderBell()
  await userEvent.click(await screen.findByRole('button', { name: 'Notifications, 8 unread' }))
  await screen.findByText('Updated roster')
  await screen.findByText('Leave request')
  await userEvent.click(screen.getByRole('button', { name: 'Clear all' }))
  expect(screen.queryByText('Updated roster')).not.toBeInTheDocument()
  expect(screen.queryByText('Leave request')).not.toBeInTheDocument()
  expect(screen.queryByText(/more unread/)).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Notifications' })).toBeVisible()
  expect(api.markAllLedgerRead).not.toHaveBeenCalled()
  expect(api.markDecisionsSeen).not.toHaveBeenCalled()
  vi.mocked(api.getDecisionNotices).mockResolvedValue({
    total: 1, items: [notice({ book_id: 49, ref_number: 'GS-0049', decided_at: '2026-10-28T09:00:00Z' })],
  })
  await act(async () => { await qc.invalidateQueries({ queryKey: ['notifications', 'decisions'] }) })
  expect(await screen.findByRole('button', { name: /Approved · GS-0049/ })).toBeVisible()
  expect(screen.getByRole('button', { name: 'Notifications, 1 unread' })).toBeVisible()
})

it('stops offering restore when the last cleared decision is acknowledged elsewhere', async () => {
  const qc = renderBell()
  await userEvent.click(screen.getByRole('button', { name: 'Notifications, 1 unread' }))
  await screen.findByText('Leave request')
  await userEvent.click(screen.getByRole('button', { name: 'Clear all' }))
  expect(await screen.findByRole('button', { name: 'Show cleared notifications' })).toBeVisible()
  vi.mocked(api.getDecisionNotices).mockResolvedValue({ items: [], total: 0 })
  await act(async () => {
    await qc.invalidateQueries({ queryKey: ['notifications', 'decisions'] })
  })
  expect(await screen.findByText('No unread notifications')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Show cleared notifications' })).not.toBeInTheDocument()
})

it('counts all six newer decisions when two cleared notices were acknowledged between refreshes', async () => {
  const outcome = (id: number) => notice({
    book_id: id, ref_number: `GS-${id}`, decided_at: `2026-10-27T09:00:00.${String(id).padStart(6, '0')}Z`,
  })
  let unread = [7, 6, 5, 4, 3, 2, 1].map(outcome)
  vi.mocked(api.getDecisionNotices).mockImplementation(async after => {
    const filtered = unread.filter(item => typeof after !== 'string' || item.decided_at > after)
    return { items: filtered.slice(0, 5), total: filtered.length }
  })
  const qc = renderBell(false, 7)
  await userEvent.click(screen.getByRole('button', { name: 'Notifications, 7 unread' }))
  await screen.findByRole('button', { name: /Approved · GS-7/ })
  await userEvent.click(screen.getByRole('button', { name: 'Clear all' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Notifications' }))
  unread = [13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3].map(outcome)
  await act(async () => {
    qc.setQueryData(['notifications', 'counts'], { ...counts, decisions: 11 })
    await qc.invalidateQueries({ queryKey: ['notifications', 'decisions'] })
  })
  await userEvent.click(await screen.findByRole('button', { name: 'Notifications, 6 unread' }))
  expect(await screen.findByRole('link', { name: '+1 more decision' })).toBeVisible()
  expect(screen.queryByRole('button', { name: /Approved · GS-7/ })).not.toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Show cleared notifications' }))
  expect(await screen.findByRole('button', { name: 'Notifications, 11 unread' })).toBeVisible()
})

it('shows a backdated arrival above cleared overflow when mail IDs cross a digit boundary', async () => {
  const receive = mailbox([9, 8, 7, 6, 5, 4, 3])
  vi.mocked(api.getDecisionNotices).mockResolvedValue({ items: [], total: 0 })
  const qc = renderBell(false, 0)
  await userEvent.click(await screen.findByRole('button', { name: 'Notifications, 7 unread' }))
  await screen.findByText('Mail 9')
  await userEvent.click(screen.getByRole('button', { name: 'Clear all' }))
  await receive(qc, [10, 9, 8, 7, 6, 5, 4, 3])
  expect(await screen.findByText('Mail 10')).toBeVisible()
  expect(screen.queryByText('Mail 9')).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Notifications, 1 unread' })).toBeVisible()
})

it.each([false, true])('counts arrivals beyond the preview even when reads interleave (closed=%s)', async closed => {
  const refresh = mailbox([7, 6, 5, 4, 3, 2, 1])
  vi.mocked(api.getDecisionNotices).mockResolvedValue({ items: [], total: 0 })
  const qc = renderBell(false, 0)
  await userEvent.click(await screen.findByRole('button', { name: 'Notifications, 7 unread' }))
  await screen.findByText('Mail 7')
  await userEvent.click(screen.getByRole('button', { name: 'Clear all' }))
  if (closed) await userEvent.click(screen.getByRole('button', { name: 'Notifications' }))
  await refresh(qc, [8, 7, 6, 5, 4, 3, 2, 1])
  expect(await screen.findByRole('button', { name: 'Notifications, 1 unread' })).toBeVisible()
  await refresh(qc, [8, 7, 6, 5, 4, 3])
  await refresh(qc, [13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3])
  const bell = await screen.findByRole('button', { name: 'Notifications, 6 unread' })
  // The desktop lock screen reads the shared unfiltered inbox total.
  expect(qc.getQueryData(['ledger-unread-count'])).toEqual({ count: 11 })
  if (closed) await userEvent.click(bell)
  expect(await screen.findByText('+ 1 more unread')).toBeVisible()
  expect(screen.queryByText('Mail 7')).not.toBeInTheDocument()
  await refresh(qc, [15, 14, 13, 12, 11, 10, 9, 8, 7, 6])
  expect(await screen.findByRole('button', { name: 'Notifications, 8 unread' })).toBeVisible()
  expect(screen.getByText('+ 3 more unread')).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: 'Show cleared notifications' }))
  expect(await screen.findByRole('button', { name: 'Notifications, 10 unread' })).toBeVisible()
})

it('does not revive older overflow or silence new arrivals after reading cleared mail elsewhere', async () => {
  const refresh = mailbox([7, 6, 5, 4, 3, 2, 1])
  vi.mocked(api.getDecisionNotices).mockResolvedValue({ items: [], total: 0 })
  const qc = renderBell(false, 0)
  await userEvent.click(await screen.findByRole('button', { name: 'Notifications, 7 unread' }))
  await screen.findByText('Mail 7')
  await userEvent.click(screen.getByRole('button', { name: 'Clear all' }))
  await userEvent.click(screen.getByRole('button', { name: 'Notifications' }))
  await refresh(qc, [4, 3, 2, 1])
  await userEvent.click(screen.getByRole('button', { name: 'Notifications' }))
  await waitFor(() => expect(api.getLedgerUnreadRecent).toHaveBeenCalledTimes(2))
  expect(screen.queryByText('Mail 2')).not.toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Notifications' }))
  await refresh(qc, [9, 8, 4, 3, 2, 1])
  expect(await screen.findByRole('button', { name: 'Notifications, 2 unread' })).toBeVisible()
})

it('marks locally cleared correspondence read when a new email makes Mark all read available', async () => {
  auth.canViewBooks = true
  const receive = mailbox([])
  vi.mocked(api.getDecisionNotices).mockResolvedValue({ items: [], total: 0 })
  const post = { id: 37, kind: 'forward' as const, url: '/ledger?tab=books&post=12', created_at: '2026-10-27T09:00:00Z' }
  vi.mocked(api.getBookPostNotices).mockImplementation(async afterId => afterId === 37
    ? { items: [], total: 0, has_earlier: true }
    : { items: [post], total: 1, has_earlier: false })
  const qc = renderBell(false, 0)
  await userEvent.click(screen.getByRole('button', { name: 'Notifications' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Clear all' }))
  await screen.findByRole('button', { name: 'Show cleared notifications' })
  expect(api.markBookPostNoticesSeen).not.toHaveBeenCalled()
  await receive(qc, [42])
  await userEvent.click(await screen.findByRole('button', { name: 'Mark all read' }))
  expect(api.markAllLedgerRead).toHaveBeenCalledOnce()
  expect(api.markBookPostNoticesSeen).toHaveBeenCalledExactlyOnceWith([])
})

it('marks emails and decisions read and refreshes their unread queries', async () => {
  vi.mocked(api.getLedgerUnreadCount).mockResolvedValue({ count: 2 })
  vi.mocked(api.getLedgerUnreadRecent).mockResolvedValue({ items: [], total_unread: 2 })
  const qc = renderBell()
  await userEvent.click(await screen.findByRole('button', { name: 'Notifications, 3 unread' }))
  const markAll = await screen.findByRole('button', { name: 'Mark all read' })
  await screen.findByRole('button', { name: /Approved · GS-0048/ })
  vi.mocked(api.getLedgerUnreadCount).mockResolvedValue({ count: 0 })
  vi.mocked(api.getLedgerUnreadRecent).mockResolvedValue({ items: [], total_unread: 0 })
  vi.mocked(api.getDecisionNotices).mockResolvedValue({ items: [], total: 0 })
  await userEvent.click(markAll)
  await waitFor(() => {
    expect(api.markAllLedgerRead).toHaveBeenCalledOnce()
    expect(api.markDecisionsSeen).toHaveBeenCalledOnce()
    expect(api.markBookPostNoticesSeen).not.toHaveBeenCalled()
    expect(screen.getByText('No unread notifications')).toBeVisible()
    expect(api.getLedgerUnreadCount).toHaveBeenCalledTimes(2)
  })
  act(() => { qc.setQueryData(['notifications', 'counts'], { ...counts, decisions: 0 }) })
  expect(await screen.findByRole('button', { name: 'Notifications' })).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Mark all read' })).not.toBeInTheDocument()
})

it('hides the entire panel and makes no decision request for an inmate reporter', () => {
  auth.role = 'inmate_reporter'
  auth.scoped_role = 'inmate_reporter'
  renderBell()
  expect(screen.queryByRole('button')).not.toBeInTheDocument()
  expect(api.getDecisionNotices).not.toHaveBeenCalled()
})

it.each([false, true])('shows only decisions for fleet and marks the opened one seen (phone=%s)', async (phone) => {
  auth.scoped_role = 'fleet_reporter'
  renderBell(phone)
  await userEvent.click(await screen.findByRole('button', { name: 'Notifications, 1 unread' }))
  await userEvent.click(screen.getByRole('button', { name: /Approved · GS-0048/ }))
  expect(screen.getByTestId('location')).toHaveTextContent('/books/48?version_id=5')
  await waitFor(() => expect(api.markBookSeen).toHaveBeenCalledWith(48))
  expect(api.getLedgerUnreadRecent).not.toHaveBeenCalled()
  expect(api.getApprovalSummary).not.toHaveBeenCalled()
  expect(api.getNotificationCounts).not.toHaveBeenCalled()
  expect(api.getInmateRegisterAwaitingClose).not.toHaveBeenCalled()
  expect(api.getInboxSummary).not.toHaveBeenCalled()
})

it('acknowledges fleet decisions without calling the ledger acknowledgement route', async () => {
  auth.scoped_role = 'fleet_reporter'
  renderBell()
  await userEvent.click(await screen.findByRole('button', { name: 'Notifications, 1 unread' }))
  vi.mocked(api.getDecisionNotices).mockResolvedValue({ items: [], total: 0 })
  await userEvent.click(screen.getByRole('button', { name: 'Mark all read' }))
  await waitFor(() => expect(api.markDecisionsSeen).toHaveBeenCalledOnce())
  expect(api.markAllLedgerRead).not.toHaveBeenCalled()
  expect(await screen.findByText('No unread notifications')).toBeVisible()
})

it('links additional fleet decisions to own records, not the closed approvals page', async () => {
  auth.scoped_role = 'fleet_reporter'
  vi.mocked(api.getDecisionNotices).mockResolvedValue({ items: [notice()], total: 2 })
  renderBell()
  await userEvent.click(await screen.findByRole('button', { name: 'Notifications, 2 unread' }))
  expect(screen.getByRole('link', { name: '+1 more decision' })).toHaveAttribute('href', '/books?mine=1')
})
