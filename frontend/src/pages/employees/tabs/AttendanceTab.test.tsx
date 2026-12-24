/**
 * AttendanceTab — one employee's attendance inside their file.
 *
 * Behaviours pinned here:
 *   1. The KPI widget is computed from the month payload by the shared ladder:
 *      punctuality = on-time ÷ judged, late minutes counted PAST THE GRACE,
 *      absences, unpaired days and shifts actually worked.
 *   2. The month grid renders a weekday header, one cell per calendar day, the
 *      verdict, effective In/Out and worked time; rest days are disabled.
 *   3. Selecting a day renders its punch timeline with the grace band, the
 *      absence boundary and one marker per punch.
 *   4. Months the roster never covered still show the device's own sightings,
 *      and selecting one states first/last seen without judging it.
 *   5. A month with neither a schedule nor a sighting renders the empty state.
 *   6. The whole device record is banded by month, and a band selects its month.
 *   7. The learned habit is stated, and a roster that disagrees is flagged.
 *   8. A device count above the counted punches is reported as a gap.
 *   9. Without the capabilities nothing is fetched.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import ar from '@/locales/ar.json'

const { getEmployeeAttendance, getEmployeeAttendanceHistory, getLeave, hasCapability } = vi.hoisted(() => ({
  getEmployeeAttendance: vi.fn(),
  getEmployeeAttendanceHistory: vi.fn(),
  getLeave: vi.fn(),
  hasCapability: vi.fn<(cap: string) => boolean>(),
}))

vi.mock('@/lib/api', async (orig) => {
  const real = await orig<typeof import('@/lib/api')>()
  return { ...real, api: { ...real.api, getEmployeeAttendance, getEmployeeAttendanceHistory, getLeave } }
})

vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ capabilities: new Set<string>(), isLoading: false, has: hasCapability }),
}))

// Keep this tab's tests focused on its targets and the real capability-gated
// entry. The correction form and evidence drawer have their own suites.
vi.mock('@/pages/employees/attendance/QuickCorrection', () => ({
  QuickCorrection: ({ target }: { target: { caseId: number; employeeName: string; shiftCode?: string } | null }) =>
    target ? <div role="dialog" aria-label="Quick correction">{target.employeeName} · {target.caseId} · {target.shiftCode}</div> : null,
}))
vi.mock('@/pages/employees/attendance/AttendanceCorrectionDrawer', () => ({
  AttendanceCorrectionDrawer: () => null,
}))

vi.mock('@/components/ui/document-viewer-dialog', () => ({
  DocumentViewer: ({ items }: { items: { name: string }[] }) => <div role="img" aria-label={items.map((item) => item.name).join()} />,
}))

import { AttendanceTab } from './AttendanceTab'

afterEach(async () => {
  vi.useRealTimers()
  await i18n.changeLanguage('en')
})

function day(overrides: Record<string, unknown> = {}) {
  const date = (overrides.operational_date as string | undefined) ?? '2026-08-19'
  return {
    operational_date: date,
    case_id: 101,
    shift_code: 'morning',
    scheduled_start_at: `${date}T01:00:00`,
    scheduled_end_at: `${date}T09:00:00`,
    presence_state: 'completed',
    reason_code: null,
    late_minutes: 0,
    punch_count: 2,
    // The policy allows a 30-minute arrival window, judges a no-show at shift
    // end and waits for checkout until the match window closes at 11:00Z.
    grace_minutes: 30,
    absence_due_at: `${date}T09:00:00`,
    judgment_due_at: `${date}T11:00:00`,
    first_in_at: overrides.punch_count === 0 ? null : `${date}T00:52:00`,
    final_out_at: null,
    punches: [
      { occurred_at: `${date}T00:52:00`, device_name: 'Main Gate Turnstile' },
      { occurred_at: `${date}T09:06:00`, device_name: 'Main Gate Turnstile' },
    ],
    ...overrides,
  }
}

function sighting(operationalDate: string) {
  return {
    operational_date: operationalDate,
    first_seen_at: `${operationalDate}T00:52:00`,
    last_seen_at: `${operationalDate}T09:06:00`,
    punch_count: 2,
    devices: ['Al Watbha Prison 2'],
  }
}

function renderTab() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      {/* Pinned month: the grid must not depend on the wall clock. */}
      <MemoryRouter>
        <AttendanceTab employeeId="G-9001" employeeName="Ahmed Ali" initialMonth="2026-08-19" />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  hasCapability.mockReturnValue(true)
  getEmployeeAttendance.mockResolvedValue({
    employee_id: 'G-9001',
    from_date: '2026-08-01',
    to_date: '2026-08-31',
    days: [
      day(),
      day({ operational_date: '2026-08-18', shift_code: 'noon', late_minutes: 47 }),
      day({
        operational_date: '2026-08-14',
        punch_count: 0,
        punches: [],
        presence_state: 'absent',
        corrected: true,
        late_minutes: null,
      }),
      day({
        operational_date: '2026-08-13',
        presence_state: 'excused_leave',
        punch_count: 0,
        punches: [],
        late_minutes: null,
      }),
    ],
  })
  getEmployeeAttendanceHistory.mockResolvedValue({
    employee_id: 'G-9001',
    provider_code: 'biotime',
    external_employee_code: '9001',
    from_date: '2026-08-01',
    to_date: '2026-08-31',
    linked: true,
    truncated: false,
    days: [],
  })
})

describe('AttendanceTab', () => {
  it('shows a weekend closure without creating a duty, and opens the Arabic source for a bulletin', async () => {
    i18n.addResourceBundle('ar', 'translation', ar, true, true)
    await i18n.changeLanguage('ar')
    getEmployeeAttendance.mockResolvedValue({
      days: [],
      office_holidays: { '2026-08-28': { en: 'Site closure', ar: 'إغلاق الموقع' } },
      holiday_announcements: [{
        published: '2026-08-07',
        slug: 'abc-holiday',
        slug_ar: 'def-عطلة',
        title: 'An announcement',
        title_ar: 'إعلان عن عطلة',
      }],
    })
    renderTab()
    expect(await screen.findByText(/إغلاق الموقع/)).toBeVisible()
    expect(screen.getByText(ar.attendance.tab.noSchedule)).toBeVisible()
    await userEvent.click(screen.getByText(ar.attendance.tab.holidayNews))
    const link = screen.getByRole('link', { name: /إعلان عن عطلة/ })
    expect(link).toHaveAttribute('href', `https://www.wam.ae/ar/article/${encodeURIComponent('def-عطلة')}`)
    expect(link).toHaveAttribute('rel', expect.stringContaining('noreferrer'))
  })

  it('says whether each issued Friday was a duty instead of calling it unscheduled', async () => {
    const scans = { first_in: '07:10', final_out: '11:31', late_minutes: 0, early_exit_minutes: 0 }
    getEmployeeAttendance.mockResolvedValue({ days: [], friday_duty: {
      '2026-08-07': { status: 'work', attendance: { state: 'present', ...scans } },
      '2026-08-14': { status: 'off' },
      '2026-08-21': { status: 'work', attendance: { ...scans, state: 'missing' } },
      '2026-08-28': { status: 'work' },
    } })
    getEmployeeAttendanceHistory.mockResolvedValue({ linked: true, days: [sighting('2026-08-07'), sighting('2026-08-14')] })
    renderTab()
    const cell = (iso: string) => screen.findByRole('button', { name: new RegExp(iso) })
    expect(await cell('2026-08-07')).toHaveAttribute('data-outcome', 'verified')
    expect(await cell('2026-08-07')).toHaveTextContent('07:10 – 11:31')
    expect(await cell('2026-08-14')).toHaveTextContent(i18n.t('fridayContext.status.off'))
    expect(await cell('2026-08-21')).toHaveAttribute('data-outcome', 'absent')
    expect(await cell('2026-08-28')).toHaveTextContent(i18n.t('fridayContext.status.work'))
    await userEvent.click(await cell('2026-08-14'))
    expect(screen.getByTestId('attendance-device-day')).not.toHaveTextContent(i18n.t('attendance.tab.seenOnly'))
  })

  it('opens the paper of the leave covering the selected day', async () => {
    getEmployeeAttendance.mockResolvedValue({ days: [],
      calendar_leaves: { '2026-08-12': ['Sick Leave'], '2026-08-13': ['Annual Leave'] }, leave_papers: { '2026-08-12': [77] } })
    getLeave.mockResolvedValue({ id: 77, linked_documents: [], certificate_path: 'leaves/sample-certificate.pdf' })
    renderTab()
    const paper = i18n.t('attendance.tab.leavePaper')
    await userEvent.click(await screen.findByRole('button', { name: /2026-08-13/ }))
    expect(getLeave).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: new RegExp(`2026-08-12.*${paper}`) }))
    expect(await screen.findByRole('img', { name: 'sample-certificate.pdf' })).toBeVisible()
    expect(getLeave).toHaveBeenCalledExactlyOnceWith(77)
  })

  it('keeps a public holiday out of punctuality and absence even after the shift ends', async () => {
    getEmployeeAttendance.mockResolvedValue({
      days: [day(), day({
        operational_date: '2026-08-18', shift_code: 'office_day', presence_state: 'off',
        reason_code: 'OFFICE_PUBLIC_HOLIDAY', punch_count: 0, punches: [], absence_verifiable: true,
        holiday_name: { en: 'Site closure', ar: 'إغلاق الموقع' },
      })],
    })
    renderTab()
    const cell = await screen.findByRole('button', { name: /2026-08-18.*Public holiday · Site closure/ })
    expect(cell).toHaveAttribute('data-outcome', 'off')
    expect(screen.getByTestId('attendance-kpi-punctuality')).toHaveTextContent('1/1')
    expect(screen.getByTestId('attendance-kpi-absent')).toHaveTextContent('0')
    await userEvent.click(cell)
    expect(screen.queryByTestId('attendance-day-absence')).not.toBeInTheDocument()
  })

  it('shows the named holiday alongside worked time in the calendar and selected day', async () => {
    getEmployeeAttendance.mockResolvedValue({
      days: [day({
        shift_code: 'office_day', first_in_at: '2026-08-19T01:00:00', final_out_at: '2026-08-19T09:00:00',
        holiday_name: { en: 'Site closure', ar: 'إغلاق الموقع' },
      })],
    })
    renderTab()
    const cell = await screen.findByRole('button', { name: /2026-08-19.*Public holiday · Site closure.*Present/ })
    expect(cell).toHaveAttribute('data-outcome', 'verified')
    expect(cell).toHaveTextContent('08:00')
    await userEvent.click(cell)
    const timeline = screen.getByTestId('attendance-day-timeline')
    expect(timeline).toHaveTextContent('Public holiday · Site closure')
    expect(timeline).toHaveTextContent('08:00')
    expect(screen.getByTestId('attendance-kpi-punctuality')).toHaveTextContent('1/1')
  })

  it('shows split duty credit, not the entire shift at both posts', async () => {
    getEmployeeAttendance.mockResolvedValue({
      employee_id: 'G-9001', from_date: '2026-08-01', to_date: '2026-08-31',
      days: [day({ duty_segments: [
        { duty_unit: 'Unit A', duty_post: 'Gate A', starts_at: '2026-08-19T01:00:00Z', ends_at: '2026-08-19T05:00:00Z', scheduled_hours: 4, credited_hours: 4 },
        { duty_unit: 'Unit B', duty_post: 'Gate B', starts_at: '2026-08-19T05:00:00Z', ends_at: '2026-08-19T09:00:00Z', scheduled_hours: 4, credited_hours: 3.5 },
      ] })],
    })
    renderTab()
    await userEvent.click(await screen.findByRole('button', { name: /2026-08-19.*In / }))
    const host = screen.getByText('Unit B · Gate B').closest('li')!
    expect(host).toHaveTextContent('4 h scheduled · 3.5 h credited')
    expect(screen.getByText('Unit A · Gate A').closest('li')).toHaveTextContent('4 h scheduled · 4 h credited')
  })

  it('uses the corrected In and Out without changing raw punches', async () => {
    getEmployeeAttendance.mockResolvedValue({
      employee_id: 'G-9001', from_date: '2026-08-01', to_date: '2026-08-31',
      days: [day({
        corrected: true,
        first_in_at: '2026-08-19T02:50:00Z',
        final_out_at: '2026-08-19T10:55:00Z',
        punch_count: 3,
        punches: [
          { occurred_at: '2026-08-19T02:58:00Z', device_name: 'Main Gate Turnstile' },
          { occurred_at: '2026-08-19T09:06:00Z', device_name: 'Main Gate Turnstile' },
          { occurred_at: '2026-08-19T09:06:00Z', device_name: 'Staff Gate' },
        ],
      })],
    })
    renderTab()
    const cell = await screen.findByRole('button', { name: /2026-08-19.*Corrected.*In 06:50.*Out 14:55.*Total 08:05/ })
    expect(cell.querySelector('[data-corrected="true"]')).toBeInTheDocument()
    await userEvent.click(cell)
    const timeline = screen.getByTestId('attendance-day-timeline')
    expect(within(timeline).getByText('In').nextElementSibling).toHaveTextContent('06:50')
    expect(within(timeline).getByText('Out').nextElementSibling).toHaveTextContent('14:55')
    expect(within(timeline).getByText('Total').nextElementSibling).toHaveTextContent('08:05')
    expect(screen.getByText('Daily total').nextElementSibling).toHaveTextContent('08:05')
    expect(screen.getByText('Monthly total').nextElementSibling).toHaveTextContent('08:05')
    const punches = within(timeline).getAllByTestId('attendance-day-punch')
    expect(punches[0]).toHaveTextContent('06:58')
    expect(punches[1]).toHaveTextContent('13:06')
    expect(punches[2]).toHaveTextContent(/13:06.*Staff Gate/)
    expect(timeline.querySelector('[data-corrected="true"]')).toBeInTheDocument()
  })

  it('computes the widget from the month by the shared ladder', async () => {
    renderTab()

    await waitFor(() => expect(screen.getByTestId('attendance-month-grid')).toBeInTheDocument())
    const kpi = (id: string): HTMLElement => screen.getByTestId(`attendance-kpi-${id}`)
    // Judged = 3 (leave leaves the denominator); on time = 1; late = 1 day, and
    // 47 minutes past the START is 17 past the GRACE; absent = 1; unpaired = 0;
    // worked = the 2 days with punches.
    expect(kpi('punctuality')).toHaveTextContent('33%')
    expect(kpi('punctuality')).toHaveTextContent('1/3')
    expect(kpi('late-minutes')).toHaveTextContent('17')
    expect(kpi('absent')).toHaveTextContent('1')
    expect(kpi('missing-punches')).toHaveTextContent('0')
    expect(kpi('shifts-worked')).toHaveTextContent('2')
  })

  it('marks the whole arrival allowance Present and counts only excess minutes as late', async () => {
    getEmployeeAttendance.mockResolvedValue({
      days: [
        day({ late_minutes: 30, first_in_at: '2026-08-19T01:30:00Z' }),
        day({ operational_date: '2026-08-20', case_id: 102, late_minutes: 31, first_in_at: '2026-08-20T01:31:00Z' }),
      ],
    })
    renderTab()
    const cells = await screen.findAllByTestId('attendance-month-cell')
    expect(cells[18]).toHaveAttribute('data-outcome', 'verified')
    expect(cells[18]).toHaveAccessibleName(/Present/)
    expect(cells[19]).toHaveAttribute('data-outcome', 'late')
    expect(cells[19]).toHaveAccessibleName(/Late/)
    const lateMinutes = within(screen.getByTestId('attendance-kpi-late-minutes'))
    expect(lateMinutes.getByText('Late minutes').nextElementSibling).toHaveTextContent(/^1$/)
    expect(screen.getByTestId('attendance-kpi-punctuality')).toHaveTextContent('50%')
  })

  it('renders one cell per calendar day, under a weekday header', async () => {
    renderTab()

    await waitFor(() => expect(screen.getByTestId('attendance-month-grid')).toBeInTheDocument())
    const weekdays = screen.getByTestId('attendance-month-weekdays')
    // Seven columns, Sunday first, so the labels sit over the day they name.
    expect(weekdays.children).toHaveLength(7)
    expect(weekdays).toHaveTextContent(/^Sun/)

    const cells = screen.getAllByTestId('attendance-month-cell')
    expect(cells).toHaveLength(31)

    const worked = cells.filter((cell) => cell.dataset.outcome !== 'off')
    expect(worked).toHaveLength(4)
    expect(worked.map((cell) => cell.dataset.outcome)).toEqual(
      expect.arrayContaining(['verified', 'late', 'absent', 'leave']),
    )
    // A rest day cannot be selected: there is nothing to show.
    const off = cells.find((cell) => cell.dataset.outcome === 'off')
    expect(off).toBeDisabled()
  })

  it('renders the punch timeline for a selected day', async () => {
    const user = userEvent.setup()
    renderTab()

    await waitFor(() => expect(screen.getByTestId('attendance-month-grid')).toBeInTheDocument())
    const cells = screen.getAllByTestId('attendance-month-cell')
    await user.click(cells[18]) // 19 Aug

    const timeline = await screen.findByTestId('attendance-day-timeline')
    expect(timeline).toBeInTheDocument()
    expect(screen.getAllByTestId('attendance-day-punch')).toHaveLength(2)
    expect(screen.getByTestId('attendance-day-grace')).toBeInTheDocument()
    // Site wall time, not UTC: 00:52Z is 04:52 in Asia/Dubai.
    expect(within(timeline).getAllByText('04:52')).toHaveLength(2)
  })

  it('shows National Service with its own dot and excludes it from punctuality', async () => {
    getEmployeeAttendance.mockResolvedValue({
      days: [
        day(),
        day({
          operational_date: '2026-08-20',
          case_id: 102,
          presence_state: 'excused_leave',
          leave_kind: 'national_service',
          leave_label: 'National Service',
          punch_count: 0,
          punches: [],
        }),
      ],
    })
    renderTab()
    const cells = await screen.findAllByTestId('attendance-month-cell')
    const nationalService = cells[19]
    expect(nationalService).toHaveAttribute('data-outcome', 'national_service')
    expect(nationalService.querySelector('[data-state="national_service"]')).toBeInTheDocument()
    expect(within(nationalService).getByText('National Service')).toBeInTheDocument()
    expect(nationalService).toHaveAccessibleName(/2026-08-20.*National Service.*In —.*Out —/)
    expect(screen.getByTestId('attendance-kpi-punctuality')).toHaveTextContent('100%')
    expect(screen.getByTestId('attendance-kpi-punctuality')).toHaveTextContent('1/1')
  })

  it('shows the leave subtype in the calendar and the day detail', async () => {
    getEmployeeAttendance.mockResolvedValue({
      days: [day({
        presence_state: 'excused_leave',
        leave_kind: 'other',
        leave_label: 'Hajj Leave',
        punch_count: 0,
        punches: [],
      })],
    })
    renderTab()
    const cells = await screen.findAllByTestId('attendance-month-cell')
    expect(within(cells[18]).getByText('On leave · Hajj Leave')).toBeInTheDocument()
    await userEvent.click(cells[18])
    const detail = await screen.findByTestId('attendance-day-timeline')
    expect(within(detail).getByText('On leave · Hajj Leave')).toBeInTheDocument()
    expect(cells[18].querySelector('[data-state="leave"]')).toBeInTheDocument()
  })

  it('does not pair two directionless punches into Out in the calendar or day detail', async () => {
    renderTab()
    const cells = await screen.findAllByTestId('attendance-month-cell')
    expect(cells[18]).toHaveAccessibleName(/2026-08-19.*In 04:52.*Out —/)
    expect(cells[18]).not.toHaveAccessibleName(/Left/)
    expect(within(cells[18]).getByText('04:52')).toBeInTheDocument()
    expect(within(cells[18]).queryByText('13:06')).not.toBeInTheDocument()
    await userEvent.click(cells[18])
    const detail = await screen.findByTestId('attendance-day-timeline')
    expect(within(detail).getByText('In').nextElementSibling).toHaveTextContent('04:52')
    expect(within(detail).getByText('Out').nextElementSibling).toHaveTextContent('—')
    expect(within(detail).getByText('Total').nextElementSibling).toHaveTextContent('—')
    expect(within(detail).getByText(/Schedule/)).toHaveTextContent('05:00 – 13:00')
  })

  it('shows the evaluated departure in the calendar and day detail', async () => {
    getEmployeeAttendance.mockResolvedValue({
      days: [day({ final_out_at: '2026-08-19T09:06:00' })],
    })
    renderTab()
    const cells = await screen.findAllByTestId('attendance-month-cell')
    expect(cells[18]).toHaveAccessibleName(/2026-08-19.*In 04:52.*Out 13:06.*Total 08:14/)
    expect(within(cells[18]).getByText('08:14')).toBeInTheDocument()
    await userEvent.click(cells[18])
    const detail = await screen.findByTestId('attendance-day-timeline')
    expect(within(detail).getByText('Out').nextElementSibling).toHaveTextContent('13:06')
    expect(within(detail).getByText('Total').nextElementSibling).toHaveTextContent('08:14')
  })

  it('identifies an early checkout next to Out without changing worked time', async () => {
    getEmployeeAttendance.mockResolvedValue({
      days: [day({ final_out_at: '2026-08-19T08:43:00Z', early_exit_minutes: 17 })],
    })
    renderTab()
    const cells = await screen.findAllByTestId('attendance-month-cell')
    const earlyLabel = /17.*early|early.*17/i
    expect(cells[18]).toHaveAccessibleName(/Out 12:43.*(?:17.*early|early.*17).*Total 07:51/i)
    await userEvent.click(cells[18])
    const detail = await screen.findByTestId('attendance-day-timeline')
    expect(within(detail).getByText('Out').nextElementSibling).toHaveTextContent(earlyLabel)
    expect(within(detail).getByText('Total').nextElementSibling).toHaveTextContent('07:51')
  })

  it.each([
    ['an inferred Out', { presence_state: 'completed', reason_code: 'PUNCH_OUT_ONLY_INFERRED', final_out_at: '2026-08-19T09:06:00Z' }, '13:06'],
    ['a rejected Out sequence', { presence_state: 'unknown', reason_code: 'PUNCH_SEQUENCE_INVALID', final_out_at: null }, '—'],
    ['a correction clearing In', { presence_state: 'completed', corrected: true, final_out_at: '2026-08-19T09:06:00Z' }, '13:06'],
  ])('never uses a raw punch as In after %s', async (_reason, verdict, expectedOut) => {
    getEmployeeAttendance.mockResolvedValue({
      days: [day({
        punch_count: 1,
        first_in_at: null,
        punches: [{ occurred_at: '2026-08-19T09:06:00Z', device_name: 'Main Gate' }],
        ...verdict,
      })],
    })
    renderTab()
    const cells = await screen.findAllByTestId('attendance-month-cell')
    expect(cells[18]).toHaveAccessibleName(new RegExp(`In —.*Out ${expectedOut}.*Total —`))
    await userEvent.click(cells[18])
    const detail = await screen.findByTestId('attendance-day-timeline')
    expect(within(detail).getByText('In').nextElementSibling).toHaveTextContent('—')
    expect(within(detail).getByText('Out').nextElementSibling).toHaveTextContent(expectedOut)
    expect(within(detail).getByTestId('attendance-day-punch')).toHaveTextContent('13:06')
    expect(screen.getByTestId('attendance-kpi-punctuality')).not.toHaveTextContent('100%')
    expect(screen.getByTestId('attendance-kpi-shifts-worked')).toHaveTextContent('0')
    expect(screen.getByText('Daily total').nextElementSibling).toHaveTextContent('—')
    expect(screen.getByText('Monthly total').nextElementSibling).toHaveTextContent('—')
  })

  it('unions completed overnight intervals across shifts and days without masking shift durations', async () => {
    getEmployeeAttendance.mockResolvedValue({
      days: [
        day({
          shift_code: 'night',
          first_in_at: '2026-08-19T17:45:00Z',
          final_out_at: '2026-08-19T22:15:00Z',
        }),
        day({
          case_id: 102, shift_code: 'morning',
          first_in_at: '2026-08-19T21:45:00Z',
          final_out_at: '2026-08-19T23:45:00Z',
        }),
        day({
          operational_date: '2026-08-20', case_id: 103,
          first_in_at: '2026-08-19T23:15:00Z',
          final_out_at: '2026-08-20T01:00:00Z',
        }),
      ],
    })
    renderTab()
    const cells = await screen.findAllByTestId('attendance-month-cell')
    expect(cells[18]).toHaveAccessibleName(/In 21:45.*Out 02:15.*Total 04:30.*In 01:45.*Out 03:45.*Total 02:00/)
    expect(within(cells[18]).getByText('06:00')).toBeInTheDocument()
    expect(within(cells[18]).getByText('Night').parentElement).toHaveTextContent('04:30')
    expect(within(cells[18]).getByText('Morning').parentElement).toHaveTextContent('02:00')
    expect(screen.getByText('Monthly total').nextElementSibling).toHaveTextContent('07:15')
    await userEvent.click(cells[18])
    const details = screen.getAllByTestId('attendance-day-timeline')
    expect(within(details[0]).getByText('Total').nextElementSibling).toHaveTextContent('04:30')
    expect(within(details[1]).getByText('Total').nextElementSibling).toHaveTextContent('02:00')
    expect(screen.getByText('Daily total').nextElementSibling).toHaveTextContent('06:00')
    await userEvent.click(cells[19])
    expect(screen.getByText('Daily total').nextElementSibling).toHaveTextContent('01:45')
  })

  it.each(['en', 'ar'])('links the following morning’s checkout to the night shift without adding hours (%s)', async (lang) => {
    i18n.addResourceBundle('ar', 'translation', ar, true, true)
    await i18n.changeLanguage(lang)
    getEmployeeAttendance.mockResolvedValue({ days: [
      day({ shift_code: 'night', first_in_at: '2026-08-19T17:00:00', final_out_at: '2026-08-20T01:14:09' }),
    ] })
    const out = '2026-08-20T05:14:09+04:00'
    getEmployeeAttendanceHistory.mockResolvedValue({ days: [{
      operational_date: '2026-08-20', first_seen_at: out, last_seen_at: out, punch_count: 1,
      punches: [{ occurred_at: out, direction: 'unknown' }],
    }] })
    renderTab()
    const cells = await screen.findAllByTestId('attendance-month-cell')
    expect(cells[18]).toHaveTextContent('08:14')
    expect(cells[19]).toHaveAttribute('data-outcome', 'verified')
    expect(cells[19]).toHaveTextContent(i18n.t('attendance.state.verified'))
    expect(screen.getByTestId('attendance-kpi-shifts-worked')).toHaveTextContent('1')
    expect(cells[19]).toHaveTextContent(i18n.t('attendance.shift.night'))
    expect(cells[19]).toHaveAccessibleName(/05:14.*19/)
    await userEvent.click(cells[19])
    const log = await screen.findByTestId('attendance-device-day')
    expect(log).toHaveTextContent('05:14:09')
    expect(log).toHaveTextContent(i18n.t('attendance.shift.night'))
    expect(screen.queryByText(i18n.t('attendance.tab.seenOnly'))).not.toBeInTheDocument()
    expect(screen.getByText(i18n.t('attendance.hours.day')).nextElementSibling).toHaveTextContent('—')
    expect(screen.getByText(i18n.t('attendance.hours.month')).nextElementSibling).toHaveTextContent('08:14')
  })

  it.each(['en', 'ar'])('shows three green dates, with sick leave starting on the checkout date (%s)', async (lang) => {
    i18n.addResourceBundle('ar', 'translation', ar, true, true)
    await i18n.changeLanguage(lang)
    getEmployeeAttendance.mockResolvedValue({
      calendar_leaves: { '2026-08-20': ['Sick Leave'] },
      days: [
        day({ operational_date: '2026-08-18', shift_code: 'noon', first_in_at: '2026-08-18T09:00:00Z', final_out_at: '2026-08-18T17:00:00Z' }),
        day({ final_out_at: '2026-08-19T09:06:00Z' }),
        day({ case_id: 102, shift_code: 'night', first_in_at: '2026-08-19T17:00:00Z', final_out_at: '2026-08-20T01:14:09Z' }),
      ],
    })
    const out = '2026-08-20T01:14:09Z'
    getEmployeeAttendanceHistory.mockResolvedValue({ days: [{
      operational_date: '2026-08-20', first_seen_at: out, last_seen_at: out, punch_count: 1,
      punches: [{ occurred_at: out, direction: 'out' }],
    }] })
    renderTab()
    const cells = await screen.findAllByTestId('attendance-month-cell')
    for (const cell of cells.slice(17, 20)) expect(cell).toHaveAttribute('data-outcome', 'verified')
    expect(cells[19]).toHaveTextContent(i18n.t('leaves.type.Sick Leave'))
    expect(cells[19]).toHaveTextContent('05:14')
    expect(screen.getByTestId('attendance-kpi-shifts-worked')).toHaveTextContent('3')
    expect(screen.getByText(i18n.t('attendance.hours.month')).nextElementSibling).toHaveTextContent('24:28')
  })

  it.each([false, true])('keeps an excused duty visible once beside a verified checkout (register: %s)', async (registered) => {
    const out = '2026-08-20T01:14:09Z'
    getEmployeeAttendance.mockResolvedValue({
      calendar_leaves: registered ? { '2026-08-20': ['Others'] } : {},
      days: [
        day({ shift_code: 'night', first_in_at: '2026-08-19T17:00:00Z', final_out_at: out }),
        day({ operational_date: '2026-08-20', case_id: 102, presence_state: 'excused_leave',
          leave_label: registered ? 'Others' : null, punch_count: 0, punches: [] }),
      ],
    })
    getEmployeeAttendanceHistory.mockResolvedValue({ days: [{
      operational_date: '2026-08-20', first_seen_at: out, last_seen_at: out, punch_count: 1,
      punches: [{ occurred_at: out, direction: 'out' }],
    }] })
    renderTab()
    const cell = (await screen.findAllByTestId('attendance-month-cell'))[19]
    expect(cell).toHaveAttribute('data-outcome', 'verified')
    expect(within(cell).getByText(i18n.t(registered ? 'attendance.state.leaveOther' : 'attendance.state.leave'))).toBeVisible()
    expect(within(cell).queryByText(i18n.t('leaves.type.Others'))).not.toBeInTheDocument()
  })
  it('previews both shifts without changing the selected day, and dismisses on Escape', async () => {
    const user = userEvent.setup()
    getEmployeeAttendance.mockResolvedValue({ days: [
      day({ operational_date: '2026-08-18', case_id: 100, shift_code: 'noon' }),
      day({ final_out_at: '2026-08-19T09:06:00Z' }),
      day({ case_id: 102, shift_code: 'night', scheduled_start_at: '2026-08-19T17:00:00Z',
        scheduled_end_at: '2026-08-20T01:00:00Z', first_in_at: '2026-08-19T17:02:00Z', final_out_at: '2026-08-20T01:14:09Z' }),
    ] })
    renderTab()
    const cells = await screen.findAllByTestId('attendance-month-cell')
    await user.click(cells[17])
    await user.hover(cells[18])
    const preview = await screen.findByRole('tooltip')
    expect(preview).toHaveTextContent('Morning')
    expect(preview).toHaveTextContent('Night')
    expect(preview).toHaveTextContent('21:00 – 05:00')
    expect(preview).toHaveTextContent('21:02')
    expect(preview).toHaveTextContent('05:14')
    expect(preview).toHaveTextContent('16:26')
    expect(cells[17]).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('attendance-day-timeline')).toHaveTextContent('Noon')
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    await user.click(cells[18])
    expect(screen.getAllByTestId('attendance-day-timeline')).toHaveLength(2)
  })

  it('shows all leave dates in an otherwise empty month, including overlapping leave', async () => {
    getEmployeeAttendance.mockResolvedValue({ days: [], calendar_leaves: {
      '2026-08-04': ['Annual Leave'], '2026-08-05': ['Annual', 'Sick Leave'],
      '2026-08-06': ['National Service'], '2026-08-07': ['National Service'],
      '2026-08-08': ['Others'],
    } })
    renderTab()
    const cells = await screen.findAllByTestId('attendance-month-cell')
    expect(cells[3]).toHaveTextContent('Annual Leave')
    expect(cells[7]).toHaveTextContent(i18n.t('attendance.state.leaveOther'))
    expect(cells[4]).toHaveAccessibleName(/Sick Leave/)
    expect(cells[4]).toHaveTextContent('Annual Leave')
    for (const cell of cells.slice(5, 7)) {
      expect(cell).toHaveTextContent('National Service')
      expect(cell).toHaveAttribute('data-outcome', 'national_service')
    }
    await userEvent.click(cells[4])
    expect(screen.getByText('Annual Leave · Sick Leave')).toBeVisible()
    expect(screen.queryByTestId('attendance-day-timeline')).not.toBeInTheDocument()
    expect(screen.getByTestId('attendance-kpi-absent')).toHaveTextContent('0')
  })

  it('keeps scans alongside sick leave without inventing a shift, and actual hours on a worked leave', async () => {
    getEmployeeAttendance.mockResolvedValue({
      days: [day({ reason_code: 'PUNCH_ON_DAY_OFF', leave_label: 'Sick Leave', final_out_at: '2026-08-19T09:06:00Z' })],
      calendar_leaves: { '2026-08-18': ['Sick Leave'], '2026-08-19': ['Sick Leave'] },
    })
    getEmployeeAttendanceHistory.mockResolvedValue({ days: [
      { ...sighting('2026-08-18'), punches: [{ occurred_at: '2026-08-18T00:52:00Z', direction: 'unknown' },
        { occurred_at: '2026-08-18T09:06:00Z', direction: 'unknown' }] },
      sighting('2026-08-19'),
    ] })
    renderTab()
    const cells = await screen.findAllByTestId('attendance-month-cell')
    expect(cells[17]).toHaveAttribute('data-outcome', 'leave')
    expect(cells[17]).toHaveAccessibleName(/Punches: 2.*04:52/)
    expect(cells[17]).toHaveTextContent('04:52')
    expect(cells[17]).toHaveTextContent('Sick Leave')
    await userEvent.click(cells[17])
    expect(screen.getByTestId('attendance-device-day')).toHaveTextContent('04:52:00')
    expect(cells[18]).toHaveTextContent('Sick Leave')
    expect(cells[18]).toHaveTextContent('08:14')
    expect(cells[18]).toHaveAttribute('data-outcome', 'verified')
    expect(screen.getByTestId('attendance-kpi-shifts-worked')).toHaveTextContent('1')
  })

  it('does not clear a missed morning duty with yesterday’s checkout', async () => {
    const out = '2026-08-20T01:14:09Z'
    getEmployeeAttendance.mockResolvedValue({ days: [
      day({ shift_code: 'night', first_in_at: '2026-08-19T17:00:00Z', final_out_at: out }),
      day({ operational_date: '2026-08-20', case_id: 102, presence_state: 'absent', corrected: true, punch_count: 0, punches: [] }),
    ] })
    getEmployeeAttendanceHistory.mockResolvedValue({ days: [{
      operational_date: '2026-08-20', first_seen_at: out, last_seen_at: out, punch_count: 1,
    }] })
    renderTab()
    const cell = (await screen.findAllByTestId('attendance-month-cell'))[19]
    expect(cell).toHaveAttribute('data-outcome', 'absent')
    expect(cell).toHaveTextContent('05:14')
    expect(cell).toHaveTextContent('Night')
    expect(screen.getByTestId('attendance-kpi-absent')).toHaveTextContent('1')
  })

  it('does not show calendar leave without leave access', async () => {
    hasCapability.mockImplementation((cap) => cap !== 'leaves.view')
    getEmployeeAttendance.mockResolvedValue({ days: [day()], calendar_leaves: { '2026-08-18': ['Sick Leave'] } })
    renderTab()
    const cells = await screen.findAllByTestId('attendance-month-cell')
    expect(cells[17]).toHaveAttribute('data-outcome', 'off')
    expect(cells[17]).not.toHaveAccessibleName(/Sick Leave/)
  })

  it('checks the prior month for a checkout on the first without importing its totals or verdicts', async () => {
    getEmployeeAttendance.mockImplementation(async (_, { from_date }) => ({
      days: from_date === '2026-07-31' ? [day({
        operational_date: '2026-07-31', shift_code: 'night',
        first_in_at: '2026-07-31T17:00:00Z', final_out_at: '2026-08-01T01:00:00Z',
      })] : [],
    }))
    getEmployeeAttendanceHistory.mockResolvedValue({ days: [{
      operational_date: '2026-08-01', first_seen_at: '2026-08-01T01:00:00Z',
      last_seen_at: '2026-08-01T01:00:00Z', punch_count: 1,
    }] })
    renderTab()
    const first = await screen.findByRole('button', { name: /2026-08-01.*Present.*05:00.*Night.*Jul/ })
    expect(first).toBeEnabled()
    expect(screen.getByText('Monthly total').nextElementSibling).toHaveTextContent('—')
    expect(screen.getByTestId('attendance-kpi-shifts-worked')).toHaveTextContent('0')
  })

  it.each([
    ['a scan a second later', '2026-08-20T01:00:01Z', ['2026-08-20T01:00:00Z']],
    ['a cleared checkout', null, ['2026-08-20T01:00:00Z']],
    ['an extra punch', '2026-08-20T01:00:00Z', ['2026-08-20T01:00:00Z', '2026-08-20T08:00:00Z']],
  ] as const)('keeps device evidence visible for %s', async (_, out, scans) => {
    getEmployeeAttendance.mockResolvedValue({ days: [
      day({ shift_code: 'night', first_in_at: '2026-08-19T17:00:00Z', final_out_at: out, corrected: out === null }),
    ] })
    getEmployeeAttendanceHistory.mockResolvedValue({ days: [{
      operational_date: '2026-08-20', first_seen_at: scans[0], last_seen_at: scans.at(-1), punch_count: scans.length,
      punches: scans.map((occurred_at) => ({ occurred_at, direction: 'unknown' })),
    }] })
    renderTab()
    const cell = (await screen.findAllByTestId('attendance-month-cell'))[19]
    expect(cell).toHaveAttribute('data-outcome', scans.length > 1 ? 'verified' : 'seen')
    await userEvent.click(cell)
    expect(screen.getByRole('list', { name: 'Device punches' }).children).toHaveLength(scans.length)
    if (scans.length > 1) expect(cell).toHaveTextContent('Night')
    else expect(cell).toHaveTextContent('Not rostered')
  })

  it('updates an overdue month-end duty until the delayed checkout arrives', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    vi.setSystemTime(new Date('2026-08-31T11:01:00Z'))
    const delayed = day({
      operational_date: '2026-08-31', presence_state: 'unknown', reason_code: 'SYNC_STALE',
      punch_count: 1, punches: [{ occurred_at: '2026-08-31T00:52:00Z', device_name: 'Gate' }],
    })
    getEmployeeAttendance.mockResolvedValueOnce({ days: [delayed] }).mockResolvedValue({
      days: [day({ operational_date: '2026-08-31', final_out_at: '2026-08-31T09:06:00Z' })],
    })
    renderTab()
    const cell = (await screen.findAllByTestId('attendance-month-cell'))[30]
    expect(cell).toHaveAccessibleName(/Out —.*Total —/)
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    await waitFor(() => expect(cell).toHaveAccessibleName(/Out 13:06.*Total 08:14/))
    expect(screen.getByText('Monthly total').nextElementSibling).toHaveTextContent('08:14')
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
    expect(getEmployeeAttendance).toHaveBeenCalledTimes(2)
  })

  it('waits for delayed absence coverage without repeatedly fetching old unresolved duties', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    vi.setSystemTime(new Date('2026-09-01T01:00:00Z'))
    const missing = { punch_count: 0, punches: [], presence_state: 'unknown', absence_verifiable: false }
    const old = day({ ...missing, operational_date: '2026-08-01' })
    const recent = day({ ...missing, operational_date: '2026-08-31' })
    getEmployeeAttendance.mockResolvedValueOnce({ days: [old, recent] }).mockResolvedValue({
      days: [old, { ...recent, absence_verifiable: true }],
    })
    renderTab()
    const cells = await screen.findAllByTestId('attendance-month-cell')
    expect(cells[30]).toHaveAttribute('data-outcome', 'pending')
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    await waitFor(() => expect(cells[30]).toHaveAttribute('data-outcome', 'absent'))
    expect(cells[0]).toHaveAttribute('data-outcome', 'pending')
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
    expect(getEmployeeAttendance).toHaveBeenCalledTimes(2)
  })

  it('ticks active elapsed separately from completed hours and judges no-shows only at shift end', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    vi.setSystemTime(new Date('2026-08-19T03:01:00Z'))
    getEmployeeAttendance.mockResolvedValue({
      days: [
        day({ first_in_at: '2026-08-19T01:00:00Z', final_out_at: '2026-08-19T02:45:00Z' }),
        day({
          case_id: 102, shift_code: 'noon', presence_state: 'on_duty',
          scheduled_start_at: '2026-08-19T02:55:00Z', scheduled_end_at: '2026-08-19T03:03:00Z',
          first_in_at: '2026-08-19T02:59:00Z',
          punch_count: 1,
          punches: [{ occurred_at: '2026-08-19T02:59:00Z', device_name: 'Main Gate' }],
        }),
        day({
          case_id: 103, shift_code: 'night', presence_state: 'scheduled',
          scheduled_start_at: '2026-08-19T02:55:00Z', scheduled_end_at: '2026-08-19T03:03:00Z',
          absence_due_at: '2026-08-19T03:03:00Z',
          absence_verifiable: true,
          punch_count: 0,
          punches: [],
        }),
      ],
    })
    renderTab()
    const cells = await screen.findAllByTestId('attendance-month-cell')
    expect(cells[18]).toHaveAccessibleName(/Total 01:45.*In 06:59.*Out —.*Total 00:02.*Live/)
    expect(within(cells[18]).getByText('Total').closest('span')).toHaveTextContent('01:45')
    expect(within(cells[18]).getByText('Noon').parentElement).toHaveTextContent(/Live.*00:02/)
    expect(within(cells[18]).getByText('Night').parentElement).toHaveTextContent('No punch recorded')
    expect(cells[18]).toHaveAttribute('data-outcome', 'verified')
    await userEvent.click(cells[18])
    const active = within(screen.getAllByTestId('attendance-day-timeline')[1])
    expect(active.getByText('Total').nextElementSibling).toHaveTextContent(/00:02.*Live/)
    expect(screen.getByText('Daily total').nextElementSibling).toHaveTextContent('01:45')
    expect(screen.getByText('Monthly total').nextElementSibling).toHaveTextContent('01:45')
    act(() => { vi.advanceTimersByTime(60_000) })
    expect(active.getByText('Total').nextElementSibling).toHaveTextContent(/00:03.*Live/)
    act(() => { vi.advanceTimersByTime(60_000) })
    expect(active.getByText('Total').nextElementSibling).toHaveTextContent('—')
    expect(active.queryByText('Live')).not.toBeInTheDocument()
    expect(active.getByText('Out').nextElementSibling).toHaveTextContent('—')
    expect(cells[18]).toHaveAttribute('data-outcome', 'absent')
  })

  it('excludes ended-service and unspecified categories from shift displays and hours', async () => {
    getEmployeeAttendance.mockResolvedValue({
      days: [
        day({ first_in_at: '2026-08-19T01:00:00Z', final_out_at: '2026-08-19T02:45:00Z' }),
        day({
          operational_date: '2026-08-20', case_id: 102, shift_code: 'منتهي الخدمة',
          first_in_at: '2026-08-20T01:00:00Z', final_out_at: '2026-08-20T02:45:00Z',
        }),
        day({
          operational_date: '2026-08-21', case_id: 103, shift_code: 'غير محدد',
          first_in_at: '2026-08-21T01:00:00Z', final_out_at: '2026-08-21T02:45:00Z',
        }),
      ],
      habits: [
        { shift_code: 'morning', sample_days: 9, arrival_typical_offset: -7, suggested_shift_code: 'غير محدد' },
        { shift_code: 'منتهي الخدمة', sample_days: 9, arrival_typical_offset: -7 },
      ],
    })
    renderTab()
    const cells = await screen.findAllByTestId('attendance-month-cell')
    expect(cells[19]).toBeDisabled()
    expect(cells[20]).toBeDisabled()
    expect(screen.getByTestId('attendance-kpi-shifts-worked')).toHaveTextContent('1')
    expect(screen.getByText('Monthly total').nextElementSibling).toHaveTextContent('01:45')
    expect(screen.queryByText(/منتهي الخدمة|غير محدد/)).not.toBeInTheDocument()
  })

  it('never substitutes the scheduled end for a missing Out', async () => {
    getEmployeeAttendance.mockResolvedValue({
      days: [day({
        punch_count: 1,
        punches: [{ occurred_at: '2026-08-19T00:52:00Z', device_name: 'Main Gate' }],
      })],
    })
    renderTab()
    const cells = await screen.findAllByTestId('attendance-month-cell')
    expect(cells[18]).toHaveAccessibleName(/In 04:52.*Out —/)
    await userEvent.click(cells[18])
    const detail = await screen.findByTestId('attendance-day-timeline')
    expect(within(detail).getByText('Out').nextElementSibling).toHaveTextContent('—')
  })

  it('opens the shared correction with the selected employee, date and shift', async () => {
    renderTab()
    const cells = await screen.findAllByTestId('attendance-month-cell')
    await userEvent.click(cells[18])
    const trigger = screen.getByRole('button', { name: /Correct attendance: Ahmed Ali, 2026-08-19, Morning/i })
    await userEvent.click(trigger)
    expect(screen.getByRole('dialog', { name: 'Quick correction' })).toHaveTextContent('Ahmed Ali · 101 · morning')
  })

  it('hides correction without its capability while retaining readable attendance', async () => {
    hasCapability.mockImplementation((cap) => cap !== 'workforce.attendance.correct')
    renderTab()
    const cells = await screen.findAllByTestId('attendance-month-cell')
    await userEvent.click(cells[18])
    expect(screen.getByTestId('attendance-day-timeline')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Correct attendance/ })).not.toBeInTheDocument()
    expect(screen.queryByTestId('attendance-correct-trigger')).not.toBeInTheDocument()
  })

  it('offers a separately named correction for each case of a two-shift day', async () => {
    getEmployeeAttendance.mockResolvedValue({
      days: [day(), day({ case_id: 102, shift_code: 'night' })],
    })
    renderTab()
    const cells = await screen.findAllByTestId('attendance-month-cell')
    await userEvent.click(cells[18])
    expect(screen.getAllByTestId('attendance-correct-trigger')).toHaveLength(2)
    expect(screen.getByRole('button', { name: /Correct attendance:.*Morning/i })).toBeInTheDocument()
    const night = screen.getByRole('button', { name: /Correct attendance:.*Night/i })
    await userEvent.click(night)
    expect(screen.getByRole('dialog', { name: 'Quick correction' })).toHaveTextContent('102 · night')
  })

  it('names month navigation buttons and includes the shared off-day legend', async () => {
    renderTab()
    await screen.findByTestId('attendance-month-grid')
    expect(screen.getByRole('button', { name: 'Previous month' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Next month' })).toBeInTheDocument()
    expect(screen.getByText('Status legend')).toBeInTheDocument()
  })

  it('does not offer a correction for a day without a case', async () => {
    getEmployeeAttendance.mockResolvedValue({ days: [day({ case_id: null })] })
    renderTab()
    const cells = await screen.findAllByTestId('attendance-month-cell')
    await userEvent.click(cells[18])
    expect(screen.getByTestId('attendance-day-timeline')).toBeInTheDocument()
    expect(screen.queryByTestId('attendance-correct-trigger')).not.toBeInTheDocument()
  })

  it('translates state, subtype and month controls in Arabic and isolates punch times', async () => {
    i18n.addResourceBundle('ar', 'translation', ar, true, true)
    await i18n.changeLanguage('ar')
    getEmployeeAttendance.mockResolvedValue({
      days: [
        day(),
        day({
          operational_date: '2026-08-20',
          case_id: 102,
          presence_state: 'excused_leave',
          leave_kind: 'national_service',
          punch_count: 0,
          punches: [],
        }),
        day({
          operational_date: '2026-08-21',
          case_id: 103,
          presence_state: 'excused_leave',
          leave_kind: 'other',
          leave_label: 'Hajj Leave',
          punch_count: 0,
          punches: [],
        }),
      ],
    })
    renderTab()
    const cells = await screen.findAllByTestId('attendance-month-cell')
    expect(screen.getByRole('button', { name: 'الشهر السابق' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'الشهر التالي' })).toBeInTheDocument()
    expect(within(cells[19]).getByText('الخدمة الوطنية')).toBeInTheDocument()
    expect(within(cells[20]).getByText(/إجازة حج/)).toBeInTheDocument()
    expect(within(cells[18]).getByText('04:52')).toHaveAttribute('dir', 'ltr')
    await userEvent.click(cells[18])
    const detail = await screen.findByTestId('attendance-day-timeline')
    expect(within(detail).getByText('دخول').nextElementSibling).toHaveTextContent('04:52')
    expect(within(detail).getByText('خروج').nextElementSibling).toHaveTextContent('—')
    const total = within(detail).getByText(i18n.t('attendance.hours.total'))
    expect(total).toHaveTextContent(/[\p{Script=Arabic}]/u)
    expect(total.nextElementSibling?.firstElementChild).toHaveAttribute('dir', 'ltr')
  })

  it('shows the device record for a month the roster never covered', async () => {
    // January: no schedule existed, but BioTime holds the punches. The month must
    // not read as an empty life, and nothing there may be called late or absent.
    const user = userEvent.setup()
    getEmployeeAttendance.mockResolvedValue({
      employee_id: 'G-9001',
      from_date: '2026-01-01',
      to_date: '2026-01-31',
      days: [],
    })
    getEmployeeAttendanceHistory.mockResolvedValue({
      employee_id: 'G-9001',
      provider_code: 'biotime',
      external_employee_code: '9001',
      from_date: '2026-01-01',
      to_date: '2026-01-31',
      linked: true,
      truncated: false,
      days: [
        {
          operational_date: '2026-01-05',
          first_seen_at: '2026-01-05T02:34:00Z',
          last_seen_at: '2026-01-05T11:12:00Z',
          punch_count: 3,
          devices: ['Main Gate'],
          punches: [
            { occurred_at: '2026-01-05T02:34:00Z', device_name: 'Main Gate', direction: 'unknown' },
            { occurred_at: '2026-01-05T05:00:00Z', device_name: 'Staff Gate', direction: 'unknown' },
            { occurred_at: '2026-01-05T11:12:00Z', device_name: 'Main Gate', direction: 'out' },
          ],
        },
      ],
    })

    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <AttendanceTab employeeId="G-9001" initialMonth="2026-01-05" />
        </MemoryRouter>
      </QueryClientProvider>,
    )

    await waitFor(() => expect(screen.getByTestId('attendance-month-grid')).toBeInTheDocument())
    const cells = screen.getAllByTestId('attendance-month-cell')
    const seen = cells.filter((cell) => cell.dataset.outcome === 'seen')
    expect(seen).toHaveLength(1)

    await user.click(seen[0])
    const panel = await screen.findByTestId('attendance-seen-only-day')
    // Site wall time: 02:34Z is 06:34 in Asia/Dubai.
    expect(panel).toHaveTextContent('06:34')
    expect(panel).toHaveTextContent('15:12')
    expect(panel).toHaveTextContent('Main Gate')
    expect(panel).toHaveTextContent('09:00:00')
    expect(within(panel).getAllByRole('listitem')).toHaveLength(3)
    // Sightings are evidence, not a verified pair or completed hours.
    expect(screen.queryByTestId('attendance-day-timeline')).not.toBeInTheDocument()
    expect(screen.getByText('Daily total').nextElementSibling).toHaveTextContent('—')
    expect(screen.getByText('Monthly total').nextElementSibling).toHaveTextContent('—')
  })

  it('says so when the person is on no attendance device', async () => {
    getEmployeeAttendance.mockResolvedValue({
      employee_id: 'G-9001',
      from_date: '2026-08-01',
      to_date: '2026-08-31',
      days: [],
    })
    getEmployeeAttendanceHistory.mockResolvedValue({
      employee_id: 'G-9001',
      provider_code: 'biotime',
      external_employee_code: null,
      from_date: '2026-08-01',
      to_date: '2026-08-31',
      linked: false,
      truncated: false,
      days: [],
    })

    renderTab()

    await waitFor(() => expect(screen.getByText(/Not enrolled on any/i)).toBeInTheDocument())
  })

  it('renders the empty state for a month with no scheduled attendance', async () => {
    getEmployeeAttendance.mockResolvedValue({
      employee_id: 'G-9001',
      from_date: '2026-08-01',
      to_date: '2026-08-31',
      days: [],
    })

    renderTab()

    await waitFor(() =>
      expect(screen.getByText(/No scheduled attendance/i)).toBeInTheDocument(),
    )
  })

  it('bands the whole device record by month, and each band selects its month', async () => {
    const yearStart = '2026-01-01'
    // The provider holds months the roster never covered. Those months are the
    // whole point of the band: they are what gets checked against the device.
    getEmployeeAttendanceHistory.mockImplementation(
      async (_employeeId: string, params: { from_date: string; to_date: string }) => ({
        employee_id: 'G-9001',
        provider_code: 'biotime',
        external_employee_code: '9001',
        from_date: params.from_date,
        to_date: params.to_date,
        linked: true,
        truncated: false,
        days:
          params.from_date === yearStart
            ? [
                sighting('2026-02-13'),
                sighting('2026-02-14'),
                sighting('2026-03-02'),
                sighting('2026-08-19'),
              ]
            : [],
      }),
    )

    renderTab()

    const band = await screen.findByTestId('attendance-record-band')
    const months = within(band).getAllByRole('button')
    expect(months).toHaveLength(3)
    expect(months[0]).toHaveTextContent('2')
    expect(months[1]).toHaveTextContent('1')

    await userEvent.click(screen.getByRole('button', { name: i18n.t('attendance.tab.previousMonth') }))

    await waitFor(() =>
      expect(within(band).getAllByRole('button')).toHaveLength(3),
    )

    const recordToDates = getEmployeeAttendanceHistory.mock.calls
      .filter(([, params]) => params.from_date === yearStart)
      .map(([, params]) => params.to_date)
    expect(new Set(recordToDates).size).toBe(1)

    await userEvent.click(months[0])

    await waitFor(() =>
      expect(getEmployeeAttendance).toHaveBeenCalledWith('G-9001', {
        from_date: '2026-02-01',
        to_date: '2026-02-28',
      }),
    )
  })

  it('states the learned habit and flags a roster that disagrees with it', async () => {
    getEmployeeAttendance.mockResolvedValue({
      employee_id: 'G-9001',
      from_date: '2026-08-01',
      to_date: '2026-08-31',
      days: [day()],
      habits: [
        {
          shift_code: 'morning',
          sample_days: 25,
          arrival_typical_offset: -20,
          departure_typical_offset: 10,
          suggested_shift_code: 'morning',
        },
      ],
    })

    renderTab()

    const habits = await screen.findByTestId('attendance-habits')
    expect(habits).toHaveTextContent('20m before start')
    expect(habits).toHaveTextContent('10m after end')
    expect(habits).toHaveTextContent('25 days observed')
    expect(await screen.findByText(/fit the morning shift/i)).toBeInTheDocument()
  })

  it('says so when the device saw punches the duty never counted', async () => {
    // The trust question in one line: the provider recorded four events, our
    // attribution claimed two. The gap is what an operator needs to see.
    getEmployeeAttendanceHistory.mockImplementation(
      async (_employeeId: string, params: { from_date: string; to_date: string }) => ({
        employee_id: 'G-9001',
        provider_code: 'biotime',
        external_employee_code: '9001',
        from_date: params.from_date,
        to_date: params.to_date,
        linked: true,
        truncated: false,
        days: [{ ...sighting('2026-08-19'), punch_count: 4 }],
      }),
    )

    renderTab()

    const cells = await screen.findAllByTestId('attendance-month-cell')
    await userEvent.click(cells[18])

    const note = await screen.findByTestId('attendance-unattributed')
    expect(note).toHaveTextContent('4 punches')
    expect(note).toHaveTextContent('2 counted')
  })

  it.each(['en', 'ar'])('shows the calendar log only once across overlapping duties and a correction (%s)', async (lang) => {
    i18n.addResourceBundle('ar', 'translation', ar, true, true)
    await i18n.changeLanguage(lang)
    getEmployeeAttendance.mockResolvedValue({ days: [
      day({ reason_code: 'PUNCH_ON_DAY_OFF', leave_label: 'Sick Leave', final_out_at: '2026-08-19T09:06:00Z' }),
      day({ case_id: 102, corrected: true, presence_state: 'absent', first_in_at: null }),
    ] })
    getEmployeeAttendanceHistory.mockImplementation(async (_, params) => ({
      linked: true, provider_unavailable: true, truncated: false,
      days: params.detail ? [{ ...sighting('2026-08-19'), punch_count: 3, punches: [
        { occurred_at: '2026-08-19T00:52:12Z', device_name: 'Gate', direction: 'in' },
        { occurred_at: '2026-08-19T00:52:12Z', device_name: 'Gate', direction: 'unknown' },
        { occurred_at: '2026-08-19T15:30:01Z', device_name: 'Remote', direction: 'out' },
      ] }] : [],
    }))
    renderTab()
    await userEvent.click((await screen.findAllByTestId('attendance-month-cell'))[18])
    const device = await screen.findByTestId('attendance-device-day')
    expect(within(device).getAllByText('04:52:12')).toHaveLength(2)
    expect(within(device).getByText('19:30:01')).toHaveAttribute('dir', 'ltr')
    expect(device).toHaveTextContent(i18n.t('attendance.tab.out'))
    expect(screen.getByText(i18n.t('attendance.tab.deviceUnavailable'))).toBeVisible()
    const [worked, corrected] = screen.getAllByTestId('attendance-day-timeline')
    expect(worked).toHaveTextContent(i18n.t('attendance.state.verified'))
    expect(worked).toHaveTextContent(i18n.t('leaves.type.Sick Leave'))
    expect(within(worked).queryByTestId('attendance-day-grace')).not.toBeInTheDocument()
    expect(within(worked).queryByTestId('attendance-day-absence')).not.toBeInTheDocument()
    expect(worked).toHaveTextContent('08:14')
    expect(within(corrected).getByText(i18n.t('attendance.tab.in')).nextElementSibling).toHaveTextContent('—')
  })

  it('keeps individual scans visible on a holiday and warns about a limited provider read', async () => {
    getEmployeeAttendance.mockResolvedValue({ days: [day({
      presence_state: 'off', reason_code: 'OFFICE_PUBLIC_HOLIDAY', shift_code: 'office_day',
      punch_count: 0, punches: [], first_in_at: null,
    })] })
    getEmployeeAttendanceHistory.mockResolvedValue({ linked: true, truncated: true, days: [{
      ...sighting('2026-08-19'), punch_count: 1,
      punches: [{ occurred_at: '2026-08-19T03:01:01Z', device_name: 'Gate', direction: 'out' }],
    }] })
    renderTab()
    await userEvent.click((await screen.findAllByTestId('attendance-month-cell'))[18])
    expect(await screen.findByTestId('attendance-device-day')).toHaveTextContent('07:01:01')
    expect(screen.getByText(i18n.t('attendance.tab.deviceTruncated'))).toBeVisible()
    expect(screen.getByText('Daily total').nextElementSibling).toHaveTextContent('—')
    expect(screen.queryByText('Not rostered')).not.toBeInTheDocument()
  })

  it('never fetches without the capabilities', async () => {
    hasCapability.mockReturnValue(false)

    renderTab()

    await waitFor(() => expect(getEmployeeAttendance).not.toHaveBeenCalled())
  })
})
