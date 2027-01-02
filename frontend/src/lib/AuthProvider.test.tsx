import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { openFeedbackForm, useFeedbackFormState } from '@/components/feedback/feedbackFormStore'
import { api, ApiError, type CapabilityRead, type SessionUser } from '@/lib/api'

import { AuthProvider } from './AuthProvider'
import { adoptDraftOwner, draftKeyFor, saveDraft } from './formDrafts'
import type * as Drafts from './formDrafts'
import { registerPdfCachePurger } from './pdfCachePurge'
import { syncPushSubscription } from './push'
import { useAuth } from './authContext'
import { capabilityCatalogKey, useCapabilityCatalog } from './useCapabilityCatalog'

const USER: SessionUser = {
  id: 7,
  email: 'abdulla@example.test',
  employee_id: 'G-1007',
  name_en: 'Abdulla Aldhaheri',
  name_ar: 'عبدالله الظاهري',
  position: 'Officer',
  department: 'Operations',
  photo_url: null,
  role: 'operator',
  scoped_role: null,
  status: 'active',
  is_admin: false,
  is_manager: false,
  has_signature: false,
  idle_lock_seconds: 1800,
  lock_layout: 'band',
}

function LoginButton(): React.JSX.Element {
  const { login } = useAuth()
  return (
    <button type="button" onClick={() => void login('abdulla@example.test', 'Secret123!')}>
      Sign in
    </button>
  )
}

function CatalogAuthControls(): React.JSX.Element {
  const { login, logout, status, user } = useAuth()
  const catalog = useCapabilityCatalog()
  if (status !== 'authed' || user == null) {
    return (
      <button type="button" onClick={() => void login('next@example.test', 'Secret123!')}>
        Sign in next
      </button>
    )
  }
  return (
    <div>
      <span>{user.id}:{catalog.entries[0]?.id ?? catalog.status}</span>
      <button type="button" onClick={() => void logout()}>Sign out</button>
    </div>
  )
}

describe('AuthProvider login activity', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.spyOn(api, 'authMe').mockRejectedValue(new ApiError(401, 'unauthorized', 'Not signed in'))
    vi.spyOn(api, 'login').mockResolvedValue(USER)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('seeds the idle deadline after a successful login', async () => {
    const now = new Date('2026-08-28T10:00:00.000Z').getTime()
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(now)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(['ledger', 'unread-recent'], {
      items: [{ subject: 'Previous account only' }],
      total_unread: 4,
    })
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })

    render(
      <QueryClientProvider client={client}>
        <AuthProvider>
          <LoginButton />
        </AuthProvider>
      </QueryClientProvider>,
    )

    await user.click(await screen.findByRole('button', { name: 'Sign in' }))

    await waitFor(() => {
      const activity = Number(localStorage.getItem('gssg.lastActivity'))
      expect(activity).toBeGreaterThanOrEqual(now)
      expect(activity).toBeLessThanOrEqual(Date.now())
      expect(client.getQueryData(['ledger', 'unread-recent'])).toBeUndefined()
    })
  })

  it('purges the PDF document and thumbnail caches on login and on logout', async () => {
    vi.spyOn(api, 'logout').mockResolvedValue(undefined)
    const purge = vi.fn()
    const unregister = registerPdfCachePurger(purge)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    function SessionButtons(): React.JSX.Element {
      const { login, logout } = useAuth()
      return (
        <>
          <button type="button" onClick={() => void login('abdulla@example.test', 'Secret123!')}>
            Sign in
          </button>
          <button type="button" onClick={() => void logout()}>
            Sign out
          </button>
        </>
      )
    }
    try {
      render(
        <QueryClientProvider client={client}>
          <AuthProvider>
            <SessionButtons />
          </AuthProvider>
        </QueryClientProvider>,
      )

      await userEvent.click(await screen.findByRole('button', { name: 'Sign in' }))
      await waitFor(() => expect(purge).toHaveBeenCalledTimes(1))
      await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))
      await waitFor(() => expect(purge).toHaveBeenCalledTimes(2))
    } finally {
      unregister()
    }
  })

  it('detaches a push registration still saving before signing out or switching accounts', async () => {
    const endpoint = 'https://web.push.apple.com/auth-test'
    const unsubscribe = vi.fn().mockResolvedValue(true)
    const getSubscription = vi.fn().mockResolvedValue({
      endpoint, unsubscribe, toJSON: () => ({ keys: { p256dh: 'p', auth: 'a' } }),
    })
    const serviceWorker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        getRegistration: vi.fn().mockResolvedValue({
          active: { state: 'activated' },
          pushManager: { getSubscription },
          getNotifications: () => Promise.resolve([]),
        }),
      },
    })
    vi.stubGlobal('isSecureContext', true)
    vi.stubGlobal('PushManager', class {})
    vi.stubGlobal('Notification', { permission: 'granted' })
    let finishAttach: (() => void) | undefined
    const attaching = new Promise<void>((resolve) => { finishAttach = resolve })
    vi.mocked(api.authMe).mockResolvedValue(USER)
    vi.spyOn(api, 'subscribePush').mockReturnValue(attaching)
    vi.spyOn(api, 'logout').mockResolvedValue(undefined)
    const nextUser = { ...USER, id: 8, email: 'next@example.test' }
    vi.mocked(api.login).mockResolvedValue(nextUser)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })

    function Controls(): React.JSX.Element {
      const { login, logout, user } = useAuth()
      const form = useFeedbackFormState()
      return (
        <>
          {user && <span>{user.email}</span>}
          {form.open && <span>Feedback form open</span>}
          <button type="button" onClick={() => void logout()}>Sign out</button>
          <button type="button" onClick={() => void login(nextUser.email, 'Secret123!')}>Sign in next</button>
        </>
      )
    }

    try {
      render(
        <QueryClientProvider client={client}>
          <AuthProvider>
            <Controls />
          </AuthProvider>
        </QueryClientProvider>,
      )
      expect(await screen.findByText(USER.email)).toBeVisible()
      act(() => openFeedbackForm('problem'))
      const syncing = syncPushSubscription(USER.id)
      await waitFor(() => expect(api.subscribePush).toHaveBeenCalledOnce())
      // No preflight identity request may prevent revocation at sign-out.
      vi.mocked(api.authMe).mockReturnValue(new Promise<SessionUser>(() => {}))

      await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))
      await userEvent.click(screen.getByRole('button', { name: 'Sign in next' }))
      expect(api.logout).not.toHaveBeenCalled()
      expect(api.login).not.toHaveBeenCalled()
      await act(async () => {
        finishAttach?.()
        await syncing
      })

      expect(await screen.findByText(nextUser.email)).toBeVisible()
      expect(api.logout).toHaveBeenCalledWith({ expected_user_id: USER.id, push_endpoint: endpoint })
      expect(unsubscribe).toHaveBeenCalledBefore(vi.mocked(api.login))
      expect(api.logout).toHaveBeenCalledBefore(vi.mocked(api.login))
      expect(localStorage.getItem('gssg.push.synced')).toBeNull()
      expect(screen.queryByText('Feedback form open')).not.toBeInTheDocument()
    } finally {
      finishAttach?.()
      if (serviceWorker) Object.defineProperty(navigator, 'serviceWorker', serviceWorker)
      else Reflect.deleteProperty(navigator, 'serviceWorker')
    }
  })

  it('removes the old identity catalog on logout and fetches again after re-authentication', async () => {
    const nextUser = { ...USER, id: 8, email: 'next@example.test' }
    const entry: CapabilityRead = {
      id: 'books.view',
      domain: 'books',
      label_en: 'View records',
      label_ar: 'عرض السجلات',
      description_en: 'Browse records.',
      description_ar: 'عرض السجلات.',
      sensitive: false,
      requestable: true,
      default_roles: ['operator', 'manager', 'admin'],
    }
    vi.mocked(api.authMe).mockResolvedValueOnce(USER)
    vi.mocked(api.login).mockResolvedValueOnce(nextUser)
    vi.spyOn(api, 'logout').mockResolvedValue(undefined)
    vi.spyOn(api, 'listCapabilities')
      .mockResolvedValueOnce([entry])
      .mockResolvedValueOnce([{ ...entry, id: 'leaves.view', domain: 'leaves' }])
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })

    render(
      <QueryClientProvider client={client}>
        <AuthProvider>
          <CatalogAuthControls />
        </AuthProvider>
      </QueryClientProvider>,
    )

    expect(await screen.findByText('7:books.view')).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(await screen.findByRole('button', { name: 'Sign in next' })).toBeVisible()
    expect(client.getQueryData(capabilityCatalogKey(USER.id))).toBeUndefined()

    await userEvent.click(screen.getByRole('button', { name: 'Sign in next' }))
    expect(await screen.findByText('8:leaves.view')).toBeVisible()
    expect(api.listCapabilities).toHaveBeenCalledTimes(2)
    expect(client.getQueryData(capabilityCatalogKey(USER.id))).toBeUndefined()
    expect(client.getQueryData(capabilityCatalogKey(nextUser.id))).toEqual([
      { ...entry, id: 'leaves.view', domain: 'leaves' },
    ])
  })
})

describe('AuthProvider form drafts', () => {
  const stored = (): string | null => localStorage.getItem(draftKeyFor('Report'))
  const subject = (): unknown => JSON.parse(stored() ?? '{}').subject

  function SessionState(): React.JSX.Element {
    const { status, logout } = useAuth()
    return <button type="button" onClick={() => void logout()}>{status}</button>
  }

  function start(): void {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AuthProvider>
          <SessionState />
        </AuthProvider>
      </QueryClientProvider>,
    )
  }

  beforeEach(() => {
    localStorage.clear()
    adoptDraftOwner(USER.id)
    saveDraft('Report', { subject: 'Unfinished' })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('keeps the draft for its owner and removes it at sign-out', async () => {
    vi.spyOn(api, 'authMe').mockResolvedValue(USER)
    vi.spyOn(api, 'logout').mockResolvedValue(undefined)
    start()
    const button = await screen.findByRole('button', { name: 'authed' })
    expect(stored()).not.toBeNull()

    await userEvent.click(button)

    await waitFor(() => expect(stored()).toBeNull())
  })

  it.each([
    ['another account holds the session', () => Promise.resolve({ ...USER, id: 8 })],
    ['the session is gone', () => Promise.reject(new ApiError(401, 'NOT_AUTHENTICATED', 'Not signed in'))],
  ])('removes the draft when %s', async (_case, authMe) => {
    vi.spyOn(api, 'authMe').mockImplementation(authMe)
    start()

    await waitFor(() => expect(stored()).toBeNull())
  })

  // A second copy of the module is a second tab: its own memory, the same storage.
  const otherTab = async (): Promise<typeof Drafts> => {
    vi.resetModules()
    return import('./formDrafts')
  }

  /** `/auth/me` asked now, answered when the test says so. */
  function lateAnswer(): { answer: () => Promise<void>; refuse: () => Promise<void> } {
    let resolve!: (me: SessionUser) => void
    let reject!: (error: unknown) => void
    vi.spyOn(api, 'authMe').mockReturnValue(new Promise<SessionUser>((done, failed) => { resolve = done; reject = failed }))
    start()
    return {
      answer: async () => {
        await act(async () => resolve(USER))
        await screen.findByRole('button', { name: 'authed' })
      },
      refuse: async () => {
        await act(async () => reject(new ApiError(401, 'NOT_AUTHENTICATED', 'Not signed in')))
        await screen.findByRole('button', { name: 'anon' })
      },
    }
  }

  it.each(['answer', 'refuse'] as const)('keeps the next account\u2019s draft when this tab\u2019s check is late (%s)', async (late) => {
    const thisTab = lateAnswer()
    const tab = await otherTab()
    tab.adoptDraftOwner(8)
    tab.saveDraft('Report', { subject: 'Private to eight' })

    await thisTab[late]()

    expect(subject()).toBe('Private to eight')
    tab.saveDraft('Report', { subject: 'Eight goes on' })
    expect(subject(), 'the other tab can still save').toBe('Eight goes on')
  })

  it('does not reopen drafts when this tab\u2019s check answers after a sign-out elsewhere', async () => {
    const thisTab = lateAnswer()
    const tab = await otherTab()
    tab.endDraftSession(USER.id)

    await thisTab.answer()
    saveDraft('Report', { subject: 'After sign-out' })
    expect(stored()).toBeNull()

    // The same account signs in there again: what this tab was told still holds.
    tab.adoptDraftOwner(USER.id)
    saveDraft('Report', { subject: 'Signed in again' })
    expect(subject()).toBe('Signed in again')
  })

  /** What the browser tells this tab after another one wrote `key`. */
  const fromAnotherTab = (key: string): void => {
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key, newValue: localStorage.getItem(key) }))
    })
  }

  function WhoAmI(): React.JSX.Element {
    const { status, user } = useAuth()
    return <output>{status === 'authed' ? `account ${user!.id}` : status}</output>
  }

  /** Renders with something already read for the first account. */
  function startAs(): QueryClient {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(['ledger'], 'for account 7')
    render(
      <QueryClientProvider client={client}>
        <AuthProvider>
          <WhoAmI />
        </AuthProvider>
      </QueryClientProvider>,
    )
    return client
  }

  const gone = new ApiError(401, 'NOT_AUTHENTICATED', 'Not signed in')

  it.each([
    ['another account', 'account 8'],
    ['nobody', 'anon'],
  ])('shows %s after another tab changes who is signed in', async (who, shown) => {
    const authMe = vi.spyOn(api, 'authMe').mockResolvedValue(USER)
    const client = startAs()
    await screen.findByText('account 7')
    const tab = await otherTab()

    if (who === 'nobody') {
      tab.endDraftSession(USER.id)
      authMe.mockRejectedValue(gone)
    } else {
      tab.adoptDraftOwner(8)
      authMe.mockResolvedValue({ ...USER, id: 8 })
    }
    fromAnotherTab('gssg.draft-session')

    expect(await screen.findByText(shown)).toBeVisible()
    expect(client.getQueryData(['ledger']), 'what was read for account 7').toBeUndefined()
  })

  it('stays as it is while asking, and when the same account only signed in again', async () => {
    const authMe = vi.spyOn(api, 'authMe').mockResolvedValue(USER)
    const client = startAs()
    await screen.findByText('account 7')
    const tab = await otherTab()
    tab.adoptDraftOwner(USER.id)
    let answer!: (me: SessionUser) => void
    authMe.mockReturnValue(new Promise<SessionUser>((done) => { answer = done }))

    // Drafts and settings are written all the time; only the session count asks.
    fromAnotherTab('gssg.lang')
    fromAnotherTab('gssg.draft-session')
    await waitFor(() => expect(authMe).toHaveBeenCalledTimes(2))
    expect(screen.getByRole('status'), 'while asking').toHaveTextContent('account 7')
    await act(async () => answer(USER))

    expect(screen.getByRole('status')).toHaveTextContent('account 7')
    expect(stored()).not.toBeNull()
    expect(client.getQueryData(['ledger'])).toBe('for account 7')
  })

  it('asks again when the change arrives before the first answer', async () => {
    const authMe = vi.spyOn(api, 'authMe').mockReturnValueOnce(new Promise<SessionUser>(() => {}))
    startAs()
    await waitFor(() => expect(authMe).toHaveBeenCalledTimes(1))
    const tab = await otherTab()
    tab.adoptDraftOwner(8)
    authMe.mockResolvedValue({ ...USER, id: 8 })

    fromAnotherTab('gssg.draft-session')

    expect(await screen.findByText('account 8')).toBeVisible()
  })

  it('does not set the other tabs asking again when its own refusal is old news', async () => {
    const authMe = vi.spyOn(api, 'authMe').mockResolvedValue(USER)
    startAs()
    await screen.findByText('account 7')
    const tab = await otherTab()
    tab.endDraftSession(USER.id)
    const count = localStorage.getItem('gssg.draft-session')
    authMe.mockRejectedValue(gone)

    fromAnotherTab('gssg.draft-session')
    await screen.findByText('anon')

    expect(localStorage.getItem('gssg.draft-session'), 'a count the other tabs would answer').toBe(count)
  })

  it.each([
    ['the server fails', new ApiError(503, 'HTTP_503', 'Unavailable')],
    ['the network fails', new TypeError('Failed to fetch')],
  ])('keeps the draft when %s', async (_case, error) => {
    vi.spyOn(api, 'authMe').mockRejectedValue(error)
    start()

    await screen.findByRole('button', { name: 'unknown' })
    expect(stored()).not.toBeNull()
  })
})
