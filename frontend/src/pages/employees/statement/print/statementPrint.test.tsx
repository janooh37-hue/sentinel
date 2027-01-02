import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError, type SessionUser } from '@/lib/api'
import { AuthContext } from '@/lib/authContext'
import ar from '@/locales/ar.json'

const { getEmployeeDetail, getActivityStatement, createStatementPrint, getEmployeeAttendance, getFormPapers, denied } = vi.hoisted(() => ({
  getFormPapers: vi.fn(),
  getEmployeeDetail: vi.fn(),
  getActivityStatement: vi.fn(),
  createStatementPrint: vi.fn(),
  getEmployeeAttendance: vi.fn(),
  denied: new Set<string>(),
}))

vi.mock('@/lib/api', async (orig) => {
  const real = await orig<typeof import('@/lib/api')>()
  return {
    ...real,
    api: { ...real.api, getEmployeeDetail, getActivityStatement, createStatementPrint, getEmployeeAttendance, getFormPapers },
  }
})

vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ capabilities: new Set<string>(), isLoading: false, has: (cap: string) => !denied.has(cap) }),
}))

vi.mock('@/components/employees/useAttendanceAttention', () => ({ siteToday: () => '2026-10-27' }))

import { activityStatementQueryKey } from '../activityStatementQuery'
import { ACTIVITY_STATEMENT_QUERY } from '../statementModel'
import { DUTY_COVER_READ_CAPS } from '@/lib/dutyCover'
import { ActivityPrintPage } from './ActivityPrintPage'
import { AttendancePrintPage } from './AttendancePrintPage'

const EMPLOYEE = {
  id: 'G3190',
  name_en: 'Ahmed Mansour',
  name_ar: 'أحمد منصور',
  position: 'Security Guard',
  position_ar: 'حارس أمن',
  department: 'Operations',
  duty_unit: 'Al Wathba Site',
  duty_post: 'Main Gate',
  doj: '2019-03-14',
}

function item(kind: string, sourceId: number, extra: Record<string, unknown> = {}) {
  return {
    kind,
    source_id: sourceId,
    occurred_at: '2026-09-12T00:00:00',
    date_only: true,
    actor_name: 'Mariam Al Kaabi',
    actor_employee_id: 'G4602',
    reference: null,
    linked_documents: [],
    ...extra,
  }
}

const ITEMS = [
  item('leave', 1, { leave_type: 'Annual', start_date: '2026-09-01', end_date: '2026-09-28', days: 28, leave_status: 'Approved' }),
  item('violation', 2, { violation_type: 'Late arrival', action_taken: 'Written warning', deduction_days: 1 }),
  item('document', 3, { template_name_en: 'Salary certificate', template_name_ar: 'شهادة راتب', reference: 'HR/77' }),
  item('ledger', 4, { subject: 'Transfer request', direction: 'incoming', counterparty: 'Employee' }),
]

const COVER = item('duty_cover', 90, {
  occurred_at: '2026-09-12T11:00:00+04:00',
  date_only: false,
  duty_cover: {
    event_kind: 'extended', home_post: 'Home gate', to_unit: 'Restricted receiving post',
    starts_at: '2026-09-12T04:00:00Z', effective_at: '2026-09-12T08:00:00Z',
    old_ends_at: '2026-09-12T08:00:00Z', new_ends_at: '2026-09-12T10:00:00Z',
  },
})
const withCovers = {
  employee_id: 'G3190', from_date: '2026-01-01', to_date: '2026-10-27',
  items: [COVER, ...ITEMS], truncated: false,
}

function LocationProbe() {
  const location = useLocation()
  return <output data-testid="location">{location.search}</output>
}

function authFor(userId: number) {
  const user = { id: userId } as SessionUser
  return {
    user,
    status: 'authed' as const,
    login: async () => user,
    logout: async () => {},
    refetch: async () => {},
    setUser: async () => {},
  }
}

function pageTree(path: string, client: QueryClient, userId: number) {
  return (
    <QueryClientProvider client={client}>
      <AuthContext.Provider value={authFor(userId)}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/employees/:id/activity/print" element={<ActivityPrintPage />} />
            <Route path="/employees/:id/attendance/print" element={<AttendancePrintPage />} />
          </Routes>
          <LocationProbe />
        </MemoryRouter>
      </AuthContext.Provider>
    </QueryClientProvider>
  )
}

function renderAt(path: string, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  const view = render(pageTree(path, client, 7))
  return { ...view, switchUser: (id: number) => view.rerender(pageTree(path, client, id)) }
}

const sheet = (): HTMLElement => document.querySelector('table.statement-sheet') as HTMLElement

beforeAll(() => {
  i18n.addResourceBundle('ar', 'translation', ar, true, true)
})

beforeEach(() => {
  getFormPapers.mockReset().mockResolvedValue({ protect_only: false, forms: {} })
  getEmployeeDetail.mockReset()
  getEmployeeDetail.mockResolvedValue({ employee: EMPLOYEE })
  getActivityStatement.mockReset()
  getActivityStatement.mockResolvedValue({ employee_id: 'G3190', from_date: '2026-01-01', to_date: '2026-10-27', items: ITEMS, truncated: false })
  getEmployeeAttendance.mockImplementation((_id: string, params: { from_date: string; to_date: string }) =>
    Promise.resolve({ employee_id: 'G3190', from_date: params.from_date, to_date: params.to_date, days: [] }),
  )
  vi.spyOn(window, 'print').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.clearAllMocks()
  denied.clear()
  vi.restoreAllMocks()
})

it.each(['activity', 'attendance'])('moves focus to the %s preview and back to its options', async (kind) => {
  const user = userEvent.setup()
  renderAt(`/employees/G3190/${kind}/print?lang=en`)
  const preview = screen.getByRole('region', { name: 'Preview of the printed statement' })
  const jump = screen.getByRole('button', { name: 'Go to preview' })

  await user.click(jump)
  expect(preview).toHaveFocus()
  await user.click(within(preview).getByRole('button', { name: 'Back to print settings' }))
  expect(jump).toHaveFocus()
})

it.each([
  ['activity', 'en', 'ar', 'Female Staff / Main Gate'],
  ['activity', 'ar', 'en', 'العنصر النسائي / Main Gate'],
  ['attendance', 'en', 'ar', 'Female Staff / Main Gate'],
  ['attendance', 'ar', 'en', 'العنصر النسائي / Main Gate'],
])('names the female staff unit on the %s paper in %s, on a screen in %s', async (kind, paper, screenLanguage, placement) => {
  await act(() => i18n.changeLanguage(screenLanguage))
  try {
    getEmployeeDetail.mockResolvedValue({ employee: { ...EMPLOYEE, duty_unit: 'العنصر النسائي' } })
    renderAt(`/employees/G3190/${kind}/print?lang=${paper}`)
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    expect(within(sheet()).getByTestId('statement-identity')).toHaveTextContent(placement)
  } finally {
    await act(() => i18n.changeLanguage('en'))
  }
})

describe('activity print setup', () => {
  it('names the female staff unit in the placement and temporary duty sections', async () => {
    const unit = 'العنصر النسائي'
    getActivityStatement.mockResolvedValue({
      ...withCovers,
      items: [
        item('duty_location', 11, {
          event_type: 'transfer', from_unit: unit, to_unit: 'Operations', from_site: 'al_wathba_2', to_site: 'al_wathba_1',
        }),
        item('duty_location', 14, {
          event_type: 'service_end', from_unit: 'Third company', from_site: 'al_wathba_2', to_site: 'al_wathba_1',
        }),
        item('duty_location', 13, {
          event_type: 'initial_placement', to_unit: 'First company', from_site: 'al_wathba_2', to_site: 'al_wathba_1',
        }),
        item('duty_cover', 12, {
          duty_cover: {
            event_kind: 'finished', home_unit: unit, to_unit: 'Operations', starts_at: '2026-09-12T04:00:00Z',
            effective_at: '2026-09-12T08:00:00Z', new_ends_at: '2026-09-12T08:00:00Z',
          },
        }),
      ],
    })
    renderAt('/employees/G3190/activity/print?period=year&lang=en&cats=placement,duty_cover')
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    for (const section of ['placement', 'duty_cover']) {
      expect(sheet().querySelector(`[data-section="${section}"]`)).toHaveTextContent('Female Staff')
    }
    expect(sheet().querySelector('[data-section="placement"]')).toHaveTextContent(/Al Wathba 2, Female Staff.*Al Wathba 1, Operations/)
    expect(sheet().querySelector('[data-section="placement"]')).toHaveTextContent(/Al Wathba 2.*Al Wathba 1, First company/)
    expect(sheet().querySelector('[data-section="placement"]')).toHaveTextContent(/Al Wathba 2, Third company to Al Wathba 1/i)
  })

  it('prints a distinct Arabic temporary duty section with recorded and automatic endings', async () => {
    const placement = {
      home_unit: 'North site', home_post: 'البوابة الأولى', to_unit: 'الموقع الثاني', to_post: 'البوابة الثانية',
      starts_at: '2026-09-11T04:00:00Z',
    }
    getActivityStatement.mockResolvedValue({
      employee_id: 'G3190', from_date: '2026-01-01', to_date: '2026-10-27', truncated: false,
      items: [
        item('duty_cover', 9, {
          occurred_at: '2026-09-10T17:30:00+04:00',
          date_only: false,
          duty_cover: {
            ...placement, event_kind: 'cancelled', effective_at: '2026-09-10T13:30:00Z',
            old_ends_at: '2026-09-11T14:00:00Z', new_ends_at: placement.starts_at,
          },
        }),
        item('duty_cover', -10, {
          occurred_at: '2026-09-12T01:15:00+04:00', date_only: false, actor_name: null, actor_employee_id: null,
          duty_cover: {
            ...placement, event_kind: 'finished', effective_at: '2026-09-11T21:15:00Z',
            new_ends_at: '2026-09-11T21:15:00Z',
          },
        }),
        item('duty_location', 11, { event_type: 'transfer', to_unit: 'Operations' }),
      ],
    })
    renderAt('/employees/G3190/activity/print?period=year&lang=ar&cats=duty_cover')
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    expect(sheet().querySelector('[data-section="placement"]')).toBeNull()
    const section = sheet().querySelector('[data-section="duty_cover"]') as HTMLElement
    const cancelled = within(section).getByRole('row', { name: /أُلغي التكليف/ })
    expect(within(cancelled).getByText('North site')).toBeInTheDocument()
    expect(within(cancelled).getByText('البوابة الأولى')).toBeInTheDocument()
    expect(cancelled).toHaveTextContent('البوابة الثانية')
    expect(cancelled).toHaveTextContent('G4602')
    expect(cancelled).toHaveTextContent(/النهاية المجدولة:.*18:00/)
    expect(cancelled).not.toHaveTextContent('النهاية الجديدة')
    expect(cancelled).toHaveTextContent('17:30')
    const effectiveLabel = i18n.getFixedT('ar')('employees.activity.dutyCover.effectiveAt')
    expect(within(cancelled).getByText(`${effectiveLabel}:`)).toHaveTextContent('17:30')
    const finished = within(section).getByRole('row', { name: /انتهى التكليف/ })
    expect(finished).toHaveTextContent('تلقائيًا')
    expect(finished).toHaveTextContent('01:15')
    expect(section).not.toHaveTextContent(/[٠-٩]/)
  })

  it.each([
    { rows: 'cover', canReadCover: true, cached: () => withCovers, fresh: () => ({ ...withCovers, items: ITEMS }) },
    {
      rows: 'absence', canReadCover: false,
      cached: () => ({ ...withCovers, items: [item('absence', 9, { note: 'Restricted receiving post' })], absences_withheld: false }),
      fresh: () => ({ ...withCovers, items: [], absences_withheld: true }),
    },
  ])('shows no $rows rows from cache before this visit has read them', async ({ canReadCover, cached, fresh }) => {
    if (!canReadCover) DUTY_COVER_READ_CAPS.forEach((cap) => denied.add(cap))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(activityStatementQueryKey(7, 'G3190', '2026-01-01', '2026-10-27', canReadCover, true), cached())
    const earlier = activityStatementQueryKey(7, 'G3190', '2025-01-01', '2025-12-31', canReadCover, true)
    client.setQueryData(earlier, cached())
    const request = deferred()
    getActivityStatement.mockReturnValueOnce(request.promise)
    renderAt('/employees/G3190/activity/print?period=year&lang=en&cats=duty_cover,absence,leave.annual', client)
    await waitFor(() => expect(getActivityStatement).toHaveBeenCalledTimes(1))
    expect(screen.queryByText('Restricted receiving post')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Print' })).toBeDisabled()
    request.resolve(fresh())
    await waitFor(() => expect(screen.getByRole('button', { name: 'Print' })).toBeEnabled())
    expect(sheet()).not.toHaveTextContent('Restricted receiving post')
    if (!canReadCover) expect(client.getQueryData(earlier)).toBeUndefined()
  })

  it('never authorizes a reopened print preview from a previous visit’s pending read', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } })
    const path = '/employees/G3190/activity/print?period=year&lang=en&cats=absence,document'
    const old = deferred()
    const fresh = deferred()
    getActivityStatement.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
    renderAt(path, client).unmount()
    renderAt(path, client)
    await act(async () => old.resolve({ ...withCovers, items: [item('absence', 9, { note: 'Private' })] }))
    expect(getActivityStatement).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('button', { name: 'Print' })).toBeDisabled()
    expect(sheet()).toBeNull()
    fresh.resolve({ ...withCovers, items: ITEMS, absences_withheld: true })
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    expect(sheet().querySelector('[data-section="absence"]')).toBeNull()
    expect(sheet()).not.toHaveTextContent('Private')
  })

  it('withdraws the paper during refresh and does not print a changed absence snapshot', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const original = { ...withCovers, items: [item('absence', 9, { note: 'Private' })], absences_withheld: false }
    const refresh = deferred()
    getActivityStatement.mockResolvedValueOnce(original).mockReturnValueOnce(refresh.promise)
      .mockResolvedValue({ ...original, items: [] })
    createStatementPrint.mockResolvedValue({ reference: 'G3190/1/12/4', printed_at: '2026-10-27T11:20:00' })
    renderAt('/employees/G3190/activity/print?lang=en&cats=absence', client)
    await waitFor(() => expect(sheet()).toHaveTextContent('Private'))
    void client.refetchQueries({ queryKey: [ACTIVITY_STATEMENT_QUERY] })
    await waitFor(() => expect(sheet()).toBeNull())
    expect(screen.getByRole('button', { name: 'Print' })).toBeDisabled()
    refresh.resolve(original)
    await waitFor(() => expect(sheet()).toHaveTextContent('Private'))
    await userEvent.click(screen.getByRole('button', { name: 'Print' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Review the current preview')
    expect(window.print).not.toHaveBeenCalled()
    expect(sheet()).not.toHaveTextContent('Private')
  })

  it('hides and evicts restricted paper rows after scope denial and recovers on the next read without clearing other caches', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(['unrelated-paper-cache'], { keep: true })
    client.setQueryData(activityStatementQueryKey(7, 'G3190', null, '2026-10-27', true, true), withCovers)
    const otherEmployee = activityStatementQueryKey(7, 'G3191', null, '2026-10-27', true, true)
    client.setQueryData(otherEmployee, { items: ITEMS })
    getActivityStatement
      .mockResolvedValueOnce(withCovers)
      .mockRejectedValueOnce(new ApiError(403, 'FORBIDDEN', 'Denied'))
      .mockResolvedValueOnce(withCovers)
    renderAt('/employees/G3190/activity/print?period=year&lang=en&cats=duty_cover,leave.annual', client)
    await waitFor(() => expect(sheet()).toHaveTextContent('Restricted receiving post'))
    expect(screen.getByRole('button', { name: 'Print' })).toBeEnabled()

    await act(async () => {
      await client.refetchQueries({ queryKey: [ACTIVITY_STATEMENT_QUERY], type: 'active' })
    })
    expect(await screen.findByRole('heading', { level: 1, name: i18n.t('notFound.title') })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Print' })).not.toBeInTheDocument()
    expect(screen.queryByText('Restricted receiving post')).not.toBeInTheDocument()
    expect(sheet()).toBeNull()
    expect(JSON.stringify(client.getQueryCache().getAll().map((query) => query.state.data ?? null))).not.toContain('Restricted receiving post')
    expect(client.getQueryData(['unrelated-paper-cache'])).toEqual({ keep: true })
    expect(client.getQueryData(otherEmployee)).toEqual({ items: ITEMS })

    await act(async () => {
      await client.refetchQueries({ queryKey: [ACTIVITY_STATEMENT_QUERY], type: 'active' })
    })
    await waitFor(() => expect(sheet()).toHaveTextContent('Restricted receiving post'))
    expect(screen.getByRole('button', { name: 'Print' })).toBeEnabled()
  })

  it('does not expose cached restricted paper rows on a 503 mount and recovers after authorization returns', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    getActivityStatement.mockResolvedValueOnce(withCovers)
    const first = renderAt('/employees/G3190/activity/print?period=year&lang=en&cats=duty_cover,leave.annual', client)
    await waitFor(() => expect(sheet()).toHaveTextContent('Restricted receiving post'))
    first.unmount()

    getActivityStatement
      .mockRejectedValueOnce(new ApiError(503, 'UNAVAILABLE', 'Unavailable'))
      .mockResolvedValueOnce(withCovers)
    renderAt('/employees/G3190/activity/print?period=year&lang=en&cats=duty_cover,leave.annual', client)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Print' })).toBeDisabled()
    expect(screen.queryByText('Restricted receiving post')).not.toBeInTheDocument()
    expect(sheet()).toBeNull()

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(sheet()).toHaveTextContent('Restricted receiving post'))
    expect(screen.getByRole('button', { name: 'Print' })).toBeEnabled()
  })

  it('drops the previous account’s cover section when the signed-in account changes', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    getActivityStatement.mockResolvedValueOnce(withCovers)
    const view = renderAt('/employees/G3190/activity/print?period=year&lang=en&cats=duty_cover,leave.annual', client)
    await waitFor(() => expect(sheet()).toHaveTextContent('Restricted receiving post'))

    const next = deferred()
    getActivityStatement.mockReturnValueOnce(next.promise)
    view.switchUser(8)
    expect(screen.queryByText('Restricted receiving post')).not.toBeInTheDocument()
    expect(sheet()).toBeNull()
    expect(getActivityStatement).toHaveBeenCalledTimes(2)

    next.resolve({ ...withCovers, items: ITEMS })
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    expect(sheet()).not.toHaveTextContent('Restricted receiving post')
  })

  it.each([true, false])('reauthorizes cover rows before native print (still visible: %s)', async (stillVisible) => {
    getActivityStatement.mockResolvedValueOnce(withCovers)
      .mockResolvedValue(stillVisible ? withCovers : { ...withCovers, items: ITEMS })
    createStatementPrint.mockResolvedValue({ reference: 'G3190/1/12/4', printed_at: '2026-10-27T11:20:00' })
    renderAt('/employees/G3190/activity/print?period=year&lang=en&cats=duty_cover,leave.annual')
    await waitFor(() => expect(sheet()).toHaveTextContent('Restricted receiving post'))
    await userEvent.click(screen.getByRole('button', { name: 'Print' }))
    if (stillVisible) {
      await waitFor(() => expect(window.print).toHaveBeenCalledTimes(1))
    } else {
      expect(await screen.findByRole('alert')).toHaveTextContent('Review the current preview')
      expect(sheet()).not.toHaveTextContent('Restricted receiving post')
      expect(window.print).not.toHaveBeenCalled()
    }
    expect(getActivityStatement).toHaveBeenCalledTimes(2)
  })

  it.each([true, false])('does not print when absences became withheld after the preview (cover rows: %s)', async (covers) => {
    const loaded = { ...withCovers, items: [...(covers ? withCovers.items : ITEMS), item('absence', 9)] }
    getActivityStatement.mockResolvedValueOnce({ ...loaded, absences_withheld: false })
      .mockResolvedValue({ ...loaded, absences_withheld: true })
    createStatementPrint.mockResolvedValue({ reference: 'G3190/1/12/4', printed_at: '2026-10-27T11:20:00' })
    renderAt(`/employees/G3190/activity/print?period=year&lang=en&cats=absence${covers ? ',duty_cover' : ''}`)
    await waitFor(() => expect(sheet()?.querySelector('[data-section="absence"]')).toBeTruthy())
    await userEvent.click(screen.getByRole('button', { name: 'Print' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Review the current preview')
    expect(sheet().querySelector('[data-section="absence"]')).toBeNull()
    expect(window.print).not.toHaveBeenCalled()
  })

  it('commits the authorized paper before native print after a delayed recheck', async () => {
    const original = { ...withCovers, items: [item('absence', 12, { note: 'Authorized' })], absences_withheld: false }
    const pending = deferred()
    getActivityStatement.mockResolvedValueOnce(original).mockReturnValueOnce(pending.promise)
    createStatementPrint.mockResolvedValue({ reference: 'G3190/1/12/4', printed_at: '2026-10-27T11:20:00' })
    const printed: (string | undefined)[] = []
    vi.mocked(window.print).mockImplementation(() => { printed.push(sheet()?.textContent) })
    renderAt('/employees/G3190/activity/print?lang=en&cats=absence')
    await waitFor(() => expect(sheet()).toHaveTextContent('Authorized'))
    await userEvent.click(screen.getByRole('button', { name: 'Print' }))
    await waitFor(() => expect(sheet()).toBeNull())
    pending.resolve({ ...original, items: [item('absence', 12, { note: 'Authorized' })] })
    await waitFor(() => expect(printed).toEqual([expect.stringContaining('Authorized')]))
    expect(printed[0]).toContain('G3190/1/12/4')
  })

  it('does not treat cancellation of a print recheck as a successful read', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const pending = deferred()
    getActivityStatement.mockResolvedValueOnce(withCovers).mockReturnValueOnce(pending.promise)
    createStatementPrint.mockResolvedValue({ reference: 'G3190/1/12/4', printed_at: '2026-10-27T11:20:00' })
    renderAt('/employees/G3190/activity/print?lang=en&cats=absence,duty_cover', client)
    await waitFor(() => expect(sheet()).toHaveTextContent('Restricted receiving post'))
    await userEvent.click(screen.getByRole('button', { name: 'Print' }))
    await waitFor(() => expect(getActivityStatement).toHaveBeenCalledTimes(2))
    await act(async () => { await client.cancelQueries({ queryKey: [ACTIVITY_STATEMENT_QUERY] }) })
    pending.resolve(withCovers)
    expect(await screen.findByRole('alert')).toHaveTextContent('Review the current preview')
    expect(window.print).not.toHaveBeenCalled()
  })

  it('prints absences while the unselected cover rows stay out', async () => {
    getActivityStatement.mockResolvedValue({
      ...withCovers, items: [...withCovers.items, item('absence', 9)], absences_withheld: false,
    })
    createStatementPrint.mockResolvedValue({ reference: 'G3190/1/12/4', printed_at: '2026-10-27T11:20:00' })
    renderAt('/employees/G3190/activity/print?period=year&lang=en&cats=absence')
    await waitFor(() => expect(sheet()?.querySelector('[data-section="absence"]')).toBeTruthy())
    await userEvent.click(screen.getByRole('button', { name: 'Print' }))
    await waitFor(() => expect(window.print).toHaveBeenCalledTimes(1))
    expect(sheet()).not.toHaveTextContent('Restricted receiving post')
  })

  it('prints employee number corrections with the original numbers, reason and actor', async () => {
    getActivityStatement.mockResolvedValue({
      employee_id: 'G3190',
      from_date: '2026-01-01',
      to_date: '2026-10-27',
      truncated: false,
      items: [item('id_change', 99, { reference: 'G3028', title: 'G3190', reason: 'Corrected personnel register' })],
    })
    renderAt('/employees/G3190/activity/print?period=year&lang=en&cats=id_change')
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    const section = sheet().querySelector('[data-section="id_change"]') as HTMLElement
    expect(section).toHaveTextContent('Employee number changed from G3028 to G3190')
    expect(section).toHaveTextContent('Corrected personnel register')
    expect(section).toHaveTextContent('G4602')
    expect(section).not.toHaveTextContent('Mariam Al Kaabi')
  })

  it('prints no scope line when every section is in, and names only the exclusions otherwise', async () => {
    const user = userEvent.setup()
    renderAt('/employees/G3190/activity/print?period=year&lang=en')
    await waitFor(() => expect(sheet()).toBeInTheDocument())

    expect(within(sheet()).queryByTestId('statement-scope')).toBeNull()
    expect(sheet().querySelector('[data-section="violation"]')).not.toBeNull()

    await user.click(screen.getByRole('checkbox', { name: /^Violations/ }))
    await user.click(screen.getByRole('checkbox', { name: /^Correspondence/ }))

    expect(within(sheet()).getByTestId('statement-scope')).toHaveTextContent('Not included: Violations, Correspondence.')
    expect(sheet().querySelector('[data-section="violation"]')).toBeNull()
    expect(sheet().querySelector('[data-section="ledger"]')).toBeNull()
    expect(sheet().querySelector('[data-section="leave.annual"]')).not.toBeNull()
    // The toggle is in the URL, so a reload keeps it.
    expect(screen.getByTestId('location').textContent).toContain('leave.others%2Cabsence%2Cdocument%2Cplacement%2Cduty_cover%2Cid_change&')
  })

  it.each([
    { blocked: ['leaves.view'], sections: ['violation', 'document', 'ledger', 'placement'], entries: 3 },
    { blocked: ['violations.view'], sections: ['leave.annual', 'absence', 'document', 'ledger', 'placement'], entries: 3 },
    { blocked: ['leaves.view', 'violations.view'], sections: ['document', 'ledger', 'placement'], entries: 2 },
  ])('excludes unreadable sections throughout setup and print: $blocked', async ({ blocked, sections, entries }) => {
    const user = userEvent.setup()
    blocked.forEach((cap) => denied.add(cap))
    // Keep withheld rows in the fixture too: cached rows must not affect the
    // paper or totals when the user's current capabilities no longer allow them.
    createStatementPrint.mockResolvedValue({ reference: 'G3190/1/12/8', printed_at: '2026-10-27T11:20:00' })
    renderAt('/employees/G3190/activity/print?period=year&lang=en&cats=leave,absence,violation,document,ledger,placement')
    await waitFor(() => expect(sheet()).toBeInTheDocument())

    if (blocked.includes('leaves.view')) {
      expect(screen.queryByRole('checkbox', { name: /^Annual Leave/ })).toBeNull()
      expect(screen.queryByRole('checkbox', { name: /^Absences/ })).toBeNull()
      expect(sheet().querySelector('[data-section="leave.annual"]')).toBeNull()
      expect(sheet().querySelector('[data-section="absence"]')).toBeNull()
      expect(within(sheet()).getByTestId('statement-scope')).toHaveTextContent('Annual Leave')
    }
    if (blocked.includes('violations.view')) {
      expect(screen.queryByRole('checkbox', { name: /^Violations/ })).toBeNull()
      expect(sheet().querySelector('[data-section="violation"]')).toBeNull()
      expect(within(sheet()).getByTestId('statement-scope')).toHaveTextContent('Violations')
    }
    const summary = sheet().querySelector('[data-section="summary"]') as HTMLElement
    if (blocked.includes('leaves.view')) {
      expect(within(summary).queryByText('Annual Leave')).toBeNull()
      expect(within(summary).queryByText('Absences')).toBeNull()
    }
    if (blocked.includes('violations.view')) expect(within(summary).queryByText('Violations')).toBeNull()
    expect(screen.getByText(`${entries} entries`, { exact: true })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'None' }))
    await user.click(screen.getByRole('button', { name: 'All' }))
    await user.click(screen.getByRole('button', { name: 'Print' }))
    await waitFor(() => expect(window.print).toHaveBeenCalledTimes(1))
    const categories = createStatementPrint.mock.calls[0][1].options.categories as string[]
    expect(categories).toEqual(expect.arrayContaining(sections))
    if (blocked.includes('leaves.view')) {
      expect(categories.some((s) => s.startsWith('leave.'))).toBe(false)
      expect(categories).not.toContain('absence')
    }
    if (blocked.includes('violations.view')) expect(categories).not.toContain('violation')
  })

  it('carries one signature box, Prepared by, and no reviewer', async () => {
    renderAt('/employees/G3190/activity/print?period=year&lang=en')
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    const boxes = within(sheet()).getAllByTestId('statement-signature')
    expect(boxes).toHaveLength(1)
    expect(boxes[0]).toHaveTextContent('Prepared by')
    expect(sheet()).not.toHaveTextContent(/review/i)
  })

  it('issues a reference, puts it on the paper, then prints', async () => {
    const user = userEvent.setup()
    createStatementPrint.mockImplementation(async () => {
      // The dialog must not open before the reference is issued.
      expect(window.print).not.toHaveBeenCalled()
      return {
        id: 7,
        employee_id: 'G3190',
        kind: 'activity',
        serial: 7,
        reference: 'G3190/1/12/7',
        from_date: '2026-01-01',
        to_date: '2026-10-27',
        language: 'en',
        printed_at: '2026-10-27T11:20:00',
        printed_by_name: 'Mariam Al Kaabi',
      }
    })
    vi.mocked(window.print).mockImplementation(() => {
      // What the dialog snapshots: the issued reference is already on the paper.
      expect(within(sheet()).getByTestId('statement-reference')).toHaveTextContent('G3190/1/12/7')
    })
    renderAt('/employees/G3190/activity/print?period=year&lang=en&cats=leave,document&summary=0')
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    expect(within(sheet()).getByTestId('statement-reference')).toHaveTextContent('Assigned when printed')

    await user.click(screen.getByRole('button', { name: 'Print' }))

    await waitFor(() => expect(window.print).toHaveBeenCalledTimes(1))
    expect(createStatementPrint).toHaveBeenCalledWith('G3190', {
      kind: 'activity',
      from_date: '2026-01-01',
      to_date: '2026-10-27',
      language: 'en',
      options: {
        categories: [
          'leave.annual',
          'leave.sick',
          'leave.compassionate',
          'leave.duty',
          'leave.emergency',
          'leave.hajj',
          'leave.national-service',
          'leave.administrative',
          'leave.leave-permit',
          'leave.others',
          'document',
        ],
        summary: false,
        signature: true,
        orientation: 'portrait',
      },
    })
    expect(within(sheet()).getByTestId('statement-reference')).toHaveTextContent('G3190/1/12/7')
  })

  it('does not print when the reference cannot be issued', async () => {
    const user = userEvent.setup()
    createStatementPrint.mockRejectedValue(new Error('Server unavailable'))
    renderAt('/employees/G3190/activity/print?period=year&lang=en')
    await waitFor(() => expect(sheet()).toBeInTheDocument())

    await user.click(screen.getByRole('button', { name: 'Print' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('The statement was not printed.')
    expect(window.print).not.toHaveBeenCalled()
    expect(within(sheet()).getByTestId('statement-reference')).toHaveTextContent('Assigned when printed')
  })

  it('prints Western digits only on the Arabic paper', async () => {
    renderAt('/employees/G3190/activity/print?period=year&lang=ar')
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    expect(sheet()).toHaveAttribute('dir', 'rtl')
    expect(sheet().textContent).toMatch(/2026/)
    expect(sheet().textContent).toContain('28')
    expect(sheet().textContent).not.toMatch(/[\u0660-\u0669\u06F0-\u06F9]/)
  })
})

describe('attendance print setup', () => {
  it.each([
    ['en', 'National Service', true],
    ['ar', 'الخدمة الوطنية', true],
    ['ar', 'الخدمة الوطنية', false],
  ] as const)('prints worked leave only with access (%s, %s, %s)', async (lang, label, allowed) => {
    if (!allowed) denied.add('leaves.view')
    getEmployeeAttendance.mockResolvedValue({ days: [{
      operational_date: '2026-05-27', shift_code: 'office_day', presence_state: 'completed',
      reason_code: 'PUNCH_ON_DAY_OFF', leave_label: 'National Service', leave_kind: null,
      punch_count: 2, first_in_at: '2026-05-27T03:00:00Z', final_out_at: '2026-05-27T11:00:00Z',
    }] })
    renderAt(`/employees/G3190/attendance/print?mode=month&y=2026&m=5&lang=${lang}&daily=1&dailyEx=0&punches=1`)
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    for (const selector of ['[data-state="verified"]', '[data-section="daily"]']) {
      const block = sheet().querySelector(selector)
      expect(block).toHaveTextContent(selector.includes('daily') ? '08:00' : lang === 'ar' ? '8 س' : '8 h')
      if (allowed) expect(block).toHaveTextContent(label)
      else expect(block).not.toHaveTextContent(label)
    }
  })

  it.each([
    ['en', 'Public holiday · Arafat Day', 'Public holiday · Eid Al Adha'],
    ['ar', 'عطلة رسمية · يوم عرفة', 'عطلة رسمية · عيد الأضحى'],
  ])('prints the holiday and the worked verdict in the paper language (%s)', async (lang, rest, worked) => {
    getEmployeeAttendance.mockResolvedValue({
      employee_id: 'G3190', from_date: '2026-05-01', to_date: '2026-05-31',
      days: [
        {
          operational_date: '2026-05-26', shift_code: 'office_day', presence_state: 'off',
          reason_code: 'OFFICE_PUBLIC_HOLIDAY', holiday_name: { en: 'Arafat Day', ar: 'يوم عرفة' }, punch_count: 0,
        },
        {
          operational_date: '2026-05-27', shift_code: 'office_day', presence_state: 'completed',
          holiday_name: { en: 'Eid Al Adha', ar: 'عيد الأضحى' }, punch_count: 2,
          first_in_at: '2026-05-27T03:00:00Z', final_out_at: '2026-05-27T11:00:00Z',
        },
      ],
    })
    renderAt(`/employees/G3190/attendance/print?mode=month&y=2026&m=5&lang=${lang}&daily=1&dailyEx=0&punches=1`)
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    expect(sheet().querySelector('[data-state="holiday"]')).toHaveTextContent(rest)
    const duty = sheet().querySelector('[data-state="verified"]')
    expect(duty).toHaveTextContent(worked)
    expect(duty).toHaveTextContent(lang === 'ar' ? '8 س' : '8 h')
    expect(sheet().querySelector('[data-section="daily"]')).toHaveTextContent(rest)
    expect(sheet().querySelector('[data-section="daily"]')).toHaveTextContent(worked)
  })

  it.each([
    ['en', 'National Service'],
    ['ar', 'الخدمة الوطنية'],
  ])('prints National Service in the cell and the summary in %s', async (lang, label) => {
    getEmployeeAttendance.mockImplementation((_id: string, params: { from_date: string; to_date: string }) =>
      Promise.resolve({
        employee_id: 'G3190',
        from_date: params.from_date,
        to_date: params.to_date,
        days: [{
          operational_date: '2026-09-02',
          shift_code: 'noon',
          presence_state: 'excused_leave',
          leave_kind: 'national_service',
          punch_count: 0,
          punches: [],
        }],
      }),
    )
    renderAt(`/employees/G3190/attendance/print?mode=month&y=2026&m=9&lang=${lang}&daily=1`)
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    const day = within(sheet()).getAllByTestId('calendar-day').find((c) => c.querySelector('.dn')?.textContent === '2')
    expect(day).toHaveAttribute('data-state', 'national_service')
    expect(day).toHaveTextContent(label)
    expect(sheet().querySelector('[data-section="summary"]')).toHaveTextContent(label)
    expect(sheet()).not.toHaveTextContent('statementPrint.paper.state.national_service')
  })

  it('keeps the previous exit, mixed shifts, leave dates and a missing checkout separate on Arabic paper', async () => {
    const worked = {
      presence_state: 'completed', punch_count: 2, shift_code: 'night', operational_date: '2026-08-31',
      first_in_at: '2026-08-31T17:00:00Z', final_out_at: '2026-09-01T01:11:00Z',
    }
    const sick = { shift_code: 'night', presence_state: 'excused_leave', leave_kind: 'sick', punch_count: 0 }
    getEmployeeAttendance.mockImplementation((_id, { from_date }) => Promise.resolve(from_date === '2026-08-31'
      ? { days: [worked] }
      : {
          days: [
            { ...worked, operational_date: '2026-09-02', shift_code: 'morning', first_in_at: '2026-09-02T01:01:00Z', final_out_at: '2026-09-02T09:05:00Z' },
            { ...sick, operational_date: '2026-09-02', sick_night_covered: true },
            { ...sick, operational_date: '2026-09-06', shift_code: 'morning' },
            { ...sick, operational_date: '2026-09-06', sick_night_covered: false },
            { ...worked, operational_date: '2026-09-07', first_in_at: '2026-09-07T17:01:00Z', final_out_at: null, corrected: true, missing_checkout: true },
          ],
          calendar_leaves: { '2026-09-02': ['Sick'], '2026-09-03': ['Sick Leave'], '2026-09-06': ['Sick Leave'] },
          print_permits: { '2026-09-05': [8], '2026-09-09': [null] },
        }))
    renderAt('/employees/G3190/attendance/print?mode=month&y=2026&m=9&lang=ar')
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    const cell = (n: number) => sheet().querySelector(`[data-date="2026-09-0${n}"]`) as HTMLElement
    expect(cell(1)).toHaveTextContent('05:11')
    expect(cell(1)).not.toHaveTextContent('8 س و11 د')
    expect(cell(2).querySelector('[data-shift="morning"]')).toHaveTextContent('8 س و4 د')
    expect(cell(2).querySelector('[data-shift="night"]')).toHaveTextContent(/مرضية.*3 سبتمبر/)
    expect(cell(3)).toHaveTextContent('مرضية')
    expect(cell(5)).toHaveTextContent('8 س')
    expect(cell(9)).not.toHaveTextContent('8 س')
    expect(cell(9).textContent?.split(ar.statementPrint.bio.permit)).toHaveLength(2) // named once
    expect(within(cell(6)).getAllByText('مرضية')).toHaveLength(1)
    expect(cell(6)).toHaveTextContent(/مراجعة 7 سبتمبر/)
    expect(cell(7)).toHaveTextContent('بلا بصمة خروج')
    expect(cell(8)).not.toHaveTextContent('خروج')
    expect(sheet().querySelector('[data-section="summary"]')).toHaveTextContent(/الورديات المكتملة:\s*1/)
  })

  it('states the one grace period when the month also has a public holiday', async () => {
    const duty = { shift_code: 'office_day', punch_count: 0, presence_state: 'off', reason_code: 'OFFICE_PUBLIC_HOLIDAY' }
    getEmployeeAttendance.mockResolvedValue({ days: [
      { ...duty, operational_date: '2026-09-01', grace_minutes: null },
      {
        ...duty, operational_date: '2026-09-02', presence_state: 'completed', reason_code: null, punch_count: 2, grace_minutes: 15,
        first_in_at: '2026-09-02T04:00:00Z', final_out_at: '2026-09-02T11:30:00Z',
      },
    ] })
    renderAt('/employees/G3190/attendance/print?mode=month&y=2026&m=9&lang=en&notes=1')
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    expect(sheet().querySelector('[data-section="policy"]')).toHaveTextContent('15-minute grace')
  })

  it.each(['en', 'ar'])('shows night checkout only on its date, unless outside the printed range (%s)', async (lang) => {
    const night = {
      shift_code: 'night', presence_state: 'completed', punch_count: 2,
      operational_date: '2026-09-02', first_in_at: '2026-09-02T17:00:00Z', final_out_at: '2026-09-03T01:11:00Z',
    }
    getEmployeeAttendance.mockResolvedValue({ days: [
      night,
      { ...night, operational_date: '2026-09-30', first_in_at: '2026-09-30T17:00:00Z', final_out_at: '2026-10-01T01:07:00Z' },
    ] })
    renderAt(`/employees/G3190/attendance/print?mode=month&y=2026&m=9&lang=${lang}`)
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    const cell = (date: string) => sheet().querySelector(`[data-date="${date}"]`) as HTMLElement
    expect(cell('2026-09-02')).toHaveTextContent('21:00')
    expect(cell('2026-09-02')).not.toHaveTextContent(/05:11|3 Sep|3 سبتمبر/)
    expect(cell('2026-09-03')).toHaveTextContent('05:11')
    expect(cell('2026-09-30')).toHaveTextContent(/1 (Oct|أكتوبر).*05:07/)
  })

  it('does not print a stale permit duration after access changes during issuance', async () => {
    let visible = true
    getEmployeeAttendance.mockImplementation(async () => ({
      days: [], print_permits: { '2026-09-07': [visible ? 8 : null] },
    }))
    createStatementPrint.mockImplementation(async () => {
      visible = false
      return { reference: 'G3190/1/12/9', printed_at: '2026-10-27T11:20:00' }
    })
    renderAt('/employees/G3190/attendance/print?mode=month&y=2026&m=9&lang=en')
    await waitFor(() => expect(sheet()).toHaveTextContent('8 h'))
    await userEvent.click(screen.getByRole('button', { name: 'Print' }))
    await waitFor(() => expect(sheet()).not.toHaveTextContent('8 h'))
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(window.print).not.toHaveBeenCalled()
  })

  it.each(['attendance', 'activity'])('replaces the %s print page when the employee never loaded, and opens it on retry', async (kind) => {
    getEmployeeDetail.mockRejectedValueOnce(new ApiError(503, 'UNAVAILABLE', 'down'))
    renderAt(`/employees/G3190/${kind}/print?lang=en`)
    expect(await screen.findByRole('heading', { level: 1, name: i18n.t('pageError.title') })).toBeVisible()
    expect(screen.queryByText(i18n.t('statementPrint.employeeFailed'))).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: i18n.t('common.retry') }))
    await waitFor(() => expect(sheet()).toBeInTheDocument())
  })

  it('fetches each month and the previous duty date separately', async () => {
    renderAt('/employees/G3190/attendance/print?mode=custom&from=2026-06-15&to=2026-09-10&lang=en')
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    const ranges = getEmployeeAttendance.mock.calls.map(([, params]) => `${params.from_date}..${params.to_date}`)
    expect(ranges.sort()).toEqual([
      '2026-06-14..2026-06-14',
      '2026-06-15..2026-06-30',
      '2026-07-01..2026-07-31',
      '2026-08-01..2026-08-31',
      '2026-09-01..2026-09-10',
    ])
  })

  it('issues the selected notes and signatures only after opting in', async () => {
    const user = userEvent.setup()
    createStatementPrint.mockResolvedValue({ reference: 'G3190/1/12/4', printed_at: '2026-10-27T11:20:00' })
    renderAt('/employees/G3190/attendance/print?mode=month&y=2026&m=9&lang=en')
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    expect(sheet().querySelector('[data-section="policy"]')).toBeNull()
    expect(within(sheet()).queryByTestId('statement-signatures')).toBeNull()
    await user.click(screen.getByRole('checkbox', { name: /policy notes/i }))
    await user.click(screen.getByRole('checkbox', { name: /employee acknowledgement/i }))
    expect(sheet().querySelector('[data-section="policy"]')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Print' }))
    await waitFor(() => expect(window.print).toHaveBeenCalledOnce())
    expect(createStatementPrint.mock.calls[0][1].options).toMatchObject({ policy_notes: true, signature: true })
    const boxes = within(sheet()).getAllByTestId('statement-signature')
    expect(boxes.map((b) => b.firstChild?.textContent)).toEqual(['Prepared by', 'Employee acknowledgement'])
    expect(sheet()).not.toHaveTextContent(/review/i)
  })

  it('orders weekdays by paper language and closes the last week', async () => {
    const { unmount } = renderAt('/employees/G3190/attendance/print?mode=month&y=2026&m=10&lang=en')
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    const headers = (): string[] => within(sheet()).getAllByTestId('calendar-weekday').map((h) => h.textContent ?? '')
    expect(headers()[0]).toBe('Sunday')
    let cells = within(sheet()).getAllByTestId(/calendar-(day|blank)/)
    expect(cells.length % 7).toBe(0)
    unmount()

    renderAt('/employees/G3190/attendance/print?mode=month&y=2026&m=10&lang=ar')
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    expect(headers()[0]).toBe('السبت')
    cells = within(sheet()).getAllByTestId(/calendar-(day|blank)/)
    expect(cells.length % 7).toBe(0)
    expect(cells.slice(-6).every((c) => c.dataset.testid === 'calendar-blank')).toBe(true)
    expect(sheet().textContent).not.toMatch(/[\u0660-\u0669\u06F0-\u06F9]/)
  })

  it('shows an explicit error and refuses to print when a month fails to load', async () => {
    getEmployeeAttendance.mockImplementation((_id: string, params: { from_date: string; to_date: string }) =>
      params.from_date.startsWith('2026-08')
        ? Promise.reject(new Error('timeout'))
        : Promise.resolve({ employee_id: 'G3190', from_date: params.from_date, to_date: params.to_date, days: [] }),
    )
    renderAt('/employees/G3190/attendance/print?mode=quarter&y=2026&q=3&lang=en')
    expect(await screen.findByText(/Attendance for August 2026 could not be loaded/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Print' })).toBeDisabled()
    expect(sheet()).toBeNull()
  })
})

/** A promise resolved from outside (the lib target predates `Promise.withResolvers`). */
function deferred<T = unknown>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

describe('fix round', () => {
  it('prints a cancelled scheduled change as cancelled, never as an effective change', async () => {
    getActivityStatement.mockResolvedValue({
      employee_id: 'G3190',
      from_date: '2026-01-01',
      to_date: '2026-10-27',
      truncated: false,
      items: [
        item('status', 9, {
          from_status: 'Active',
          to_status: 'Resigned',
          effective_date: '2026-11-30',
          status_event_kind: 'scheduled_cancelled',
        }),
        item('status', 10, {
          from_status: 'Active',
          to_status: 'Transferred',
          effective_date: '2026-12-01',
          status_event_kind: 'scheduled',
        }),
      ],
    })
    renderAt('/employees/G3190/activity/print?period=year&lang=en')
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    const section = sheet().querySelector('[data-section="placement"]') as HTMLElement
    expect(section).toHaveTextContent('Scheduled change cancelled')
    expect(section).toHaveTextContent('Resigned did not take effect')
    expect(section).not.toHaveTextContent('Active to Resigned')
    expect(section).not.toHaveTextContent('Effective 30 Nov 2026')
    expect(section).toHaveTextContent('Scheduled status change')
    expect(section).toHaveTextContent('Scheduled for 1 Dec 2026')
  })

  it('freezes the settings while the reference is being issued', async () => {
    const user = userEvent.setup()
    const pending = deferred()
    createStatementPrint.mockReturnValue(pending.promise)
    renderAt('/employees/G3190/activity/print?period=year&lang=en')
    await waitFor(() => expect(sheet()).toBeInTheDocument())

    await user.click(screen.getByRole('button', { name: 'Print' }))

    expect(screen.getByRole('checkbox', { name: /^Violations/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'English' })).toBeDisabled()
    pending.resolve({ id: 1, reference: 'G3190/1/12/1', printed_at: '2026-10-27T11:20:00', printed_by_name: null })
    await waitFor(() => expect(window.print).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('checkbox', { name: /^Violations/ })).toBeEnabled())
  })

  it('does not print a changed setup with a reference issued for the old one', async () => {
    const user = userEvent.setup()
    const pending = deferred()
    createStatementPrint.mockReturnValue(pending.promise)
    renderAt('/employees/G3190/activity/print?period=year&lang=en')
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: 'Print' }))
    // The column is frozen; force a change anyway to model any other path
    // that moves the setup (URL navigation) while the request is in flight.
    const checkbox = screen.getByRole('checkbox', { name: /^Violations/ })
    const fieldset = checkbox.closest('aside')?.querySelector('fieldset') as HTMLFieldSetElement
    fieldset.disabled = false
    fieldset.removeAttribute('inert')
    await user.click(checkbox)
    pending.resolve({ id: 1, reference: 'G3190/1/12/1', printed_at: '2026-10-27T11:20:00', printed_by_name: null })

    expect(await screen.findByText(/settings changed while the reference was being issued/)).toBeInTheDocument()
    expect(window.print).not.toHaveBeenCalled()
    expect(within(sheet()).getByTestId('statement-reference')).toHaveTextContent('Assigned when printed')
  })

  it('refuses to print a truncated activity list and says why', async () => {
    getActivityStatement.mockResolvedValue({ employee_id: 'G3190', from_date: null, to_date: '2026-10-27', items: ITEMS, truncated: true })
    renderAt('/employees/G3190/activity/print?period=all&lang=en')
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Print' })).toBeDisabled()
    expect(screen.getByTestId('print-blocked')).toHaveTextContent('Choose a shorter period')
  })

  it('prints the attendance verdicts, but not which leave it was, without leave record access', async () => {
    denied.add('leaves.view')
    getEmployeeAttendance.mockImplementation((_id: string, params: { from_date: string; to_date: string }) =>
      Promise.resolve({
        employee_id: 'G3190',
        from_date: params.from_date,
        to_date: params.to_date,
        days: [
          { operational_date: '2026-09-02', shift_code: 'noon', presence_state: 'excused_leave', leave_kind: 'sick', leave_label: 'Sick Leave', punch_count: 0, punches: [] },
          { operational_date: '2026-09-03', shift_code: 'noon', presence_state: 'absent', corrected: true, punch_count: 0, punches: [] },
          { operational_date: '2026-09-04', shift_code: 'noon', presence_state: 'excused_leave', leave_kind: 'national_service', punch_count: 0, punches: [] },
        ],
      }),
    )
    renderAt('/employees/G3190/attendance/print?mode=month&y=2026&m=9&lang=en')
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    const cell = (day: string): HTMLElement =>
      within(sheet())
        .getAllByTestId('calendar-day')
        .find((c) => c.querySelector('.dn')?.textContent === day) as HTMLElement
    expect(cell('2')).toHaveTextContent('On leave')
    expect(cell('3')).toHaveTextContent('Absent')
    expect(cell('4')).toHaveTextContent('National Service')
    expect(sheet()).not.toHaveTextContent(/withheld|sick leave/i)
    const summary = sheet().querySelector('[data-section="summary"]') as HTMLElement
    expect(summary).toHaveTextContent(/On leave:\s*1/)
    expect(summary).toHaveTextContent(/National Service:\s*1/)
    expect(summary).toHaveTextContent(/Absent:\s*1/)
    // The same totals would be read as complete: with leave access they also count rest days.
    expect(sheet()).toHaveTextContent('Leave on rest days and exit permits are not listed.')
  })
})

describe('fix round 3: say each fact once', () => {
  it('prints one masthead and keeps title, period and G-number out of the page-1 identity', async () => {
    renderAt('/employees/G3190/activity/print?period=year&lang=en')
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    const head = sheet().querySelector('thead') as HTMLElement
    expect(within(head).getAllByTestId('statement-head')).toHaveLength(1)
    expect(head).toHaveTextContent('Activity statement')
    expect(head).toHaveTextContent('G3190')
    expect(sheet().querySelectorAll('h1')).toHaveLength(1)
    const identity = within(sheet()).getByTestId('statement-identity')
    expect(identity).toHaveTextContent('Ahmed Mansour')
    expect(identity).not.toHaveTextContent('G3190')
    expect(identity).not.toHaveTextContent('Activity statement')
    expect(identity).not.toHaveTextContent('2026')
  })

  it('keeps zero counts in the summary without repeating empty sections below it', async () => {
    renderAt('/employees/G3190/activity/print?period=year&lang=en&cats=leave.annual,leave.sick,absence,document')
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    const summary = sheet().querySelector('[data-section="summary"]') as HTMLElement
    const rows = Array.from(summary.querySelectorAll('tbody > tr'))
      .map((r) => Array.from(r.querySelectorAll('td')).map((td) => td.textContent))
      .filter((cells) => cells.length > 0)
    expect(rows).toEqual([
      ['Annual Leave', '1', '28'],
      ['Sick Leave', '0', '0'],
      ['Absences', '0', '0'],
      ['Documents issued', '1', '-'],
      ['Total', '2', '28'],
    ])
    for (const id of ['leave.sick', 'absence']) {
      expect(sheet().querySelector(`[data-section="${id}"]`)).toBeNull()
    }
    expect(sheet().querySelector('[data-section="leave.annual"] table')).not.toBeNull()
    expect(within(sheet()).queryByTestId('statement-empty-categories')).toBeNull()
  })

  it('names withheld absences as left out instead of certifying that there are none', async () => {
    getActivityStatement.mockResolvedValue({
      employee_id: 'G3190', from_date: '2026-01-01', to_date: '2026-10-27', truncated: false, items: [], absences_withheld: true,
    })
    renderAt('/employees/G3190/activity/print?period=year&lang=en&cats=absence,violation')
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    expect(within(sheet()).getByTestId('statement-scope')).toHaveTextContent('Absences')
    const summary = sheet().querySelector('[data-section="summary"]') as HTMLElement
    const rows = Array.from(summary.querySelectorAll('tbody > tr'))
      .map((row) => Array.from(row.querySelectorAll('td'), (cell) => cell.textContent))
      .filter((cells) => cells.length > 0)
    expect(rows).toEqual([['Violations', '0'], ['Total', '0']])
    expect(sheet().querySelector('[data-section="absence"]')).toBeNull()
    expect(screen.queryByRole('checkbox', { name: /Absences/ })).toBeNull()
  })

  it('prints the overall total once at the end of the landscape summary', async () => {
    renderAt('/employees/G3190/activity/print?period=year&lang=en&orient=landscape')
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    const summary = sheet().querySelector('[data-section="summary"]') as HTMLElement
    const tables = summary.querySelectorAll('table')
    expect(tables).toHaveLength(2)
    expect(within(summary).getAllByText('Total')).toHaveLength(1)
    expect(tables[1].rows[tables[1].rows.length - 1].cells[1]).toHaveTextContent(String(ITEMS.length))
  })

  it('still accounts for empty selected categories when the summary is off', async () => {
    renderAt('/employees/G3190/activity/print?period=year&lang=en&cats=absence&summary=0')
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    expect(sheet().querySelector('[data-section="absence"] .st-none')).toBeInTheDocument()
  })

  it('prints the recorder as a G-number, the system as System, and a recorder without an employee as -', async () => {
    getActivityStatement.mockResolvedValue({
      employee_id: 'G3190',
      from_date: '2026-01-01',
      to_date: '2026-10-27',
      truncated: false,
      items: [
        item('absence', 30, { note: 'numbered', actor_name: 'Mariam Al Kaabi', actor_employee_id: 'G4602' }),
        item('absence', 31, { note: 'unlinked', actor_name: 'Unlinked Admin', actor_employee_id: null }),
        item('absence', 32, { note: 'automatic', actor_name: 'system', actor_employee_id: null }),
      ],
    })
    renderAt('/employees/G3190/activity/print?period=year&lang=ar&cats=absence')
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    const recorded = Array.from(sheet().querySelectorAll('[data-section="absence"] tbody tr')).map((row) => {
      const cells = row.querySelectorAll('td')
      return [cells[1].textContent, cells[2].textContent]
    })
    expect(recorded).toEqual([
      ['numbered', 'G4602'],
      ['unlinked', '-'],
      ['automatic', 'النظام'],
    ])
    expect(sheet()).not.toHaveTextContent('Mariam Al Kaabi')
    expect(sheet()).not.toHaveTextContent('Unlinked Admin')
  })

  it("strips the employee's own name from subjects, prints a shared party once, and prints the paper's language", async () => {
    getActivityStatement.mockResolvedValue({
      employee_id: 'G3190',
      from_date: '2026-01-01',
      to_date: '2026-10-27',
      truncated: false,
      items: [
        item('ledger', 20, {
          subject: 'Administrative Leave Form — AHMED MANSOUR',
          subject_en: 'Administrative Leave Form — AHMED MANSOUR',
          subject_ar: 'طلب إجازة إدارية — AHMED MANSOUR',
          direction: 'outgoing',
          counterparty: 'G3095',
          actor_name: 'G3095',
          actor_employee_id: 'G3095',
        }),
        item('ledger', 21, {
          subject: 'Free text subject',
          subject_en: null,
          subject_ar: null,
          direction: 'incoming',
          counterparty: 'system',
          actor_name: 'Mariam Al Kaabi',
          actor_employee_id: 'G4602',
        }),
      ],
    })
    const { unmount } = renderAt('/employees/G3190/activity/print?period=year&lang=ar')
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    const cells = (row: Element): string[] => Array.from(row.querySelectorAll('td')).map((td) => td.textContent ?? '')
    const ledgerRows = (): string[][] => Array.from(sheet().querySelectorAll('[data-section="ledger"] tbody tr')).map(cells)
    const [first, second] = ledgerRows()
    // Subject, Date, Direction, Counterparty, (Reference), Recorded by.
    expect(first[0]).toBe('طلب إجازة إدارية')
    expect(first[3]).toBe('G3095')
    // Reference is blank in every row, so that column is dropped: Recorded by is now index 4.
    expect(first).toHaveLength(5)
    expect(first[4]).toBe('')
    expect(second[4]).toBe('G4602')
    // No Arabic form known: the stored subject prints as is.
    expect(second[0]).toBe('Free text subject')
    expect(second[3]).toBe('النظام')
    expect(sheet()).not.toHaveTextContent(/\bsystem\b/)
    unmount()

    renderAt('/employees/G3190/activity/print?period=year&lang=en')
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    expect(ledgerRows()[0][0]).toBe('Administrative Leave Form')
  })

  it('prints an empty exceptions list as one line, not an empty table', async () => {
    renderAt('/employees/G3190/attendance/print?mode=month&y=2026&m=9&lang=en&exceptions=1')
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    const section = sheet().querySelector('[data-section="exceptions"]') as HTMLElement
    expect(section.querySelector('table')).toBeNull()
    expect(section).toHaveTextContent('No exceptions in this period')
  })

  it.each([
    ['activity', 'en', '/employees/G3190/activity/print?period=year&lang=en'],
    ['activity', 'ar', '/employees/G3190/activity/print?period=year&lang=ar'],
    ['attendance', 'en', '/employees/G3190/attendance/print?mode=month&y=2026&m=9&lang=en'],
    ['attendance', 'ar', '/employees/G3190/attendance/print?mode=month&y=2026&m=9&lang=ar'],
  ])('the %s statement (%s) prints G staff on GSSG paper', async (_kind, _lang, path) => {
    renderAt(path)
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    expect(sheet().querySelector('thead img')).toHaveAttribute('src', '/brand/gssg-wordmark.png')
    expect(sheet().querySelector('tfoot')).toHaveTextContent('info@gss-group.net')
    expect(sheet().querySelector('tbody img')).toBeNull()
  })

  it.each(['activity', 'attendance'])('the %s statement waits for the company form set in Settings', async (kind) => {
    const user = userEvent.setup()
    getFormPapers.mockRejectedValueOnce(new Error('503'))
    getFormPapers.mockResolvedValue({ protect_only: true, forms: {} })
    renderAt(`/employees/G3190/${kind}/print?lang=en`)

    expect(await screen.findByRole('alert')).toHaveTextContent('Printing waits until it loads.')
    expect(screen.queryByText(i18n.t('statementPrint.loading'))).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Print' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(sheet().querySelector('thead img')).toHaveAttribute('src', '/brand/protect-logo.png'))
    expect(screen.getByRole('button', { name: 'Print' })).toBeEnabled()
  })

  it.each(['activity', 'attendance'])('the open %s statement follows a move to Protect made elsewhere', async (kind) => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      renderAt(`/employees/G3190/${kind}/print?lang=en`)
      await waitFor(() => expect(sheet().querySelector('thead img')).toHaveAttribute('src', '/brand/gssg-wordmark.png'))
      getFormPapers.mockResolvedValue({ protect_only: true, forms: {} })
      await act(() => vi.advanceTimersByTimeAsync(60_000))
      await waitFor(() => expect(sheet().querySelector('thead img')).toHaveAttribute('src', '/brand/protect-logo.png'))
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['activity', 'attendance'])('the %s statement prints T staff on PROTECT paper', async (kind) => {
    getEmployeeDetail.mockResolvedValue({ employee: { ...EMPLOYEE, id: 'T3190' } })
    renderAt(`/employees/T3190/${kind}/print?lang=en`)
    await waitFor(() => expect(sheet()).toBeInTheDocument())
    expect(sheet().querySelector('thead img')).toHaveAttribute('src', '/brand/protect-logo.png')
    expect(sheet().querySelector('tfoot')).toHaveTextContent('info@protectsecurity.ae')
    expect(sheet().querySelector('tfoot')).not.toHaveTextContent('gss-group.net')
  })
})
