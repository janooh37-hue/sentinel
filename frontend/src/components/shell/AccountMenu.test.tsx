import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { toast } from '@/lib/toast'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError, api, type BookFacetsResponse, type SessionUser } from '@/lib/api'
import { AuthProvider } from '@/lib/AuthProvider'
import { AUTH_KEY } from '@/lib/authContext'
import { feedbackApi } from '@/lib/feedback'
import i18n from '@/lib/i18n'
import { KeyboardShortcutsProvider } from '@/lib/keyboardShortcuts'
import { useShortcutAction } from '@/lib/useKeyboardShortcuts'

import { AccountMenu } from './AccountMenu'

vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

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

function renderMenu(
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  options: Partial<React.ComponentProps<typeof AccountMenu>> = {},
): QueryClient {
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <AuthProvider>
          <AccountMenu onLock={vi.fn()} {...options} />
        </AuthProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return client
}
async function openMenu(user: UserEvent): Promise<void> {
  await user.click(await screen.findByRole('button', { name: USER.email }))
}

describe('AccountMenu lock timer', () => {
  beforeEach(async () => {
    localStorage.clear()
    await i18n.changeLanguage('en')
    vi.spyOn(api, 'authMe').mockResolvedValue(USER)
    vi.spyOn(api, 'getEmailAccount').mockResolvedValue(null)
    vi.spyOn(api, 'myCapabilities').mockResolvedValue([])
    vi.mocked(toast.error).mockReset()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await i18n.changeLanguage('en')
  })

  it('keeps the timer, lock and sign-out on the phone bar', async () => {
    const onLock = vi.fn()
    const onSignOut = vi.fn()
    const user = userEvent.setup()
    renderMenu(undefined, { phone: true, onLock, onSignOut })

    await openMenu(user)
    expect(screen.getByRole('button', { name: 'Shorter lock timer' })).toBeEnabled()
    await user.click(screen.getByRole('button', { name: 'Lock app' }))
    expect(onLock).toHaveBeenCalledOnce()
    await openMenu(user)
    await user.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(onSignOut).toHaveBeenCalledOnce()
  })

  it('steps down immediately and survives a late session refetch', async () => {
    let releaseStaleMe: () => void = () => {
      throw new Error('stale auth request did not start')
    }
    let releasePatch: (value: SessionUser) => void = () => {
      throw new Error('lock timer request did not start')
    }
    vi.mocked(api.authMe)
      .mockResolvedValueOnce(USER)
      .mockImplementationOnce(
        () =>
          new Promise<SessionUser>((resolve) => {
            releaseStaleMe = () => resolve(USER)
          }),
      )
    vi.spyOn(api, 'updateLockTimer').mockImplementation(
      () =>
        new Promise<SessionUser>((resolve) => {
          releasePatch = resolve
        }),
    )
    const user = userEvent.setup()
    const client = renderMenu()
    await openMenu(user)
    expect(screen.getByRole('status')).toHaveTextContent('30 min')

    const staleRefetch = client.refetchQueries({ queryKey: AUTH_KEY })
    await waitFor(() => expect(api.authMe).toHaveBeenCalledTimes(2))
    await user.click(screen.getByRole('button', { name: 'Shorter lock timer' }))

    expect(screen.getByRole('status')).toHaveTextContent('15 min')
    await act(async () => {
      releaseStaleMe()
      await staleRefetch
    })
    expect(screen.getByRole('status')).toHaveTextContent('15 min')
    await act(async () => {
      releasePatch({ ...USER, idle_lock_seconds: 900 })
    })
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Shorter lock timer' })).toBeEnabled(),
    )
    expect(api.updateLockTimer).toHaveBeenCalledWith(900)
  })

  it('restores the stored timer and reports a failed save', async () => {
    vi.spyOn(api, 'updateLockTimer').mockRejectedValue(
      new ApiError(404, 'HTTP_404', 'Not Found'),
    )
    const user = userEvent.setup()
    renderMenu()
    await openMenu(user)

    await user.click(screen.getByRole('button', { name: 'Shorter lock timer' }))

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('30 min'))
    expect(toast.error).toHaveBeenCalledWith(
      'Could not save the screen lock timer. Try again.',
    )
  })

  it('reports a failed save in Arabic', async () => {
    await i18n.changeLanguage('ar')
    vi.spyOn(api, 'updateLockTimer').mockRejectedValue(
      new ApiError(404, 'HTTP_404', 'Not Found'),
    )
    const user = userEvent.setup()
    renderMenu()
    await openMenu(user)

    await user.click(screen.getByRole('button', { name: 'تقليل مدة القفل' }))

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('30 د'))
    expect(toast.error).toHaveBeenCalledWith(
      'لم يتم حفظ مؤقت قفل الشاشة. حاول مرة أخرى.',
    )
  })

  it('does not restore a signed-out user when a pending save fails', async () => {
    let rejectPatch: (reason: ApiError) => void = () => {
      throw new Error('lock timer request did not start')
    }
    vi.spyOn(api, 'updateLockTimer').mockImplementation(
      () =>
        new Promise<SessionUser>((_resolve, reject) => {
          rejectPatch = reject
        }),
    )
    const user = userEvent.setup()
    const client = renderMenu()
    await openMenu(user)

    await user.click(screen.getByRole('button', { name: 'Shorter lock timer' }))
    expect(screen.getByRole('status')).toHaveTextContent('15 min')
    act(() => client.setQueryData(AUTH_KEY, null))
    await act(async () => {
      rejectPatch(new ApiError(401, 'HTTP_401', 'Signed out'))
    })

    await waitFor(() => expect(client.getQueryData(AUTH_KEY)).toBeNull())
    expect(toast.error).toHaveBeenCalledWith(
      'Could not save the screen lock timer. Try again.',
    )
  })
})

describe('AccountMenu device notifications', () => {
  it('offers feedback-only activation to an inmate reporter in the phone menu', async () => {
    localStorage.clear()
    await i18n.changeLanguage('en')
    vi.spyOn(api, 'authMe').mockResolvedValue({ ...USER, role: 'inmate_reporter', scoped_role: 'inmate_reporter' })
    vi.spyOn(api, 'myCapabilities').mockResolvedValue([])
    vi.spyOn(feedbackApi, 'listMine').mockResolvedValue([])
    vi.spyOn(api, 'getEmailAccount').mockResolvedValue(null)
    const serviceWorker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: {} })
    const requestPermission = vi.fn().mockResolvedValue('denied')
    vi.stubGlobal('isSecureContext', true)
    vi.stubGlobal('PushManager', class {})
    vi.stubGlobal('Notification', { permission: 'default', requestPermission })
    try {
      const user = userEvent.setup()
      renderMenu(undefined, { phone: true })
      await openMenu(user)
      const enable = screen.getByRole('button', { name: /enable feedback notifications/i })
      expect(requestPermission).not.toHaveBeenCalled()
      await user.click(enable)
      expect(requestPermission).toHaveBeenCalledOnce()
      expect(await screen.findByText(/allow them for this app/i)).toBeVisible()
    } finally {
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
      if (serviceWorker) Object.defineProperty(navigator, 'serviceWorker', serviceWorker)
      else Reflect.deleteProperty(navigator, 'serviceWorker')
    }
  })
})

describe('AccountMenu weather', () => {
  const getCurrentPosition = vi.fn<Geolocation['getCurrentPosition']>()
  const geolocationDescriptor = Object.getOwnPropertyDescriptor(navigator, 'geolocation')
  const weather = () => screen.getByRole('button', { name: 'Weather' })
  const update = () => screen.getByRole('button', { name: 'Update from this device' })
  const networkButton = () => screen.getByRole('button', { name: 'Use approximate network location' })
  const source = () => within(screen.getByRole('group', { name: 'Weather' })).getByRole('status')

  function setGeolocation(value?: Pick<Geolocation, 'getCurrentPosition'>): void {
    Object.defineProperty(navigator, 'geolocation', { configurable: true, value })
  }

  function resolveLocation(): void {
    const [success] = getCurrentPosition.mock.calls[0]
    const reading = {
      latitude: 25.2384, longitude: 55.2724, accuracy: 25,
      altitude: null, altitudeAccuracy: null, heading: null, speed: null,
    }
    const coords = { ...reading, toJSON: () => reading }
    const position = { coords, timestamp: 1, toJSON: () => ({ coords: reading, timestamp: 1 }) }
    act(() => success(position))
  }

  beforeEach(async () => {
    localStorage.clear()
    await i18n.changeLanguage('en')
    vi.spyOn(api, 'authMe').mockResolvedValue(USER)
    vi.spyOn(api, 'getEmailAccount').mockResolvedValue(null)
    vi.spyOn(api, 'myCapabilities').mockResolvedValue([])
    getCurrentPosition.mockReset()
    setGeolocation({ getCurrentPosition })
  })

  afterEach(async () => {
    if (geolocationDescriptor) Object.defineProperty(navigator, 'geolocation', geolocationDescriptor)
    else Reflect.deleteProperty(navigator, 'geolocation')
    vi.restoreAllMocks()
    await i18n.changeLanguage('en')
  })

  it('offers weather to a scoped phone user in Arabic and supports the keyboard', async () => {
    await i18n.changeLanguage('ar')
    vi.mocked(api.authMe).mockResolvedValue({ ...USER, role: 'inmate_reporter', scoped_role: 'inmate_reporter' })
    const user = userEvent.setup()
    renderMenu(undefined, { phone: true })

    await openMenu(user)
    const trigger = screen.getByRole('button', { name: 'الطقس' })
    expect(trigger).toHaveAccessibleDescription('مفعّل')
    trigger.focus()
    await user.keyboard('{Enter}')
    await user.tab()

    expect(screen.getByRole('button', { name: 'إخفاء الطقس' })).toHaveFocus()
    expect(screen.getByRole('button', { name: 'تحديث الموقع من هذا الجهاز' })).toBeVisible()
    expect(getCurrentPosition).not.toHaveBeenCalled()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('lets the user cancel turning weather back on and does not ask for device location', async () => {
    const user = userEvent.setup()
    renderMenu()
    await openMenu(user)
    await user.click(weather())
    await user.click(screen.getByRole('button', { name: 'Hide weather' }))

    expect(weather()).toHaveAccessibleDescription('Off')
    const show = screen.getByRole('button', { name: 'Show weather' })
    await user.click(show)
    expect(screen.getByText('BigDataCloud')).toBeVisible()
    expect(screen.getByText('Open-Meteo')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(show).toHaveFocus()
    expect(weather()).toHaveAccessibleDescription('Off')

    await user.keyboard('{Enter}')
    await user.click(screen.getByRole('button', { name: 'Enable weather' }))
    expect(weather()).toHaveAccessibleDescription('On')
    expect(screen.getByRole('button', { name: 'Hide weather' })).toHaveFocus()
    expect(getCurrentPosition).not.toHaveBeenCalled()
  })

  it('keeps a device location across menu openings and lets the user switch to their network', async () => {
    const user = userEvent.setup()
    renderMenu()
    await openMenu(user)
    await user.click(weather())
    expect(source()).toHaveTextContent(/estimated from your network/i)
    expect(getCurrentPosition).not.toHaveBeenCalled()

    await user.click(update())
    expect(source()).toHaveTextContent(/getting this device/i)
    await user.click(update())
    expect(getCurrentPosition).toHaveBeenCalledOnce()
    resolveLocation()
    expect(source()).toHaveTextContent(/device location updated/i)

    await user.keyboard('{Escape}')
    await openMenu(user)
    await user.click(weather())
    expect(source()).toHaveTextContent(/location: from this device/i)

    await user.click(networkButton())
    expect(source()).toHaveTextContent(/estimated from your network/i)
    expect(update()).toHaveFocus()
  })

  it('forgets the device location when weather is hidden', async () => {
    const user = userEvent.setup()
    renderMenu()
    await openMenu(user)
    await user.click(weather())
    await user.click(update())
    resolveLocation()
    expect(networkButton()).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Hide weather' }))
    await user.click(screen.getByRole('button', { name: 'Show weather' }))
    await user.click(screen.getByRole('button', { name: 'Enable weather' }))
    expect(source()).toHaveTextContent(/estimated from your network/i)
  })

  it.each(['denied', 'timeout', 'unsupported'] as const)('keeps the weather menu usable when device location is %s', async (failure) => {
    if (failure === 'unsupported') setGeolocation()
    const user = userEvent.setup()
    renderMenu()
    await openMenu(user)
    await user.click(weather())
    await user.click(update())

    if (failure !== 'unsupported') {
      const [, reject] = getCurrentPosition.mock.calls[0]
      act(() => reject?.({
        code: failure === 'denied' ? 1 : 3, message: failure, PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3,
      }))
    }

    const help = { denied: /browser settings/i, timeout: /try again/i, unsupported: /isn’t available here/i }
    expect(source()).toHaveTextContent(help[failure])
    expect(source()).toHaveTextContent(/estimated from your network/i)
    expect(update()).toHaveAttribute('aria-disabled', 'false')
  })

  it.each(['submenu closed', 'account menu closed', 'weather disabled', 'network chosen', 'account changed'] as const)(
    'ignores a late location result after: %s',
    async (action) => {
      const user = userEvent.setup()
      const client = renderMenu()
      await openMenu(user)
      await user.click(weather())
      await user.click(update())

      if (action === 'submenu closed') await user.click(weather())
      if (action === 'account menu closed') await user.keyboard('{Escape}')
      if (action === 'weather disabled') await user.click(screen.getByRole('button', { name: 'Hide weather' }))
      if (action === 'network chosen') await user.click(networkButton())
      if (action === 'account changed') {
        const other = { ...USER, id: 8, email: 'other@example.test' }
        act(() => { client.setQueryData(AUTH_KEY, other) })
        await screen.findByRole('button', { name: other.email })
      }

      resolveLocation()

      if (action === 'account menu closed') await openMenu(user)
      if (action === 'account changed') {
        act(() => { client.setQueryData(AUTH_KEY, USER) })
        await screen.findByRole('button', { name: USER.email })
      }
      if (action === 'submenu closed' || action === 'account menu closed' || action === 'account changed') {
        await user.click(weather())
      }
      if (action === 'weather disabled') {
        await user.click(screen.getByRole('button', { name: 'Show weather' }))
        await user.click(screen.getByRole('button', { name: 'Enable weather' }))
      }

      expect(source()).toHaveTextContent(/estimated from your network/i)
    },
  )
})

describe('AccountMenu mailbox row', () => {
  beforeEach(async () => {
    localStorage.clear()
    await i18n.changeLanguage('en')
    vi.spyOn(api, 'authMe').mockResolvedValue(USER)
    vi.spyOn(api, 'getEmailAccount').mockResolvedValue(null)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('does not query the mailbox or show the sync row without email.manage', async () => {
    vi.spyOn(api, 'myCapabilities').mockResolvedValue(['ledger.view'])
    const user = userEvent.setup()
    renderMenu()
    await openMenu(user)
    await waitFor(() => expect(api.myCapabilities).toHaveBeenCalled())
    expect(api.getEmailAccount).not.toHaveBeenCalled()
    expect(screen.queryByText('Never synced')).not.toBeInTheDocument()
  })

  it('queries and shows the sync row with email.manage', async () => {
    vi.spyOn(api, 'myCapabilities').mockResolvedValue(['email.manage'])
    const user = userEvent.setup()
    renderMenu()
    await openMenu(user)
    await waitFor(() => expect(api.getEmailAccount).toHaveBeenCalled())
    expect(await screen.findByText('Never synced')).toBeInTheDocument()
  })
})

describe('AccountMenu My records', () => {
  function Probe(): React.JSX.Element {
    const loc = useLocation()
    return <output data-testid="loc">{loc.pathname + loc.search}</output>
  }
  function renderWithProbe(): void {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={['/dashboard']}>
          <AuthProvider>
            <AccountMenu onLock={vi.fn()} />
            <Probe />
          </AuthProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    )
  }

  beforeEach(async () => {
    localStorage.clear()
    await i18n.changeLanguage('en')
    vi.spyOn(api, 'authMe').mockResolvedValue(USER)
    vi.spyOn(api, 'getEmailAccount').mockResolvedValue(null)
    vi.spyOn(api, 'myCapabilities').mockResolvedValue(['books.view'])
    vi.spyOn(api, 'getBookFacets').mockResolvedValue({
      total: 12,
      states: {},
      services: [],
    } as unknown as BookFacetsResponse)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('shows the created-by-me count (shared facets query) and opens /books?mine=1', async () => {
    const user = userEvent.setup()
    renderWithProbe()
    await openMenu(user)
    const row = await screen.findByRole('button', { name: /My records/ })
    await waitFor(() => expect(row).toHaveTextContent('12'))
    expect(api.getBookFacets).toHaveBeenCalledWith({ created_by_me: true })
    await user.click(row)
    expect(screen.getByTestId('loc')).toHaveTextContent('/books?mine=1')
  })

  it('does not fetch the count while the menu is closed', async () => {
    renderWithProbe()
    await screen.findByRole('button', { name: USER.email })
    expect(api.getBookFacets).not.toHaveBeenCalled()
  })

  it('is absent without books.view', async () => {
    vi.spyOn(api, 'myCapabilities').mockResolvedValue([])
    const user = userEvent.setup()
    renderWithProbe()
    await openMenu(user)
    await waitFor(() => expect(api.myCapabilities).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: /My records/ })).not.toBeInTheDocument()
  })

  it('is absent for inmate_reporter even with books.view', async () => {
    vi.spyOn(api, 'authMe').mockResolvedValue({ ...USER, role: 'inmate_reporter', scoped_role: 'inmate_reporter' })
    const user = userEvent.setup()
    renderWithProbe()
    await openMenu(user)
    // Wait for the capabilities to RESOLVE (not merely be requested): while they
    // load `has()` is false, so the row is absent with or without the role gate.
    await waitFor(() => expect(api.myCapabilities).toHaveBeenCalled())
    await act(async () => {
      await vi.mocked(api.myCapabilities).mock.results[0]?.value
    })
    expect(screen.queryByRole('button', { name: /My records/ })).not.toBeInTheDocument()
    expect(api.getBookFacets).not.toHaveBeenCalled()
  })

  it('is offered to fleet_reporter, who also sees other reporters\u2019 filed letters', async () => {
    vi.spyOn(api, 'authMe').mockResolvedValue({ ...USER, role: 'fleet_reporter', scoped_role: 'fleet_reporter' })
    const user = userEvent.setup()
    renderWithProbe()
    await openMenu(user)
    expect(await screen.findByRole('button', { name: /My records/ })).toBeInTheDocument()
    expect(api.getBookFacets).toHaveBeenCalledWith({ created_by_me: true })
  })
})

describe('AccountMenu vs. the keyboard shortcuts layer', () => {
  const escape = vi.fn()
  const next = vi.fn()
  function PageActions(): null {
    useShortcutAction('escape', escape)
    useShortcutAction('recordNext', next)
    return null
  }

  beforeEach(async () => {
    localStorage.clear()
    escape.mockReset()
    next.mockReset()
    await i18n.changeLanguage('en')
    vi.spyOn(api, 'authMe').mockResolvedValue(USER)
    vi.spyOn(api, 'getEmailAccount').mockResolvedValue(null)
    vi.spyOn(api, 'myCapabilities').mockResolvedValue([])
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('is an overlay: Esc only closes it and J does not step records', async () => {
    const user = userEvent.setup()
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <AuthProvider>
            <KeyboardShortcutsProvider>
              <PageActions />
              <AccountMenu onLock={vi.fn()} />
            </KeyboardShortcutsProvider>
          </AuthProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    )
    await openMenu(user)
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    await user.keyboard('j')
    expect(next).not.toHaveBeenCalled()

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(escape).not.toHaveBeenCalled()

    // Closed again: the page's shortcuts resume.
    await user.keyboard('j')
    expect(next).toHaveBeenCalledTimes(1)
    await user.keyboard('{Escape}')
    expect(escape).toHaveBeenCalledTimes(1)
  })
})
