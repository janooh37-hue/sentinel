import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { siteToday } from '@/components/employees/useAttendanceAttention'
import { computeEndDate } from '@/lib/leaveDateMath'
import i18n from 'i18next'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { api, ApiError, request, type BookRead, type DashboardSummary } from '@/lib/api'
import { FRIDAY_DUTY_MANAGE_CAP } from '@/lib/fridayDutyAccess'
import type { FridayOverview } from '@/lib/fridayOverview'
import { DEFAULT_LAYOUT } from '@/lib/dashboardLayout'
import type * as WeatherModule from '@/lib/lockWeather'
import { useApprovalSummary } from '@/lib/useApprovalSummary'
import ar from '@/locales/ar.json'
import { DashboardPage } from './DashboardPage'

const capabilityState = vi.hoisted(() => ({ allowed: new Set<string>() }))
const sessionState = vi.hoisted(() => ({ scoped_role: null as 'fleet_reporter' | 'inmate_reporter' | null }))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({
    has: (capability: string) => capabilityState.allowed.has(capability),
  }),
}))
vi.mock('@/lib/authContext', () => ({ useAuth: () => ({ user: { id: 1, scoped_role: sessionState.scoped_role } }) }))
vi.mock('@/lib/useIdentity', () => ({ useIdentity: () => ({ identity: null }) }))
vi.mock('@/lib/lockWeather', async (importOriginal) => ({
  ...await importOriginal<typeof WeatherModule>(),
  loadLockWeather: async () => ({
    location: 'Fujairah', temperatureC: 27, highC: 31, lowC: 23, humidity: 50, weatherCode: 0, isDay: true,
  }),
}))
vi.mock('@/lib/useApprovalSummary', () => ({ useApprovalSummary: vi.fn(() => ({ data: undefined })) }))
vi.mock('@/lib/api', () => ({
  ApiError: class ApiError extends Error {
    status: number
    constructor(status: number, _code: string, message: string) {
      super(message)
      this.status = status
    }
  },
  request: vi.fn(),
  api: {
    getDashboardSummary: vi.fn(), getDashboardLayout: vi.fn(), getWorkforceAccess: vi.fn(),
    listBooks: vi.fn(), getBookFacets: vi.fn(),
  },
}))
vi.mock('@/pages/books/RecordDeleteProvider', () => ({ useRecordDelete: () => ({ pendingIds: new Set<number>() }) }))
vi.mock('@/components/dashboard/WidgetEditDialog', () => ({ WidgetEditDialog: () => null }))
vi.mock('@/pages/dashboard/widgets/WorkforceCoverageSheet', () => ({ WorkforceCoverageSheet: () => null }))
vi.mock('@/components/refresh/PullToRefresh', () => ({ PullToRefresh: ({ children }: { children: React.ReactNode }) => children }))
vi.mock('@/components/refresh/RefreshButton', () => ({ RefreshButton: () => null }))

const readerCaps = ['employees.view', 'leaves.view', 'violations.view', 'ledger.view', 'books.view']
const visibleWidgets: Record<string, true> = {
  workspace: true,
  violations: true,
  ledger: true,
  on_leave_today: true,
  upcoming_leave: true,
}

function summary(): DashboardSummary {
  return {
    totals: {
      sites: [
        { site: 'al_wathba_2', our_staff: 9, on_leave_today: 1, present_today: 8 },
        { site: 'al_wathba_1', our_staff: 1, on_leave_today: 0, present_today: 1 },
      ],
      employees_active: 12,
      our_staff: 10,
      loaned: 2,
      on_leave_today: 3,
      present_today: 7,
      forms_this_month: 4,
      open_violations_count: 6,
      book_draft_count: 1,
    },
    on_leave_today: [{
      leave_id: 1,
      employee_id: 'G-1',
      employee_name_en: 'Aisha Noor',
      employee_name_ar: 'عائشة نور',
      leave_type: 'annual',
      start_date: '2026-10-20',
      end_date: '2026-10-23',
    }],
    upcoming_leave_ends: [{
      leave_id: 1,
      employee_id: 'G-1',
      employee_name_en: 'Aisha Noor',
      employee_name_ar: 'عائشة نور',
      leave_type: 'annual',
      start_date: '2026-10-20',
      end_date: '2026-10-23',
      days_remaining: 0,
    }],
    my_records: { month: '2026-10', from_date: '2026-10-01', to_date: '2026-10-31', approved: 4, pending: 0, awaiting_scan: 0, returned: 0, rejected: 0, not_submitted: 0, drafts: 1, latest_approved: [] },
    unread_mail: { count: 2, latest: [] },
    open_violations: { count: 6, latest: [] },
    email_sync: { enabled: false, last_synced_at: null, interval_minutes: 0, incoming_today: 0 },
  }
}

const DEFAULT_WIDGETS = DEFAULT_LAYOUT.widgets ?? []

function renderPage(
  data = summary(),
  widgets = DEFAULT_WIDGETS.map((widget) => ({ ...widget, visible: Boolean(visibleWidgets[widget.id]) })),
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } }),
) {
  client.setQueryData(['dashboard'], data)
  client.setQueryData(['dashboard-layout', 1], {
    ...DEFAULT_LAYOUT,
    widgets,
  })
  vi.mocked(api.getDashboardSummary).mockResolvedValue(data)
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <DashboardPage onNavigate={vi.fn()} />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

afterEach(async () => {
  cleanup()
  sessionState.scoped_role = null
  document.documentElement.removeAttribute('dir')
  await i18n.changeLanguage('en')
})

describe.each(['en', 'ar'])('Dashboard permissions (%s)', (language) => {
  beforeEach(async () => {
    vi.clearAllMocks()
    capabilityState.allowed = new Set(readerCaps)
    i18n.addResourceBundle('ar', 'translation', ar, true, true)
    await i18n.changeLanguage(language)
    document.documentElement.dir = language === 'ar' ? 'rtl' : 'ltr'
  })

  it.each([false, true])('shows the Thursday reminder only with Friday duty management (granted=%s)', async (granted) => {
    // Still Wednesday in UTC, already Thursday at the site.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-16T20:05:00Z'))
    try {
      const friday = '2026-12-18'
      if (granted) capabilityState.allowed.add(FRIDAY_DUTY_MANAGE_CAP)
      vi.mocked(request).mockResolvedValue({
        today: '2026-12-17',
        upcoming: friday,
        weeks: [{
          day: friday, group: 'B', state: 'proposal', revision: 0,
          working: 4, annual: 1, holiday: false, recording: false, saved_by: null, saved_at: null,
        }],
        assignments: [],
      } satisfies FridayOverview)
      renderPage()
      const name = new RegExp(i18n.t('fridayContext.reminder'))
      if (granted) {
        expect(await screen.findByRole('link', { name })).toHaveAttribute('href', `/friday-duty?day=${friday}`)
      } else {
        expect(screen.queryByRole('link', { name })).not.toBeInTheDocument()
        expect(request).not.toHaveBeenCalled()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('counts approved records, not distinct staff, and links full names to leave ending today', () => {
    const data = summary()
    const second = { ...data.upcoming_leave_ends[0]!, leave_id: 2, employee_name_en: 'Aisha Ali Noor', employee_name_ar: 'عائشة علي نور' }
    data.upcoming_leave_ends.push(second)
    data.on_leave_today.push(second)
    renderPage(data)
    for (const id of ['violations', 'ledger', 'workspace', 'on_leave_today', 'upcoming_leave']) {
      expect(screen.getByRole('region', { name: i18n.t(`dashboard.widgets.${id}.title`) })).toBeInTheDocument()
    }
    const today = siteToday()
    const events = screen.getByText(i18n.t('dashboard.hero.endingToday')).closest('a')!
    expect(events).toHaveAttribute('href', `/leaves?status=Approved&end_from=${today}&end_to=${today}`)
    expect(events).toHaveAccessibleName(language === 'ar' ? /2 عائشة نور، عائشة علي نور/ : /2 Aisha Noor, Aisha Ali Noor/)
    const records = screen.getByText(i18n.t('dashboard.hero.approvedToday')).closest('a')
    expect(records).toHaveTextContent('2')
    expect(records).toHaveAttribute('href', `/leaves?status=Approved&on=${today}`)
  })

  it('hides violations when violations.view is denied', () => {
    capabilityState.allowed.delete('violations.view')
    renderPage()
    expect(screen.queryByRole('region', { name: i18n.t('dashboard.widgets.violations.title') })).not.toBeInTheDocument()
    expect(screen.getByText(i18n.t('dashboard.widgets.workspace.title'))).toBeInTheDocument()
  })

  it('hides leave sections, hero names and mobile leave chip when leaves.view is denied', () => {
    capabilityState.allowed.delete('leaves.view')
    renderPage()
    expect(screen.queryByRole('region', { name: i18n.t('dashboard.widgets.on_leave_today.title') })).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: i18n.t('dashboard.widgets.upcoming_leave.title') })).not.toBeInTheDocument()
    expect(screen.queryByText(language === 'ar' ? 'عائشة نور' : 'Aisha Noor')).not.toBeInTheDocument()
    expect(screen.queryByText(i18n.t('dashboard.hero.endingToday'))).not.toBeInTheDocument()
    expect(screen.queryByText(i18n.t('dashboard.hero.approvedToday'))).not.toBeInTheDocument()
    expect(screen.queryByText(i18n.t('dashboard.widgets.workspace.onSite'))).not.toBeInTheDocument()
    expect(screen.queryByText(i18n.t('dashboard.widgets.workspace.onLeave'))).not.toBeInTheDocument()
  })

  it('hides ledger metric and recent correspondence when ledger.view is denied', () => {
    capabilityState.allowed.delete('ledger.view')
    renderPage()
    expect(screen.queryByRole('region', { name: i18n.t('dashboard.widgets.ledger.title') })).not.toBeInTheDocument()
  })

  it('hides workspace when employees.view is denied', () => {
    capabilityState.allowed.delete('employees.view')
    renderPage()
    expect(screen.queryByText(i18n.t('dashboard.widgets.workspace.title'))).not.toBeInTheDocument()
    expect(screen.getByRole('region', { name: i18n.t('dashboard.widgets.on_leave_today.title') })).toBeInTheDocument()
  })

  it('renders unavailable roster counts as em dashes, not zero or attendance claims', () => {
    const data = summary()
    data.totals.on_leave_today = null
    data.totals.present_today = null
    for (const site of data.totals.sites) { site.on_leave_today = null; site.present_today = null }
    data.on_leave_today = []
    data.upcoming_leave_ends = []
    renderPage(data)
    const workspace = screen.getByRole('region', { name: i18n.t('dashboard.widgets.workspace.title') })
    expect(within(workspace).getAllByText('—')).toHaveLength(4)
    expect(within(workspace).queryByText('0')).not.toBeInTheDocument()
    expect(within(workspace).getAllByText(language === 'ar' ? 'غير متاح' : 'Not available')).toHaveLength(4)
    expect(within(workspace).getAllByText('—').every((node) => node.getAttribute('aria-hidden') === 'true')).toBe(true)
    expect(screen.queryByText(i18n.t('dashboard.hero.approvedToday'))).not.toBeInTheDocument()
  })

  it('links zero leave records and upcoming ends without claiming attendance or requiring employee access', () => {
    capabilityState.allowed.delete('employees.view')
    const data = summary()
    data.totals.present_today = null
    data.totals.on_leave_today = 0
    data.on_leave_today = []
    data.upcoming_leave_ends[0]!.days_remaining = 1
    renderPage(data)
    const today = siteToday()
    expect(screen.getByText(i18n.t('dashboard.hero.approvedToday')).closest('a')).toHaveTextContent('0')
    expect(screen.getByText(i18n.t('dashboard.hero.endingSoon')).closest('a')).toHaveAttribute('href', `/leaves?status=Approved&end_from=${today}&end_to=${computeEndDate(today, 8)}`)
    expect(screen.queryByText(/All present|on site|الجميع حاضر|في الموقع/i)).not.toBeInTheDocument()
  })

  it.each([[503, true], [403, false]])('when leave refresh fails with %i, keeps the last counts: %s', async (status, kept) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
    renderPage(summary(), DEFAULT_WIDGETS.map((item) => ({ ...item, visible: false })), client)
    expect(screen.getByText(i18n.t('dashboard.hero.endingToday'))).toBeVisible()
    vi.mocked(api.getDashboardSummary).mockRejectedValueOnce(new ApiError(status, 'FAILED', 'failed'))
    await act(() => client.invalidateQueries({ queryKey: ['dashboard'] }))
    expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t(kept ? 'common.refreshFailed' : 'dashboard.hero.leaveError'))
    expect(screen.queryAllByText(i18n.t('dashboard.hero.approvedToday'))).toHaveLength(kept ? 1 : 0)
    expect(screen.queryAllByText(language === 'ar' ? 'عائشة نور' : 'Aisha Noor').length > 0).toBe(kept)
  })

  it('packs the sole authorized card without a denied workspace placeholder', () => {
    capabilityState.allowed.delete('employees.view')
    const widgets = DEFAULT_WIDGETS.map((widget) => ({
      ...widget, visible: widget.id === 'workspace' || widget.id === 'pending',
    }))
    renderPage(summary(), widgets)
    expect(screen.getByTestId('widget-grid').querySelectorAll('[data-widget-id]')).toHaveLength(1)
    expect(screen.getByRole('article', { name: i18n.t('dashboard.widgets.pending.title') })).toBeInTheDocument()
  })

  it('packs no placeholders when every configured card is denied', () => {
    capabilityState.allowed = new Set()
    const widgets = DEFAULT_WIDGETS.map((widget) => ({
      ...widget,
      visible: ['workspace', 'violations', 'ledger'].includes(widget.id),
    }))
    renderPage(summary(), widgets)
    expect(screen.getByTestId('widget-grid').querySelectorAll('[data-widget-id]')).toHaveLength(0)
  })
})

const PAPER: BookRead = {
  id: 50, ref_number: 'HR-0050', category_id: null, subject: 'My pending paper', direction: 'outgoing',
  stamp_style: null, created_at: '2026-10-20T08:00:00', deleted_at: null, priority: 'Normal',
  approval_state: 'pending', access_scope: 'full', confidentiality: 'general', can_write: false, can_author: false,
  can_send: false, can_change_confidentiality: false, can_sign: false, can_review: false,
  can_forward_to_branch: false, can_rebuild_vehicle_letter: false, is_draft: false, doc_manager_has_signature: false, is_word_book: false,
  included_papers_revision: 0, included_papers_fixed_page_count: 0, included_papers_total_page_count: 0,
  current_template_id: null, service_id: 'General Book',
}

describe('Scoped reporter home', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionState.scoped_role = 'fleet_reporter'
    capabilityState.allowed = new Set(['books.view', 'documents.generate', 'vehicles.view'])
    vi.mocked(api.getBookFacets).mockResolvedValue({
      total: 6, states: { none: 2, returned: 1, rejected: 3 }, services: [],
    })
    vi.mocked(api.listBooks).mockImplementation(async (params) => ({
      items: [{
        ...PAPER,
        id: params?.approval_state === 'approved' ? 51 : 50,
        approval_state: params?.approval_state === 'approved' ? 'approved' : 'pending',
        subject: params?.created_by_me
          ? `My ${params.approval_state} paper`
          : 'Another reporter’s vehicle letter',
      }],
      total: 1, limit: params?.limit ?? 4, offset: params?.offset ?? 0,
    }))
  })

  it.each(['en', 'ar'])('shows own papers and own status counts without dashboard requests (%s)', async (language) => {
    await i18n.changeLanguage(language)
    document.documentElement.dir = language === 'ar' ? 'rtl' : 'ltr'
    renderPage()

    expect(screen.getByRole('heading', { level: 1, name: i18n.t('dashboard.fleetReporter.title') })).toBeVisible()
    expect(screen.getByText(i18n.t('dashboard.fleetReporter.eyebrow'))).toBeVisible()
    expect(await screen.findByText('27°')).toBeVisible()
    expect(screen.getByText(i18n.t('dashboard.fleetReporter.pendingHint'))).toBeVisible()
    expect(screen.getByRole('link', { name: i18n.t('dashboard.fleetReporter.newReport') })).toHaveAttribute('href', '/services')
    expect(screen.getByRole('link', { name: i18n.t('dashboard.inmateReporter.viewAll') })).toHaveAttribute('href', '/books?mine=1')
    expect(await screen.findByText('My pending paper')).toBeVisible()
    expect(await screen.findByText('My approved paper')).toBeVisible()
    expect(screen.queryByText('Another reporter’s vehicle letter')).not.toBeInTheDocument()
    expect(api.listBooks).toHaveBeenCalledWith({ approval_state: 'pending', limit: 4, offset: 0, created_by_me: true })
    expect(api.listBooks).toHaveBeenCalledWith({ approval_state: 'approved', limit: 4, offset: 0, created_by_me: true })
    expect(api.getBookFacets).toHaveBeenCalledExactlyOnceWith({ created_by_me: true })
    const drafts = await screen.findByRole('link', { name: new RegExp(`^${i18n.t('dashboard.inmateReporter.draft')}`) })
    expect(drafts).toHaveAttribute('href', '/books?status=draft&mine=1')
    await waitFor(() => expect(drafts).toHaveTextContent(/2$/))
    expect(api.getDashboardSummary).not.toHaveBeenCalled()
    expect(api.getDashboardLayout).not.toHaveBeenCalled()
    expect(api.getWorkforceAccess).not.toHaveBeenCalled()
    expect(useApprovalSummary).not.toHaveBeenCalled()
  })

  it('preserves the inmate home wording and original list/facet requests', async () => {
    sessionState.scoped_role = 'inmate_reporter'
    renderPage()
    expect(screen.getByRole('heading', { level: 1, name: i18n.t('dashboard.inmateReporter.title') })).toBeVisible()
    expect(screen.getByRole('link', { name: i18n.t('dashboard.inmateReporter.newReport') })).toHaveAttribute('href', '/services')
    expect(screen.getByRole('link', { name: i18n.t('dashboard.inmateReporter.viewAll') })).toHaveAttribute('href', '/books')
    await waitFor(() => expect(api.listBooks).toHaveBeenCalledTimes(2))
    expect(api.listBooks).toHaveBeenCalledWith({ approval_state: 'pending', limit: 4, offset: 0 })
    expect(api.listBooks).toHaveBeenCalledWith({ approval_state: 'approved', limit: 4, offset: 0 })
    expect(api.getBookFacets).toHaveBeenCalledExactlyOnceWith()
    expect(api.getDashboardSummary).not.toHaveBeenCalled()
    expect(api.getDashboardLayout).not.toHaveBeenCalled()
  })

  it('keeps keyboard focus on both paging controls and requests only the fleet reporter’s own papers', async () => {
    const user = userEvent.setup()
    vi.mocked(api.listBooks).mockImplementation(async (params) => ({
      items: [{ ...PAPER, subject: params?.offset ? 'Last paper' : 'First paper' }],
      total: 5, limit: 4, offset: params?.offset ?? 0,
    }))
    renderPage()
    await screen.findAllByText(PAPER.ref_number)
    const section = screen.getByRole('heading', { name: i18n.t('dashboard.fleetReporter.pending') }).closest('section')
    if (!section) throw new Error('Pending papers section missing')
    const next = within(section).getByRole('button', { name: i18n.t('dashboard.inmateReporter.next') })
    const previous = within(section).getByRole('button', { name: i18n.t('dashboard.inmateReporter.previous') })
    next.focus()
    await user.keyboard('{Enter}')
    expect(await within(section).findByText('Last paper')).toBeVisible()
    expect(api.listBooks).toHaveBeenCalledWith({ approval_state: 'pending', limit: 4, offset: 4, created_by_me: true })
    expect(next).toHaveFocus()
    expect(next).toHaveAttribute('aria-disabled', 'true')
    await user.keyboard('{Enter}')
    expect(api.listBooks).toHaveBeenCalledTimes(3)
    previous.focus()
    await user.keyboard('{Enter}')
    expect(await within(section).findByText('First paper')).toBeVisible()
    expect(previous).toHaveFocus()
    expect(previous).toHaveAttribute('aria-disabled', 'true')
  })

  it('uses the fleet untitled-paper fallback', async () => {
    vi.mocked(api.listBooks).mockResolvedValue({ items: [{ ...PAPER, subject: null }], total: 1, limit: 4, offset: 0 })
    renderPage()
    await waitFor(() => expect(screen.getAllByText(i18n.t('dashboard.fleetReporter.untitled'))).toHaveLength(2))
  })

  it('hides record surfaces and starts no book queries without books.view', () => {
    capabilityState.allowed.delete('books.view')
    renderPage()
    expect(screen.queryByRole('heading', { name: i18n.t('dashboard.fleetReporter.yourReports') })).not.toBeInTheDocument()
    expect(api.listBooks).not.toHaveBeenCalled()
    expect(api.getBookFacets).not.toHaveBeenCalled()
  })

  it('hides New paper without documents.generate', () => {
    capabilityState.allowed.delete('documents.generate')
    renderPage()
    expect(screen.queryByRole('link', { name: i18n.t('dashboard.fleetReporter.newReport') })).not.toBeInTheDocument()
  })
})
