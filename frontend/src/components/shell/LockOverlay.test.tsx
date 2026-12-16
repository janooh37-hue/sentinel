import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError, api, type WorkforceAccess, type WorkforceSnapshot } from '@/lib/api'
import i18n from '@/lib/i18n'
import { loadLockWeather } from '@/lib/lockWeather'
import type * as LockWeatherModule from '@/lib/lockWeather'
import { workforceAccessOptions, workforceSnapshotOptions } from '@/lib/workforceGlance'
import {
  DialogContent,
  DialogRoot,
  DialogTitle,
} from '@/components/ui/dialog'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'

import { LockOverlay } from './LockOverlay'

const USER = { id: 1, email: 'abdulla@example.test', idle_lock_seconds: 30 }
let mockUser: Record<string, unknown> | null
let workforceCapability: 'workforce.dashboard.view' | 'workforce.self.view' | null
vi.mock('@/lib/authContext', () => ({
  useAuth: () => ({ user: mockUser }),
}))
vi.mock('@/lib/useIdentity', () => ({
  useIdentity: () => ({
    identity: {
      linked: true,
      name_en: 'Abdulla Aldhaheri',
      name_ar: 'عبدالله الظاهري',
      photo_url: null,
    },
  }),
}))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({
    has: (capability: string) => capability === 'ledger.view' || capability === workforceCapability,
    isLoading: false,
  }),
}))
vi.mock('@/lib/lockWeather', async (importOriginal) => {
  const actual = await importOriginal<typeof LockWeatherModule>()
  return { ...actual, loadLockWeather: vi.fn() }
})

const WORKFORCE_ACCESS = { workforce_access_tier: 'organization', scopes: [] } satisfies WorkforceAccess
const OFFICE_CREW = { code: 'office', name_en: 'Administrative staff', name_ar: 'موظفو الإدارة' }

const SNAPSHOT = {
  as_of: '2026-08-28T10:00:00Z',
  operational_date: '2026-08-28',
  timezone: 'Asia/Dubai',
  sync_health: null,
  evaluation_health: { pending_count: 0, error_count: 0 },
  readiness: null,
  current_shift: {
    starts_at: '2026-08-28T06:00:00Z',
    ends_at: '2026-08-28T14:00:00Z',
    crews: [
      { code: 'crew_1', name_en: 'First Company', name_ar: 'السرية الأولى' },
      OFFICE_CREW,
      { code: 'crew_3', name_en: 'Third Company', name_ar: 'السرية الثالثة' },
    ],
    scheduled: 8,
    excused: 0,
    evaluated_count: 8,
    pending_or_error_excluded_count: 0,
    working: 8,
  },
  next_shift: {
    starts_at: '2026-08-28T14:00:00Z',
    ends_at: '2026-08-28T22:00:00Z',
    shift_code: 'noon',
    crews: [{ code: 'crew_2', name_en: 'Second Company', name_ar: 'السرية الثانية' }],
    scheduled: 5,
  },
  leave_today: { annual: 0, sick: 0, national_service: 0, other: 0 },
  mapping_completeness: {},
  schedule_completeness: {},
  self: {
    employee_id: 'G100',
    shift_code: 'morning',
    presence_state: 'on_duty',
    scheduled_start_at: '2026-08-28T06:00:00Z',
    scheduled_end_at: '2026-08-28T14:00:00Z',
    corrected: false,
  },
  aggregate: { active_employees: 8, on_site: 8 },
} satisfies WorkforceSnapshot

function createClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } })
}

function seedDigest(client: QueryClient) {
  client.setQueryData(['books', 'approval-summary', USER.id], { actionable_count: 3 })
  client.setQueryData(['ledger-unread-count'], { count: 2 })
  client.setQueryData(['ledger', 'unread-recent'], {
    items: [{ id: 7, subject: 'Sensitive subject', counterparty: 'Private sender' }],
    total_unread: 48,
  })
  client.setQueryData(['expiry', 'summary'], { expired: 0, critical: 1, urgent: 1 })
}

function clientWithWorkforce(snapshot: WorkforceSnapshot) {
  const client = createClient()
  client.setQueryData(workforceAccessOptions().queryKey, WORKFORCE_ACCESS)
  client.setQueryData(workforceSnapshotOptions().queryKey, {
    scope: JSON.stringify(WORKFORCE_ACCESS),
    snapshot,
  })
  return client
}

function mockPhoneViewport() {
  const matchMedia = window.matchMedia
  vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
    ...matchMedia(query),
    matches: query.startsWith('(max-width: 767px)'),
  }))
}

function renderOverlay(client = createClient()) {
  const onUnlocked = vi.fn()
  const onSignOut = vi.fn()
  render(
    <QueryClientProvider client={client}>
      <LockOverlay onUnlocked={onUnlocked} onSignOut={onSignOut} />
    </QueryClientProvider>,
  )
  return { client, onUnlocked, onSignOut }
}

function NestedModalScenario({
  locked,
  onUnlocked,
  onBackgroundAction,
}: {
  locked: boolean
  onUnlocked: () => void
  onBackgroundAction: () => void
}): React.JSX.Element {
  const [confirmationOpen, setConfirmationOpen] = useState(true)

  return (
    <>
      <DialogRoot open>
        <DialogContent hideClose aria-describedby={undefined}>
          <DialogTitle>Word handoff</DialogTitle>
          <button type="button" onClick={onBackgroundAction}>
            Finish hidden handoff
          </button>
        </DialogContent>
      </DialogRoot>
      <ConfirmDialog
        open={confirmationOpen}
        onOpenChange={setConfirmationOpen}
        title="Discard Word draft"
        description="Keep this confirmation open."
        onConfirm={onBackgroundAction}
      />
      {locked && <LockOverlay onUnlocked={onUnlocked} onSignOut={vi.fn()} />}
    </>
  )
}

function PageLockScenario({
  locked,
  showTarget = true,
  onUnlocked,
}: {
  locked: boolean
  showTarget?: boolean
  onUnlocked: () => void
}): React.JSX.Element {
  return (
    <>
      <main id="main-content" tabIndex={-1}>
        {showTarget && <button type="button">Return target</button>}
      </main>
      {locked && <LockOverlay onUnlocked={onUnlocked} onSignOut={vi.fn()} />}
    </>
  )
}

describe('LockOverlay', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(SNAPSHOT.as_of))
    mockUser = USER
    workforceCapability = 'workforce.dashboard.view'
    await i18n.changeLanguage('en')
    vi.spyOn(api, 'getWorkforceAccess').mockResolvedValue(WORKFORCE_ACCESS)
    vi.spyOn(api, 'getWorkforceSnapshot').mockResolvedValue(SNAPSHOT)
    vi.spyOn(api, 'getMyDocumentActivity').mockResolvedValue({
      documents_today: 6,
      documents_week: 14,
    })
    vi.spyOn(api, 'verifyAuthPassword').mockResolvedValue(undefined)
    vi.mocked(loadLockWeather).mockResolvedValue({
      location: 'Al Wathba',
      temperatureC: 41,
      highC: 43,
      lowC: 31,
      humidity: 42,
      weatherCode: 0,
      isDay: true,
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('keeps fleet lock-screen queries inside the scoped route ceiling', () => {
    mockUser = { ...USER, scoped_role: 'fleet_reporter' }
    renderOverlay()

    expect(screen.getByLabelText('Password')).toBeVisible()
    expect(screen.queryByText('On duty now')).not.toBeInTheDocument()
    expect(api.getMyDocumentActivity).not.toHaveBeenCalled()
    expect(api.getWorkforceAccess).not.toHaveBeenCalled()
    expect(api.getWorkforceSnapshot).not.toHaveBeenCalled()
  })

  it('shows only privacy-safe cached counts in a single desktop digest', () => {
    const client = createClient()
    seedDigest(client)
    renderOverlay(client)

    const lock = screen.getByRole('dialog')
    const digest = within(lock).getByLabelText('While you were away')
    expect(digest).toHaveClass('lock-digest')
    for (const [label, count] of Object.entries({ Approvals: 3, Inbox: 2, Expiry: 1 })) {
      const item = within(digest).getByText(label, { exact: true }).parentElement
      expect(item).toBeVisible()
      expect(item).toHaveTextContent(new RegExp(`^${count}\\s*${label}$`))
    }
    expect(within(lock).queryByText('48')).not.toBeInTheDocument()
    expect(within(lock).queryByText('Sensitive subject')).not.toBeInTheDocument()
    expect(within(lock).queryByText('Private sender')).not.toBeInTheDocument()
  })

  it('shows the signed-in users configured inactivity duration', () => {
    renderOverlay()

    expect(
      screen.getByText(/30 seconds/),
    ).toBeInTheDocument()
  })

  it('updates the sky after sunset without reopening the lock or clearing the password', async () => {
    const now = Date.now()
    vi.mocked(loadLockWeather).mockResolvedValue({
      location: 'Al Wathba', temperatureC: 32, highC: 35, lowC: 26, humidity: 40,
      weatherCode: 0, isDay: true, sunriseMs: now - 11 * 3_600_000, sunsetMs: now + 60_000,
    })
    renderOverlay()
    await screen.findByText('Al Wathba')
    const password = screen.getByLabelText('Password')
    fireEvent.change(password, { target: { value: 'in progress' } })
    const sun = document.querySelector('.lock-sun')?.parentElement
    const moon = document.querySelector('.lock-moon')?.parentElement
    expect(Number(sun?.style.opacity)).toBeGreaterThan(Number(moon?.style.opacity))
    vi.setSystemTime(now + 3_600_000)
    fireEvent(window, new Event('pageshow'))
    expect(Number(moon?.style.opacity)).toBeGreaterThan(Number(sun?.style.opacity))
    expect(screen.getByLabelText('Password')).toHaveValue('in progress')
  })

  it('preserves desktop weather readings, document activity, and the RTL unlock arrow', async () => {
    await i18n.changeLanguage('ar')
    renderOverlay()

    const lock = screen.getByRole('dialog', { name: 'التطبيق مقفل' })
    await waitFor(() => {
      expect(lock.querySelector('.lock-cheer')).toHaveTextContent(/6 مستندات/)
      expect(lock.querySelector('.lock-weather-main strong')).toHaveTextContent('41°')
      expect(lock.querySelector('.lock-weather-stats')).toHaveTextContent(/43°.*31°.*42%/)
    })
    expect(lock.querySelectorAll('.lock-weather bdi[dir="ltr"]')).toHaveLength(4)
    expect(within(lock).getByRole('button', { name: 'إلغاء القفل' })).toHaveTextContent('←')
  })

  it('shows only current shift companies in a department-scoped desktop glance', async () => {
    vi.mocked(api.getWorkforceAccess).mockResolvedValue({
      workforce_access_tier: 'scoped',
      scopes: [{ scope_kind: 'department', department: 'Operations' }],
    })
    renderOverlay()

    expect(await screen.findByText('First Company')).toBeVisible()
    expect(screen.getByText('Third Company')).toBeVisible()
    expect(screen.getByText('On duty now', { exact: true })).toBeVisible()
    expect(screen.queryByText(OFFICE_CREW.name_en)).not.toBeInTheDocument()
    expect(screen.queryByText('Second Company')).not.toBeInTheDocument()
    expect(screen.queryByText('Next shift', { exact: true })).not.toBeInTheDocument()
    expect(screen.getByRole('dialog').querySelector('.lock-shifts')).not.toBeInTheDocument()
  })

  it.each([
    ['only office staff', {
      ...SNAPSHOT,
      current_shift: { ...SNAPSHOT.current_shift, crews: [OFFICE_CREW] },
      self: { ...SNAPSHOT.self, shift_code: 'office_day' },
    }],
    ['no crews', {
      ...SNAPSHOT,
      current_shift: { ...SNAPSHOT.current_shift, crews: [] },
      self: null,
    }],
  ] satisfies [string, WorkforceSnapshot][])('shows no duty fallback when the current shift has %s', (_, snapshot) => {
    renderOverlay(clientWithWorkforce(snapshot))

    expect(screen.queryByText('On duty now')).not.toBeInTheDocument()
    expect(screen.queryByText(OFFICE_CREW.name_en)).not.toBeInTheDocument()
    expect(screen.queryByText('Office', { exact: true })).not.toBeInTheDocument()
    expect(screen.queryByText('10:00 – 18:00', { exact: true })).not.toBeInTheDocument()
    expect(screen.queryByText('Second Company')).not.toBeInTheDocument()
  })

  it('removes company names at the exclusive shift end without waiting for a refresh', async () => {
    vi.useRealTimers()
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(Date.parse(SNAPSHOT.current_shift.ends_at) - 1)
    mockPhoneViewport()
    renderOverlay(clientWithWorkforce(SNAPSHOT))

    expect(screen.getByText('First Company')).toBeVisible()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })

    expect(screen.queryByText('On duty now')).not.toBeInTheDocument()
    expect(screen.queryByText('First Company')).not.toBeInTheDocument()
    expect(screen.queryByText('Third Company')).not.toBeInTheDocument()
    expect(screen.queryByText('Second Company')).not.toBeInTheDocument()
  })

  it('drops stale company names after the workforce refresh fails', async () => {
    const { client } = renderOverlay()
    expect(await screen.findByText('First Company')).toBeVisible()

    vi.mocked(api.getWorkforceSnapshot).mockRejectedValue(new ApiError(503, 'WORKFORCE_UNAVAILABLE', 'Try again later'))
    await act(async () => {
      await client.invalidateQueries({ queryKey: workforceSnapshotOptions().queryKey })
    })

    await waitFor(() => expect(screen.queryByText('First Company')).not.toBeInTheDocument())
    expect(screen.queryByText('On duty now')).not.toBeInTheDocument()
  })

  it('withdraws cached phone company names when workforce scope is denied', async () => {
    mockPhoneViewport()
    const { client } = renderOverlay()
    expect(await screen.findByText('First Company')).toBeVisible()

    vi.mocked(api.getWorkforceAccess).mockResolvedValue({ workforce_access_tier: 'none', scopes: [] })
    await act(async () => {
      await client.invalidateQueries({ queryKey: workforceAccessOptions().queryKey })
    })

    await waitFor(() => expect(screen.queryByText('First Company')).not.toBeInTheDocument())
    expect(screen.queryByText('On duty now')).not.toBeInTheDocument()
    expect(api.getWorkforceSnapshot).toHaveBeenCalledOnce()
  })

  it.each([
    { description: 'an anonymous viewer', user: null, capability: 'workforce.dashboard.view' },
    { description: 'a signed-in viewer without access', user: USER, capability: null },
  ] as const)('does not fetch or show cached workforce data for $description on phone', async ({ user, capability }) => {
    mockPhoneViewport()
    mockUser = user
    workforceCapability = capability
    const client = clientWithWorkforce(SNAPSHOT)
    await client.invalidateQueries({ refetchType: 'none' })
    renderOverlay(client)

    expect(screen.getByLabelText('Password')).toBeVisible()
    expect(screen.queryByText('On duty now')).not.toBeInTheDocument()
    expect(screen.queryByText('First Company')).not.toBeInTheDocument()
    expect(api.getWorkforceAccess).not.toHaveBeenCalled()
    expect(api.getWorkforceSnapshot).not.toHaveBeenCalled()
  })

  it('owns focus above nested Radix dialogs and preserves them through Escape and unlock', async () => {
    const user = userEvent.setup()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const backgroundAction = vi.fn()
    const onUnlocked = vi.fn()
    const view = render(
      <QueryClientProvider client={client}>
        <NestedModalScenario
          locked={false}
          onUnlocked={onUnlocked}
          onBackgroundAction={backgroundAction}
        />
      </QueryClientProvider>,
    )

    // getByRole is deliberately avoided here: this scenario mirrors
    // WordHandoffDialog's real pre-existing shape (its ConfirmDialog is a
    // sibling Radix Root, not nested), so both top-level modals mutually
    // mark each other aria-hidden via Radix's shared hideOthers bookkeeping
    // (a pre-existing, unrelated quirk) — the button stays genuinely
    // focus-reachable, so a text lookup (unaffected by aria-hidden) is the
    // correct way to grab the real DOM node.
    const cancel = await screen.findByText('Cancel')
    cancel.focus()
    expect(cancel).toHaveFocus()

    view.rerender(
      <QueryClientProvider client={client}>
        <NestedModalScenario
          locked
          onUnlocked={onUnlocked}
          onBackgroundAction={backgroundAction}
        />
      </QueryClientProvider>,
    )
    const password = await screen.findByLabelText('Password')
    await waitFor(() => expect(password).toHaveFocus())

    await user.keyboard('{Escape}')
    expect(screen.getByText('Discard Word draft')).toBeInTheDocument()
    expect(screen.getByText('Word handoff')).toBeInTheDocument()
    expect(backgroundAction).not.toHaveBeenCalled()

    fireEvent.pointerDown(document.body)
    fireEvent.click(document.body)
    expect(screen.getByLabelText('Password')).toBeInTheDocument()
    expect(screen.getByText('Discard Word draft')).toBeInTheDocument()

    await user.type(password, 'Secret123!')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledOnce())
    view.rerender(
      <QueryClientProvider client={client}>
        <NestedModalScenario
          locked={false}
          onUnlocked={onUnlocked}
          onBackgroundAction={backgroundAction}
        />
      </QueryClientProvider>,
    )

    await waitFor(() => expect(cancel).toHaveFocus())
    expect(screen.getByText('Discard Word draft')).toBeInTheDocument()
    expect(backgroundAction).not.toHaveBeenCalled()
  })

  it('contains keyboard traversal and app shortcuts without blocking ordinary input', async () => {
    const user = userEvent.setup()
    const shortcutListener = vi.fn()
    window.addEventListener('keydown', shortcutListener)

    try {
      renderOverlay()
      const password = await screen.findByLabelText('Password')
      await waitFor(() => expect(password).toHaveFocus())
      expect(fireEvent.keyDown(password, { key: 'a' })).toBe(true)
      fireEvent.keyDown(password, { key: 'k', ctrlKey: true })
      fireEvent.keyDown(password, { key: '/', ctrlKey: true })

      const visibility = screen.getByRole('button', { name: 'Show password' })
      visibility.focus()
      fireEvent.keyDown(visibility, { key: 'n', ctrlKey: true })
      expect(shortcutListener).not.toHaveBeenCalled()

      await user.type(password, 'Secret123!')
      const signOut = screen.getByRole('button', { name: 'Not you? Sign out' })
      signOut.focus()
      await user.tab()
      expect(password).toHaveFocus()
      await user.tab({ shift: true })
      expect(signOut).toHaveFocus()
    } finally {
      window.removeEventListener('keydown', shortcutListener)
    }
  })

  it('keeps verification errors editable and retries through the same lock', async () => {
    const user = userEvent.setup()
    vi.mocked(api.verifyAuthPassword)
      .mockRejectedValueOnce(new ApiError(401, 'invalid_password', 'Incorrect password'))
      .mockRejectedValueOnce(new TypeError('Connection lost'))
      .mockResolvedValueOnce(undefined)
    const { onUnlocked } = renderOverlay()
    const password = await screen.findByLabelText('Password')

    await user.type(password, 'wrong')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Incorrect password')
    expect(password).toBeEnabled()
    expect(password).toHaveValue('wrong')
    expect(onUnlocked).not.toHaveBeenCalled()

    await user.clear(password)
    await user.type(password, 'retry')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not reach the server')
    expect(password).toBeEnabled()
    expect(onUnlocked).not.toHaveBeenCalled()

    await user.clear(password)
    await user.type(password, 'Secret123!')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))

    await waitFor(() => expect(onUnlocked).toHaveBeenCalledOnce())
    expect(api.verifyAuthPassword).toHaveBeenNthCalledWith(1, 'wrong')
    expect(api.verifyAuthPassword).toHaveBeenNthCalledWith(2, 'retry')
    expect(api.verifyAuthPassword).toHaveBeenNthCalledWith(3, 'Secret123!')
  })

  it('allows only one password verification while a submission is pending', async () => {
    const user = userEvent.setup()
    let resolveVerification!: () => void
    vi.mocked(api.verifyAuthPassword).mockImplementationOnce(
      () => new Promise<void>((resolve) => {
        resolveVerification = resolve
      }),
    )
    const { onUnlocked } = renderOverlay()
    const password = await screen.findByLabelText('Password')
    const form = password.closest('form')

    await user.type(password, 'Secret123!')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))
    expect(form).not.toBeNull()
    fireEvent.submit(form!)
    fireEvent.submit(form!)
    expect(api.verifyAuthPassword).toHaveBeenCalledOnce()

    resolveVerification()
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledOnce())
  })

  it('restores page focus across repeated successful lock cycles', async () => {
    const user = userEvent.setup()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const onUnlocked = vi.fn()
    const view = render(
      <QueryClientProvider client={client}>
        <PageLockScenario locked={false} onUnlocked={onUnlocked} />
      </QueryClientProvider>,
    )
    const target = screen.getByRole('button', { name: 'Return target' })

    for (const [index, attempt] of ['FirstSecret!', 'SecondSecret!'].entries()) {
      target.focus()
      view.rerender(
        <QueryClientProvider client={client}>
          <PageLockScenario locked onUnlocked={onUnlocked} />
        </QueryClientProvider>,
      )
      const password = await screen.findByLabelText('Password')
      await waitFor(() => expect(password).toHaveFocus())
      await user.type(password, attempt)
      await user.click(screen.getByRole('button', { name: 'Unlock' }))
      await waitFor(() => expect(onUnlocked).toHaveBeenCalledTimes(index + 1))
      view.rerender(
        <QueryClientProvider client={client}>
          <PageLockScenario locked={false} onUnlocked={onUnlocked} />
        </QueryClientProvider>,
      )
      await waitFor(() => expect(target).toHaveFocus())
    }

    expect(api.verifyAuthPassword).toHaveBeenCalledTimes(2)
  })

  it.each([true, false])('falls back to main when a focus target is unusable (removed: %s)', async (removed) => {
    const user = userEvent.setup()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const onUnlocked = vi.fn()
    const view = render(
      <QueryClientProvider client={client}>
        <PageLockScenario locked={false} onUnlocked={onUnlocked} />
      </QueryClientProvider>,
    )
    const target = screen.getByRole('button', { name: 'Return target' })
    if (removed) target.focus()

    view.rerender(
      <QueryClientProvider client={client}>
        <PageLockScenario locked onUnlocked={onUnlocked} />
      </QueryClientProvider>,
    )
    const password = await screen.findByLabelText('Password')
    await waitFor(() => expect(password).toHaveFocus())
    view.rerender(
      <QueryClientProvider client={client}>
        <PageLockScenario locked showTarget={false} onUnlocked={onUnlocked} />
      </QueryClientProvider>,
    )
    await user.type(password, 'Secret123!')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledOnce())
    view.rerender(
      <QueryClientProvider client={client}>
        <PageLockScenario
          locked={false}
          showTarget={false}
          onUnlocked={onUnlocked}
        />
      </QueryClientProvider>,
    )

    await waitFor(() => expect(screen.getByRole('main')).toHaveFocus())
  })

  it('shows authorized Arabic phone companies and allows unlock and sign-out without opening the keyboard', async () => {
    mockPhoneViewport()
    mockUser = {
      ...USER,
      name_ar: 'مشغل الاختبار',
      position: 'Private job title',
      employee_id: SNAPSHOT.self.employee_id,
    }
    workforceCapability = 'workforce.self.view'
    vi.mocked(api.getWorkforceAccess).mockResolvedValue({ workforce_access_tier: 'self', scopes: [] })
    vi.mocked(api.getWorkforceSnapshot).mockResolvedValue({
      ...SNAPSHOT,
      aggregate: null,
      current_shift: { ...SNAPSHOT.current_shift, starts_at: null, ends_at: null },
    })
    const client = createClient()
    seedDigest(client)
    await i18n.changeLanguage('ar')
    const user = userEvent.setup()
    const { onUnlocked, onSignOut } = renderOverlay(client)

    const dialog = screen.getByRole('dialog', { name: 'التطبيق مقفل' })
    await waitFor(() => expect(dialog).toHaveFocus())
    expect(screen.getByText('مشغل الاختبار')).toBeVisible()
    expect(screen.queryByText('abdulla@example.test')).not.toBeInTheDocument()
    expect(screen.queryByText('Private job title')).not.toBeInTheDocument()
    expect(await screen.findByText('السرية الأولى')).toBeVisible()
    expect(screen.getByText('السرية الثالثة')).toBeVisible()
    expect(screen.getByText('على رأس العمل الآن', { exact: true })).toBeVisible()
    expect(screen.queryByText('First Company')).not.toBeInTheDocument()
    expect(screen.queryByText('السرية الثانية')).not.toBeInTheDocument()
    expect(screen.queryByText(OFFICE_CREW.name_ar)).not.toBeInTheDocument()
    expect(screen.queryByText('الموافقات', { exact: true })).not.toBeInTheDocument()
    expect(dialog.querySelector('.lock-digest')).not.toBeInTheDocument()
    expect(api.getMyDocumentActivity).not.toHaveBeenCalled()
    expect(await screen.findByText('41°')).toBeVisible()
    expect(screen.getByText('Al Wathba')).toBeVisible()

    await user.tab()
    const password = screen.getByLabelText('كلمة المرور')
    expect(password).toHaveFocus()
    await user.type(password, 'Secret123!')
    await user.click(screen.getByRole('button', { name: 'إظهار كلمة المرور' }))
    expect(password).toHaveAttribute('type', 'text')
    await user.click(screen.getByRole('button', { name: 'إخفاء كلمة المرور' }))
    expect(password).toHaveAttribute('type', 'password')
    await user.click(screen.getByRole('button', { name: 'إلغاء القفل' }))
    await waitFor(() => expect(api.verifyAuthPassword).toHaveBeenCalledWith('Secret123!'))
    expect(onUnlocked).toHaveBeenCalledOnce()

    await user.click(screen.getByRole('button', { name: 'لست أنت؟ تسجيل الخروج' }))
    expect(onSignOut).toHaveBeenCalledOnce()
  })
})
