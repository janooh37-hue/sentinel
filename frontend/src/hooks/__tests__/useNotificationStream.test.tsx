import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider, notifyManager, type QueryKey } from '@tanstack/react-query'

import type { NotificationCounts } from '@/lib/api'
import i18n from '@/lib/i18n'
import { syncPushSubscription } from '@/lib/push'

const getCounts = vi.fn<() => Promise<NotificationCounts>>()
vi.mock('@/lib/api', () => ({ api: { getNotificationCounts: () => getCounts() } }))
vi.mock('@/lib/push', () => ({ syncPushSubscription: vi.fn() }))
vi.mock('@/lib/authContext', async () => {
  // Vitest hoists this factory before React's static import can initialize.
  const { createContext } = await import('react')
  return { AuthContext: createContext({ user: { id: 7 } }) }
})

import { useNotificationStream } from '../useNotificationStream'

const ZERO: NotificationCounts = {
  approvals: 0,
  decisions: 0,
  leaves: 0,
  scans: 0,
  emails: 0,
  monthly_reviews: 0,
  monthly_approvals: 0,
  inbox: 0,
  feedback_mine: 0,
  feedback_inbox: 0,
  book_post: 0,
  portal_phones: 0,
}

// The tsconfig lib predates Promise.withResolvers.
const NEVER = new Promise<NotificationCounts>(() => {})

class FakeEventSource {
  static last: FakeEventSource | null = null
  private listeners = new Map<string, (e: MessageEvent) => void>()
  constructor() {
    FakeEventSource.last = this
  }
  addEventListener(type: string, fn: (e: MessageEvent) => void): void {
    this.listeners.set(type, fn)
  }
  close(): void {}
  emit(counts: NotificationCounts): void {
    act(() => {
      this.listeners.get('counts')?.(new MessageEvent('counts', { data: JSON.stringify(counts) }))
    })
  }
}

function mount(enabled = true, pushEnabled = enabled): { qc: QueryClient; invalidated: QueryKey[] } {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const invalidated: QueryKey[] = []
  const real = qc.invalidateQueries.bind(qc)
  vi.spyOn(qc, 'invalidateQueries').mockImplementation((filters) => {
    invalidated.push(filters?.queryKey ?? [])
    return real(filters)
  })
  renderHook(() => useNotificationStream(enabled, { pushEnabled }), {
    wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>,
  })
  return { qc, invalidated }
}

describe('useNotificationStream', () => {
  beforeEach(() => {
    vi.stubGlobal('EventSource', FakeEventSource)
    // Render each cache write inside the emitting act(), not on a later tick.
    notifyManager.setScheduler((cb) => cb())
    getCounts.mockReset()
    vi.mocked(syncPushSubscription).mockReset().mockResolvedValue(true)
    FakeEventSource.last = null
  })
  afterEach(async () => {
    vi.unstubAllGlobals()
    await i18n.changeLanguage('en')
  })

  it('treats the first counts as a baseline and ignores unchanged frames', () => {
    getCounts.mockReturnValue(NEVER) // poll never answers
    const { invalidated } = mount()
    const es = FakeEventSource.last!

    es.emit({ ...ZERO, scans: 3, emails: 7 })
    es.emit({ ...ZERO, scans: 3, emails: 7 })

    expect(invalidated).toEqual([])
  })

  it('refetches only the queries behind the counts that changed', () => {
    getCounts.mockReturnValue(NEVER)
    const { qc, invalidated } = mount()
    const es = FakeEventSource.last!
    es.emit(ZERO)

    es.emit({ ...ZERO, scans: 1 })
    expect(invalidated).toEqual([['scan-inbox', 'count'], ['today']])

    invalidated.length = 0
    es.emit({ ...ZERO, scans: 1, emails: 2 })
    expect(invalidated).toEqual([['ledger', 'unread-recent'], ['ledger-unread-count']])
    expect(qc.getQueryData(['notifications', 'counts'])).toEqual({ ...ZERO, scans: 1, emails: 2 })
  })

  it('refreshes correspondence notices without sending a browser notification', () => {
    const notify = vi.fn()
    vi.stubGlobal('Notification', Object.assign(notify, { permission: 'granted' }))
    getCounts.mockReturnValue(NEVER)
    const { invalidated } = mount(true, false)
    const es = FakeEventSource.last!
    es.emit(ZERO)
    es.emit({ ...ZERO, book_post: 1 })
    expect(invalidated).toEqual([['book-post', 'notices'], ['book-post', 'list'], ['book-post', 'message'], ['today']])
    expect(notify).not.toHaveBeenCalled()
  })

  it('refreshes decisions and the Sent log when a decision count changes', () => {
    getCounts.mockReturnValue(NEVER)
    const { invalidated } = mount()
    const es = FakeEventSource.last!
    es.emit(ZERO)
    es.emit({ ...ZERO, decisions: 1 })
    expect(invalidated).toEqual([['notifications', 'decisions'], ['books', 'approval-log'], ['today']])
    invalidated.length = 0
    es.emit(ZERO)
    expect(invalidated).toEqual([['notifications', 'decisions'], ['books', 'approval-log'], ['today']])
  })

  it('applies the same targeted refetch when the safety poll sees a change', async () => {
    getCounts.mockResolvedValueOnce(ZERO).mockResolvedValueOnce({ ...ZERO, approvals: 1 })
    const { qc, invalidated } = mount()
    await waitFor(() => expect(qc.getQueryData(['notifications', 'counts'])).toEqual(ZERO))

    await act(() => qc.refetchQueries({ queryKey: ['notifications', 'counts'] }))

    await waitFor(() =>
      expect(invalidated).toEqual([
        ['books', 'approval-summary'],
        ['books', 'awaiting'],
        ['today'],
      ]),
    )
  })

  it('refreshes scoped push on sign-in and language change without opening counts or the stream', async () => {
    vi.stubGlobal('Notification', { permission: 'granted' })
    mount(false, true)
    await waitFor(() => expect(syncPushSubscription).toHaveBeenCalledExactlyOnceWith(7))
    await act(async () => { await i18n.changeLanguage('ar') })
    expect(syncPushSubscription).toHaveBeenCalledTimes(2)
    expect(getCounts).not.toHaveBeenCalled()
    expect(FakeEventSource.last).toBeNull()
  })

  it('does not prompt or subscribe when a signed-in user has not chosen to allow notifications', () => {
    const requestPermission = vi.fn()
    vi.stubGlobal('Notification', { permission: 'default', requestPermission })
    mount(false, true)
    expect(requestPermission).not.toHaveBeenCalled()
    expect(syncPushSubscription).not.toHaveBeenCalled()
    expect(getCounts).not.toHaveBeenCalled()
    expect(FakeEventSource.last).toBeNull()
  })
})
