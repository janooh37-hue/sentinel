import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from 'i18next'
import { api } from '@/lib/api'
import type { DashboardLayout, DashboardSummary, WorkforceAccess, WorkforceSnapshot } from '@/lib/api'
import type * as ApiModule from '@/lib/api'
import { ARMORY_VIEW_CAP } from '@/lib/armory'
import * as weather from '@/lib/lockWeather'
import { DashboardWeatherControl } from '@/components/shell/DashboardWeatherControl'
import { DEFAULT_LAYOUT, type WidgetId } from '@/lib/dashboardLayout'
import { approvalQueueUrl } from '@/lib/approvals'
import { DashboardPage } from './DashboardPage'
import { widgetRegistry } from './widgetRegistry'

const state = vi.hoisted(() => ({
  user: { id: 1 } as { id: number; employee_id?: string } | null,
  denied: new Set<string>(),
  received: ['approver'],
  assignments: { signature: 0, review: 0, returned: 0 },
}))
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>()
  return {
    ...actual,
    api: {
      getDashboardSummary: vi.fn().mockResolvedValue({
        totals: { employees_active: 0, our_staff: 0, loaned: 0, present_today: 0, on_leave_today: 0, forms_this_month: 0, open_violations_count: 0, book_draft_count: 0 },
        on_leave_today: [], upcoming_leave_ends: [], my_records: null, unread_mail: null, open_violations: null,
        email_sync: { enabled: false, interval_minutes: 0, last_synced_at: null, incoming_today: 0 },
      } satisfies DashboardSummary),
      getDashboardLayout: vi.fn(),
      updateDashboardLayout: vi.fn(),
      getWorkforceAccess: vi.fn(),
      getWorkforceSnapshot: vi.fn(),
      getArmorySummary: vi.fn(),
    },
  }
})
vi.mock('@/lib/authContext', () => ({ useAuth: () => ({ status: state.user ? 'authed' : 'anonymous', user: state.user }) }))
vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ has: (cap: string) => !state.denied.has(cap), isLoading: false }) }))
vi.mock('@/lib/useIdentity', () => ({ useIdentity: () => ({ identity: null }) }))
vi.mock('@/lib/useIsMobile', () => ({ useIsMobile: () => false }))
vi.mock('@/lib/useApprovalSummary', () => ({ useApprovalSummary: () => ({ data: {
  available_received_kinds: state.received,
  can_view_sent: !state.denied.has('books.view'),
  signature: { count: state.assignments.signature },
  review: { count: state.assignments.review },
  returned_count: state.assignments.returned,
  actionable_count: state.assignments.signature + state.assignments.review,
} }) }))
vi.mock('./widgets/WorkforceWidget', () => ({ WorkforceWidget: () => <div data-testid="body-workspace" /> }))
vi.mock('./widgets/OnLeaveTodayWidget', () => ({ OnLeaveTodayWidget: () => <div data-testid="body-on_leave_today" /> }))
vi.mock('./widgets/ReturningWidget', () => ({ ReturningWidget: () => <div data-testid="body-upcoming_leave" /> }))
vi.mock('./widgets/OpenViolationsWidget', () => ({ OpenViolationsWidget: () => <div data-testid="body-violations" /> }))
vi.mock('./widgets/ExpiringSoonWidget', () => ({ ExpiringSoonWidget: () => <div data-testid="body-expiring_soon" /> }))
vi.mock('./widgets/PendingDeparturesWidget', () => ({ PendingDeparturesWidget: () => <div data-testid="body-pending_departures" /> }))
vi.mock('./widgets/ViolationMonthsWidget', () => ({ ViolationMonthsWidget: () => <div data-testid="body-violation_months" /> }))
vi.mock('./widgets/PermitsWidget', () => ({ PermitsWidget: () => <div data-testid="body-permits" /> }))
vi.mock('./widgets/WorkforcePulseWidget', () => ({ WorkforcePulseWidget: () => <div data-testid="body-workforce_pulse" /> }))
vi.mock('./widgets/StoreExpiringWidget', () => ({ StoreExpiringWidget: () => <div data-testid="body-store_expiring" /> }))
vi.mock('./widgets/StoreLowStockWidget', () => ({ StoreLowStockWidget: () => <div data-testid="body-store_low_stock" /> }))
vi.mock('./widgets/MyDocumentsWidget', () => ({ MyDocumentsWidget: () => <div data-testid="body-pending" /> }))
vi.mock('./widgets/WaitingApprovalsWidget', () => ({ WaitingApprovalsWidget: () => <div data-testid="body-waiting_approvals" /> }))
vi.mock('./widgets/SentApprovalsWidget', () => ({ SentApprovalsWidget: () => <div data-testid="body-sent_approvals" /> }))
vi.mock('./widgets/InboxWidget', () => ({ InboxWidget: () => <div data-testid="body-inbox" /> }))
vi.mock('./widgets/MyDraftsWidget', () => ({ MyDraftsWidget: () => <div data-testid="body-drafts" /> }))
vi.mock('./widgets/UnreadMailWidget', () => ({ UnreadMailWidget: () => <div data-testid="body-ledger" /> }))
vi.mock('./widgets/WorkforceCoverageSheet', () => ({ WorkforceCoverageSheet: () => null }))
vi.mock('@/components/refresh/PullToRefresh', () => ({ PullToRefresh: ({ children }: { children: React.ReactNode }) => children }))
vi.mock('@/components/refresh/RefreshButton', () => ({ RefreshButton: () => null }))

const mockedApi = vi.mocked(api)
function renderPage(queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } }), withProfile = false) {
  return { queryClient, ...render(<QueryClientProvider client={queryClient}><MemoryRouter>
    {withProfile && state.user && <DashboardWeatherControl accountId={state.user.id} />}
    <DashboardPage onNavigate={vi.fn()} />
  </MemoryRouter></QueryClientProvider>) }
}
async function customize() {
  const button = await screen.findByRole('button', { name: 'Customize' })
  await waitFor(() => expect(button).toBeEnabled())
  fireEvent.click(button)
}
function widget(id: string): HTMLElement {
  return screen.getByTestId('widget-grid').querySelector<HTMLElement>(`[data-widget-id="${id}"]`)!
}
function boardIds(): string[] {
  return Array.from(screen.getByTestId('widget-grid').querySelectorAll('[data-widget-id]')).map((node) => node.getAttribute('data-widget-id')!)
}
async function openWidgetMenu(id: string): Promise<HTMLElement> {
  const title = widget(id).getAttribute('aria-label')
  await userEvent.click(within(widget(id)).getByRole('button', { name: `Edit widget: ${title}` }))
  return screen.getByRole('menu')
}

const CURRENT_COMPANIES = {
  as_of: '2026-12-05T10:00:00Z',
  operational_date: '2026-12-05',
  timezone: 'Asia/Dubai',
  evaluation_health: { pending_count: 0, error_count: 0 },
  current_shift: {
    crews: [
      { code: 'c1', name_en: 'First Company', name_ar: 'السرية الأولى' },
      { code: 'c2', name_en: 'Second Company', name_ar: 'السرية الثانية' },
    ],
    scheduled: 2, excused: 0, evaluated_count: 0, pending_or_error_excluded_count: 0,
  },
  next_shift: { crews: [{ code: 'c3', name_en: 'Other Company' }], scheduled: 1 },
  leave_today: { annual: 0, sick: 0, national_service: 0, other: 0 },
  mapping_completeness: {},
  schedule_completeness: {},
  aggregate: { active_employees: 2, on_site: null },
} satisfies WorkforceSnapshot

const LOCAL_WEATHER = {
  location: 'Al Wathba', temperatureC: 28, highC: 31, lowC: 20,
  humidity: 52, weatherCode: 2, isDay: true,
} satisfies weather.LockWeather

describe('packed per-user dashboard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    state.user = { id: 1 }
    state.denied.clear()
    state.received = ['approver']
    state.assignments = { signature: 0, review: 0, returned: 0 }
    mockedApi.getDashboardLayout.mockResolvedValue(null)
    mockedApi.updateDashboardLayout.mockImplementation(async (layout) => layout)
    mockedApi.getWorkforceAccess.mockResolvedValue({
      workforce_access_tier: 'none',
      scopes: [],
    })
    mockedApi.getWorkforceSnapshot.mockResolvedValue(CURRENT_COMPANIES)
    mockedApi.getArmorySummary.mockResolvedValue({
      now_at: '2026-01-01T00:00:00Z',
      missing_firearm_count: 0, missing_firearms: [],
      overdue_count: 0, overdue: [],
      decision_count: 0, due_check_count: 0,
      expired_batch_count: 0, expiring_batch_count: 0,
      licences: { missing: 0, expired: 0, expiring: 0, valid: 0 },
      former_open_count: 0,
    })
  })
  it('links actionable queues separately and respects hidden widgets on a saved Home', async () => {
    state.received = ['approver', 'reviewer']
    state.assignments = { signature: 3, review: 2, returned: 4 }
    const { queryClient } = renderPage()
    const pending = { tab: 'received', status: 'pending', sort: 'newest', page: 1 } as const
    expect(await screen.findByRole('link', { name: 'To sign 3' })).toHaveAttribute('href', approvalQueueUrl({ ...pending, kind: 'sign' }))
    expect(screen.getByRole('link', { name: 'To review 2' })).toHaveAttribute('href', approvalQueueUrl({ ...pending, kind: 'review' }))
    expect(screen.getByRole('link', { name: 'Returned for changes 4' })).toHaveAttribute('href', approvalQueueUrl({ tab: 'sent', status: 'returned', sort: 'newest', page: 1 }))
    expect(boardIds()[0]).toBe('quick_actions')

    await act(() => {
      queryClient.setQueryData(['dashboard-layout', 1], {
        ...DEFAULT_LAYOUT,
        widgets: DEFAULT_LAYOUT.widgets.map((item) => ({ ...item, visible: ['pending', 'quick_actions'].includes(item.id) })),
      })
    })
    await waitFor(() => expect(boardIds()).toEqual(['pending', 'quick_actions']))
    expect(screen.queryByRole('link', { name: /To sign|To review|Returned for changes/ })).not.toBeInTheDocument()
  })

  it('groups a new Home into named sections and says when nothing waits', async () => {
    renderPage()
    expect(await screen.findByText('Nothing is waiting for you.')).toBeVisible()
    await waitFor(() => expect(boardIds()[0]).toBe('quick_actions'))
    const work = screen.getByRole('region', { name: 'Your work' })
    expect(Array.from(work.querySelectorAll('[data-widget-id]'), (node) => node.getAttribute('data-widget-id')))
      .toEqual(['waiting_approvals', 'pending', 'sent_approvals', 'inbox', 'ledger', 'drafts', 'violation_months'])
    expect(within(screen.getByRole('region', { name: 'People and attendance' })).getByRole('article', { name: i18n.t('dashboard.widgets.workspace.title') })).toBeInTheDocument()
    expect(boardIds().indexOf('armory_exceptions')).toBe(boardIds().length - 1)

    await customize()
    expect(screen.queryByRole('region', { name: 'Your work' })).not.toBeInTheDocument()
    expect(boardIds().slice(0, 3)).toEqual(['quick_actions', 'waiting_approvals', 'pending'])
  })

  it('keeps saved order without repeating headings for interleaved widgets', async () => {
    const order: WidgetId[] = ['pending', 'inbox', 'workspace', 'on_leave_today', 'drafts', 'expiring_soon', 'ledger']
    mockedApi.getDashboardLayout.mockResolvedValue({
      ...DEFAULT_LAYOUT,
      widgets: [
        ...order.map((id, index) => ({ id, visible: true, order: index, size: 'S' as const })),
        ...DEFAULT_LAYOUT.widgets.filter((item) => !order.includes(item.id)).map((item, index) => ({ ...item, visible: false, order: order.length + index })),
      ],
    })
    renderPage()
    await waitFor(() => expect(boardIds()).toEqual(order))
    expect(screen.getByRole('region', { name: 'People and attendance' })).toBeInTheDocument()
    expect(screen.getAllByRole('region', { name: 'Your work' })).toHaveLength(1)
    const more = screen.getByRole('region', { name: i18n.t('dashboard.groups.more') })
    expect(more).toContainElement(widget('drafts'))
    expect(more).toContainElement(widget('expiring_soon'))
    expect(more).toContainElement(widget('ledger'))
  })

  it('does not replace a failed private layout with defaults or let them overwrite it', async () => {
    mockedApi.getDashboardLayout.mockRejectedValueOnce(new Error('unavailable'))
    renderPage()
    const alert = await screen.findByRole('alert')
    expect(boardIds()).toEqual([])
    expect(screen.getByRole('button', { name: 'Customize' })).toBeDisabled()
    await userEvent.click(within(alert).getByRole('button', { name: i18n.t('common.retry') }))
    await waitFor(() => expect(boardIds()).toContain('quick_actions'))
  })

  it('repacks a workforce widget when its access query resolves', async () => {
    let resolveAccess!: (access: WorkforceAccess) => void
    mockedApi.getWorkforceAccess.mockReturnValue(new Promise((resolve) => {
      resolveAccess = resolve
    }))
    mockedApi.getDashboardLayout.mockResolvedValue({
      ...DEFAULT_LAYOUT,
      widgets: DEFAULT_LAYOUT.widgets.map((item) =>
        item.id === 'workforce_pulse' ? { ...item, visible: true } : item,
      ),
    })
    // The registry is migrated independently; exercise an access-dependent gate here.
    const available = vi.spyOn(widgetRegistry.workforce_pulse, 'available')
      .mockImplementation(({ has, workforceAccess }) =>
        has('workforce.dashboard.view') &&
        workforceAccess?.workforce_access_tier === 'organization',
      )
    try {
      renderPage()
      await waitFor(() => expect(mockedApi.getWorkforceAccess).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(mockedApi.getDashboardLayout).toHaveBeenCalledTimes(1))
      expect(boardIds()).not.toContain('workforce_pulse')

      await act(async () => {
        resolveAccess({ workforce_access_tier: 'organization', scopes: [] })
      })

      await waitFor(() => expect(boardIds()).toContain('workforce_pulse'))
      expect(screen.getByTestId('body-workforce_pulse')).toBeInTheDocument()
    } finally {
      available.mockRestore()
    }
  })
  it('shows scoped current companies in the hero even with Workforce Pulse hidden', async () => {
    mockedApi.getWorkforceAccess.mockResolvedValue({ workforce_access_tier: 'scoped', scopes: [] })
    renderPage()

    expect(await screen.findByText('First Company')).toBeVisible()
    expect(screen.getByText('Second Company')).toBeVisible()
    expect(screen.queryByText('Other Company')).not.toBeInTheDocument()
    expect(boardIds()).not.toContain('workforce_pulse')
  })

  it('withholds cached company names from an unlinked self-only account', async () => {
    mockedApi.getWorkforceAccess.mockResolvedValue({ workforce_access_tier: 'organization', scopes: [] })
    const previous = renderPage()
    expect(await screen.findByText('First Company')).toBeVisible()
    previous.unmount()

    state.denied.add('workforce.dashboard.view')
    renderPage(previous.queryClient)

    expect(await screen.findByText('Welcome back')).toBeVisible()
    expect(screen.queryByText('First Company')).not.toBeInTheDocument()
    expect(mockedApi.getWorkforceSnapshot).toHaveBeenCalledTimes(1)
  })

  it('reports scoped emptiness for a linked self account instead of guessing a company', async () => {
    state.denied.add('workforce.dashboard.view')
    state.user = { id: 1, employee_id: 'G100' }
    mockedApi.getWorkforceAccess.mockResolvedValue({ workforce_access_tier: 'self', scopes: [] })
    mockedApi.getWorkforceSnapshot.mockResolvedValue({
      ...CURRENT_COMPANIES,
      current_shift: { ...CURRENT_COMPANIES.current_shift, crews: [] },
      self: { employee_id: 'G100', presence_state: 'on_duty', shift_code: 'morning', corrected: false },
      aggregate: undefined,
    })
    renderPage()

    expect(await screen.findByText(i18n.t('dashboard.hero.onDuty.empty'))).toBeVisible()
    expect(screen.queryByText('Other Company')).not.toBeInTheDocument()
    expect(screen.queryByText('Morning', { exact: true })).not.toBeInTheDocument()
  })

  it('keeps confirmed names during a delayed refresh only until the shift ends', async () => {
    const now = Date.parse(CURRENT_COMPANIES.as_of)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const active = {
      ...CURRENT_COMPANIES,
      current_shift: { ...CURRENT_COMPANIES.current_shift, ends_at: new Date(now + 90_000).toISOString() },
    }
    let finish!: (snapshot: WorkforceSnapshot) => void
    mockedApi.getWorkforceAccess.mockResolvedValue({ workforce_access_tier: 'organization', scopes: [] })
    mockedApi.getWorkforceSnapshot
      .mockResolvedValueOnce(active)
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    try {
      const { queryClient } = renderPage()
      expect(await screen.findByText('First Company')).toBeVisible()
      let refresh!: Promise<void>
      await act(async () => {
        refresh = queryClient.invalidateQueries({ queryKey: ['workforce', 'snapshot'] })
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
      })
      expect(screen.getByText('First Company')).toBeVisible()

      clock.mockReturnValue(now + 90_000)
      act(() => document.dispatchEvent(new Event('visibilitychange')))
      expect(screen.queryByText('First Company')).not.toBeInTheDocument()

      await act(async () => {
        finish({ ...active, as_of: new Date(now + 90_000).toISOString(), current_shift: {
          ...active.current_shift,
          ends_at: new Date(now + 3_600_000).toISOString(),
          crews: [{ code: 'relief', name_en: 'Relief Company' }],
        } })
        await refresh
      })
      expect(await screen.findByText('Relief Company')).toBeVisible()
    } finally {
      clock.mockRestore()
    }
  })

  it('rejects a delayed snapshot from the old department after a same-tier scope change', async () => {
    const scope = (department: string): WorkforceAccess => ({
      workforce_access_tier: 'scoped', scopes: [{ scope_kind: 'department', department }],
    })
    let finish!: (snapshot: WorkforceSnapshot) => void
    mockedApi.getWorkforceAccess.mockResolvedValue(scope('Operations'))
    mockedApi.getWorkforceSnapshot.mockReturnValueOnce(Promise.resolve(CURRENT_COMPANIES))
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    const { queryClient } = renderPage()
    expect(await screen.findByText('First Company')).toBeVisible()

    let refresh!: Promise<void>
    await act(async () => {
      refresh = queryClient.invalidateQueries({ queryKey: ['workforce', 'snapshot'] })
    })
    act(() => queryClient.setQueryData(['workforce', 'access'], scope('Finance')))
    await waitFor(() => expect(screen.queryByText('First Company')).not.toBeInTheDocument())
    await act(async () => {
      finish(CURRENT_COMPANIES)
      await refresh
    })
    expect(await screen.findByText('Company schedule unavailable')).toBeVisible()
    expect(screen.queryByText('First Company')).not.toBeInTheDocument()

    mockedApi.getWorkforceSnapshot.mockResolvedValueOnce({
      ...CURRENT_COMPANIES,
      current_shift: { ...CURRENT_COMPANIES.current_shift, crews: [{ code: 'finance', name_en: 'Finance Company' }] },
    })
    await act(() => queryClient.invalidateQueries({ queryKey: ['workforce', 'snapshot'] }))
    expect(await screen.findByText('Finance Company')).toBeVisible()
  })

  it('stops presenting cached companies as current when the refresh fails', async () => {
    mockedApi.getWorkforceAccess.mockResolvedValue({ workforce_access_tier: 'organization', scopes: [] })
    mockedApi.getWorkforceSnapshot.mockResolvedValueOnce(CURRENT_COMPANIES).mockRejectedValueOnce(new Error('offline'))
    const { queryClient } = renderPage()

    expect(await screen.findByText('First Company')).toBeVisible()
    await act(() => queryClient.invalidateQueries({ queryKey: ['workforce', 'snapshot'] }))
    expect(await screen.findByText('Company schedule unavailable')).toBeVisible()
    expect(screen.queryByText('First Company')).not.toBeInTheDocument()
  })

  it('requests weather only after consent, remembers it per account, and supports opting out', async () => {
    state.denied.add('workforce.dashboard.view')
    state.denied.add('workforce.self.view')
    const loadWeather = vi.spyOn(weather, 'loadLockWeather').mockResolvedValue(LOCAL_WEATHER)
    try {
      const first = renderPage(undefined, true)
      await userEvent.click(screen.getByRole('button', { name: /Show local weather/ }))
      expect(screen.getByText(/BigDataCloud.*IP address.*Open-Meteo/)).toBeVisible()
      expect(loadWeather).not.toHaveBeenCalled()
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      expect(loadWeather).not.toHaveBeenCalled()
      await userEvent.click(screen.getByRole('button', { name: /Show local weather/ }))
      await userEvent.click(screen.getByRole('button', { name: 'Enable weather' }))
      expect(await screen.findByText('28°')).toBeVisible()
      expect(screen.getByText('Al Wathba')).toBeVisible()
      first.unmount()

      state.user = { id: 2 }
      const second = renderPage(first.queryClient, true)
      expect(screen.getByRole('button', { name: /Show local weather/ })).toBeVisible()
      expect(screen.queryByText('28°')).not.toBeInTheDocument()
      expect(loadWeather).toHaveBeenCalledTimes(1)
      second.unmount()

      state.user = { id: 1 }
      const reloaded = renderPage(undefined, true)
      expect(await screen.findByText('28°')).toBeVisible()
      await userEvent.click(screen.getByRole('button', { name: /Hide local weather/ }))
      expect(screen.queryByText('28°')).not.toBeInTheDocument()
      reloaded.unmount()
      renderPage()
      expect(screen.queryByRole('button', { name: /local weather/ })).not.toBeInTheDocument()
      expect(screen.queryByText('28°')).not.toBeInTheDocument()
      expect(loadWeather).toHaveBeenCalledTimes(2)
    } finally {
      loadWeather.mockRestore()
    }
  })

  it('cancels a pending weather lookup when Dashboard consent is withdrawn', async () => {
    const aborted = vi.fn()
    const loadWeather = vi.spyOn(weather, 'loadLockWeather').mockImplementation((_locale, signal) =>
      new Promise((resolve) => signal?.addEventListener('abort', () => {
        aborted()
        resolve(null)
      }, { once: true })),
    )
    try {
      renderPage(undefined, true)
      await userEvent.click(screen.getByRole('button', { name: /Show local weather/ }))
      await userEvent.click(screen.getByRole('button', { name: 'Enable weather' }))
      await waitFor(() => expect(loadWeather).toHaveBeenCalledTimes(1))
      await userEvent.click(screen.getByRole('button', { name: /Hide local weather/ }))

      expect(aborted).toHaveBeenCalledTimes(1)
      expect(screen.getByRole('button', { name: /Show local weather/ })).toHaveFocus()
    } finally {
      loadWeather.mockRestore()
    }
  })

  it('leaves the on-duty companies usable when the opted-in weather providers are unavailable', async () => {
    mockedApi.getWorkforceAccess.mockResolvedValue({ workforce_access_tier: 'organization', scopes: [] })
    const loadWeather = vi.spyOn(weather, 'loadLockWeather').mockResolvedValue(null)
    try {
      renderPage(undefined, true)
      await userEvent.click(screen.getByRole('button', { name: /Show local weather/ }))
      await userEvent.click(screen.getByRole('button', { name: 'Enable weather' }))

      expect(await screen.findByText('Weather unavailable')).toBeVisible()
      expect(await screen.findByText('First Company')).toBeVisible()
      expect(screen.getByRole('button', { name: /Hide local weather/ })).toBeVisible()
    } finally {
      loadWeather.mockRestore()
    }
  })

  it('removes unavailable entries before packing and from the add catalog', async () => {
    state.denied.add('books.view')
    state.denied.add('leaves.view')
    state.denied.add(ARMORY_VIEW_CAP)
    state.received = []
    renderPage()
    await customize()
    expect(boardIds()).toEqual(['ledger', 'workspace', 'expiring_soon'])
    const panel = screen.getByRole('complementary', { name: 'Add widgets' })
    expect(within(panel).queryByText('My documents')).not.toBeInTheDocument()
    expect(within(panel).queryByText('Needs your signature')).not.toBeInTheDocument()
    expect(within(panel).queryByText('On leave today')).not.toBeInTheDocument()
    expect(within(panel).getByText('Open violations')).toBeInTheDocument()
  })
  it('does not mount, offer or fetch Armory exceptions without view access', async () => {
    state.denied.add(ARMORY_VIEW_CAP)
    renderPage()
    await customize()

    expect(boardIds()).not.toContain('armory_exceptions')
    const panel = screen.getByRole('complementary', { name: 'Add widgets' })
    expect(within(panel).queryByText('Armory exceptions')).not.toBeInTheDocument()
    expect(within(panel).queryByRole('region', { name: 'Armory' })).not.toBeInTheDocument()
    expect(mockedApi.getArmorySummary).not.toHaveBeenCalled()
  })

  it('offers Armory exceptions under the Armory source on an older layout with view access', async () => {
    let resolveSaved!: (layout: DashboardLayout) => void
    mockedApi.getDashboardLayout.mockReturnValue(new Promise((resolve) => { resolveSaved = resolve }))
    renderPage()
    await waitFor(() => expect(mockedApi.getDashboardLayout).toHaveBeenCalledTimes(1))
    expect(boardIds()).not.toContain('armory_exceptions')
    expect(mockedApi.getArmorySummary).not.toHaveBeenCalled()
    await act(async () => {
      resolveSaved({
        ...DEFAULT_LAYOUT,
        widgets: DEFAULT_LAYOUT.widgets.filter(({ id }) => id !== 'armory_exceptions'),
      })
    })
    await customize()

    const panel = screen.getByRole('complementary', { name: 'Add widgets' })
    const source = within(panel).getByRole('region', { name: 'Armory' })
    expect(boardIds()).not.toContain('armory_exceptions')
    expect(mockedApi.getArmorySummary).not.toHaveBeenCalled()
    await userEvent.click(within(source).getByRole('button', { name: 'Add Armory exceptions' }))
    expect(boardIds()).toContain('armory_exceptions')
    await waitFor(() => expect(mockedApi.getArmorySummary).toHaveBeenCalledWith(undefined))
  })
  it('shows the localised name visibly in every edited widget header', async () => {
    renderPage()
    await customize()
    for (const id of boardIds()) {
      expect(within(widget(id)).getByRole('heading', { name: i18n.t(widgetRegistry[id as keyof typeof widgetRegistry].titleKey) })).toBeVisible()
    }
  })
  it('edits width, size, order and visibility in place, retaining focus after moves', async () => {
    mockedApi.getDashboardLayout.mockResolvedValue(DEFAULT_LAYOUT)
    renderPage()
    await customize()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    const trigger = within(widget('pending')).getByRole('button', { name: 'Edit widget: My documents' })
    await openWidgetMenu('pending')
    await userEvent.click(screen.getByRole('menuitem', { name: 'Move My documents earlier' }))
    expect(boardIds()[0]).toBe('pending')
    expect(trigger).toHaveFocus()
    await openWidgetMenu('pending')
    expect(screen.getByRole('menuitem', { name: 'Move My documents earlier' })).toHaveAttribute('aria-disabled', 'true')
    await userEvent.click(screen.getByRole('menuitemradio', { name: /^Large · .?2×2.?$/ }))
    fireEvent.click(screen.getByRole('radio', { name: 'Wide' }))
    expect(screen.getByTestId('widget-grid')).toHaveAttribute('data-columns', '6')
    fireEvent.click(within(widget('drafts')).getByRole('button', { name: 'Remove My drafts' }))
    expect(boardIds()).not.toContain('drafts')
    fireEvent.click(screen.getByRole('button', { name: 'Add Open violations' }))
    expect(boardIds().at(-1)).toBe('violations')
    fireEvent.click(screen.getByRole('button', { name: 'Save layout' }))
    await waitFor(() => expect(mockedApi.updateDashboardLayout).toHaveBeenCalledTimes(1))
    const saved = mockedApi.updateDashboardLayout.mock.calls[0]![0]
    expect(saved.canvas_width).toBe('wide')
    expect(saved.widgets?.[0]).toMatchObject({ id: 'pending', size: 'L' })
    expect(saved.widgets?.find((item) => item.id === 'drafts')?.visible).toBe(false)
    expect(saved.widgets?.at(-1)).toMatchObject({ id: 'violations', visible: true, size: 'S' })
    expect(saved.widgets?.every((item) => !('zone' in item))).toBe(true)
    await waitFor(() => expect(screen.queryByRole('complementary')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Customize' })).toHaveFocus()
  })
  it('moves keyboard focus to the removed widget Add button', async () => {
    const user = userEvent.setup()
    renderPage()
    await customize()
    const remove = within(widget('drafts')).getByRole('button', { name: 'Remove My drafts' })
    remove.focus()
    await user.keyboard('{Enter}')
    expect(boardIds()).not.toContain('drafts')
    const add = screen.getByRole('button', { name: 'Add My drafts' })
    expect(add).toBeEnabled()
    expect(add).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(boardIds()).toContain('drafts')
  })
  it('falls back to Save when the removed widget is no longer available', async () => {
    const user = userEvent.setup()
    renderPage()
    await customize()
    within(widget('drafts')).getByRole('button', { name: 'Remove My drafts' }).focus()
    state.denied.add('books.view')
    await user.keyboard('{Enter}')
    expect(screen.queryByRole('button', { name: 'Add My drafts' })).not.toBeInTheDocument()
    const save = screen.getByRole('button', { name: 'Save layout' })
    expect(save).toBeEnabled()
    expect(save).toHaveFocus()
  })
  it('supports menu keyboard selection and native drag-handle moves', async () => {
    const user = userEvent.setup()
    renderPage()
    await customize()
    within(widget('pending')).getByRole('button', { name: 'Edit widget: My documents' }).focus()
    await user.keyboard('{Enter}{Home}{Enter}')
    await openWidgetMenu('pending')
    expect(screen.getByRole('menuitemradio', { name: /^Small · .?1×1.?$/ })).toHaveAttribute('aria-checked', 'true')
    await user.keyboard('{Escape}')
    const dataTransfer = { getData: () => 'drafts', setData: vi.fn(), types: ['text/plain'], effectAllowed: '' }
    fireEvent.dragStart(within(widget('drafts')).getByRole('button', { name: 'Drag My drafts to move it' }), { dataTransfer })
    expect(dataTransfer.setData).toHaveBeenCalledWith('text/plain', 'drafts')
    fireEvent.dragOver(widget('pending'), { dataTransfer })
    fireEvent.drop(widget('pending'), { dataTransfer })
    expect(boardIds().indexOf('drafts')).toBeLessThan(boardIds().indexOf('pending'))
    expect(within(widget('drafts')).getByRole('button', { name: 'Drag My drafts to move it' })).toHaveFocus()
  })
  it('cancels all draft changes, including tile edits, without writing', async () => {
    renderPage()
    await customize()
    fireEvent.click(screen.getByRole('radio', { name: 'Wide' }))
    await openWidgetMenu('quick_actions')
    await userEvent.click(screen.getByRole('menuitem', { name: 'Edit tiles' }))
    const dialog = screen.getByRole('dialog')
    fireEvent.click(within(dialog).getByRole('switch', { name: 'Hide General Book' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect(mockedApi.updateDashboardLayout).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.getByTestId('widget-grid')).toHaveAttribute('data-columns', '4')
    expect(mockedApi.updateDashboardLayout).not.toHaveBeenCalled()
    await customize()
    fireEvent.click(screen.getByRole('button', { name: 'Save layout' }))
    await waitFor(() => expect(mockedApi.updateDashboardLayout).toHaveBeenCalledTimes(1))
    expect(mockedApi.updateDashboardLayout.mock.calls[0]![0].quick_actions).toEqual(DEFAULT_LAYOUT.quick_actions)
  })
  it('resets both the board and width, and leaves failures editable', async () => {
    mockedApi.getDashboardLayout.mockResolvedValue({ ...DEFAULT_LAYOUT, canvas_width: 'wide', widgets: DEFAULT_LAYOUT.widgets.map((item) => ({ ...item, visible: false })) })
    mockedApi.updateDashboardLayout.mockRejectedValue(new Error('Save failed'))
    renderPage()
    await customize()
    expect(boardIds()).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
    expect(boardIds()).toEqual([
      'quick_actions', 'waiting_approvals', 'pending', 'sent_approvals', 'inbox', 'ledger', 'drafts', 'violation_months',
      'workspace', 'on_leave_today', 'upcoming_leave', 'expiring_soon', 'armory_exceptions',
    ])
    expect(screen.getByTestId('widget-grid')).toHaveAttribute('data-columns', '4')
    fireEvent.click(screen.getByRole('button', { name: 'Save layout' }))
    await waitFor(() => expect(mockedApi.updateDashboardLayout).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save layout' })).toBeEnabled())
    expect(screen.getByRole('complementary')).toBeInTheDocument()
  })
  it('does not carry a private draft or cached layout across user changes', async () => {
    const privateLayout = { ...DEFAULT_LAYOUT, canvas_width: 'wide' as const }
    mockedApi.getDashboardLayout.mockImplementation(async () => state.user?.id === 1 ? privateLayout : null)
    const { queryClient, rerender } = renderPage()
    await customize()
    fireEvent.click(within(widget('pending')).getByRole('button', { name: 'Remove My documents' }))
    state.user = { id: 2 }
    rerender(<QueryClientProvider client={queryClient}><MemoryRouter><DashboardPage onNavigate={vi.fn()} /></MemoryRouter></QueryClientProvider>)
    await waitFor(() => expect(mockedApi.getDashboardLayout).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(boardIds()).toContain('pending'))
    expect(screen.getByTestId('widget-grid')).toHaveAttribute('data-columns', '4')
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument()
    expect(mockedApi.updateDashboardLayout).not.toHaveBeenCalled()
  })
})
