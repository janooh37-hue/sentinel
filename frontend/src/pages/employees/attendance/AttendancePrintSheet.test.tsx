import { act, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from 'i18next'

import type { SessionUser } from '@/lib/api'
import { AuthContext } from '@/lib/authContext'
import ar from '@/locales/ar.json'

import { AttendancePrintSheet } from './AttendancePrintSheet'
import type { AttendanceRow } from './attendanceModel'
import { EMPTY_FILTER } from './attendanceModel'

// 19 Aug 2026 is the rotation's double day: one company works the morning and
// another the night, which is the case a printed register must never collapse.
const MORNING_START = '2026-08-19T01:00:00'
const MORNING_END = '2026-08-19T09:00:00'
const NIGHT_START = '2026-08-19T17:00:00'
const NIGHT_END = '2026-08-20T01:00:00'

function row(overrides: Partial<AttendanceRow> = {}): AttendanceRow {
  return {
    case_id: 1,
    corrected: false,
    cover_outgoing: false,
    employee_id: 'G9001',
    name_en: 'Ahmed Al Mansoori',
    name_ar: 'أحمد المنصوري',
    department: 'الأمن',
    duty_unit: 'السرية الثانية',
    duty_post: 'البوابة الرئيسية',
    crew_code: 'crew_2',
    shift_code: 'morning',
    presence_state: 'completed',
    reason_code: null,
    scheduled_start_at: MORNING_START,
    scheduled_end_at: MORNING_END,
    first_punch_at: '2026-08-19T00:52:00',
    last_punch_at: '2026-08-19T09:06:00',
    punch_count: 2,
    late_minutes: 0,
    grace_minutes: 30,
    absence_due_at: MORNING_END,
    absence_verifiable: true,
    judgment_due_at: '2026-08-19T11:00:00',
    on_leave: false,
    ...overrides,
  }
}

const ROWS: AttendanceRow[] = [
  row(),
  // 22 minutes after a 05:00 start, inside the 30-minute allowance: Present.
  row({
    employee_id: 'G9002',
    name_en: 'Salem Obaid',
    late_minutes: 22,
    first_punch_at: '2026-08-19T01:22:00',
  }),
  row({
    employee_id: 'G9003',
    name_en: 'Faisal Hamad',
    duty_post: 'التفتيش',
    late_minutes: 47,
    first_punch_at: '2026-08-19T01:47:00',
  }),
  row({
    employee_id: 'G9004',
    name_en: 'Rashid Khalfan',
    duty_post: 'التفتيش',
    punch_count: 0,
    first_punch_at: null,
    last_punch_at: null,
    presence_state: 'scheduled',
  }),
  // One punch on a duty whose match window has already closed (the default
  // `judgment_due_at` is 11:00Z, the pinned clock is 12:00Z): a hole in the
  // record rather than a person who did not come.
  row({
    employee_id: 'G9006',
    name_en: 'Obaid Saif',
    duty_post: 'التفتيش',
    punch_count: 1,
    last_punch_at: null,
    presence_state: 'on_duty',
  }),
  // The night duty has not started at the pinned clock, so it is neither late
  // nor absent — it is not yet judged, and the sheet has to say so.
  row({
    employee_id: 'G9005',
    name_en: 'Night Person',
    shift_code: 'night',
    duty_unit: 'السرية الثالثة',
    scheduled_start_at: NIGHT_START,
    scheduled_end_at: NIGHT_END,
    absence_due_at: NIGHT_END,
    judgment_due_at: '2026-08-20T03:00:00',
    punch_count: 0,
    first_punch_at: null,
    last_punch_at: null,
    presence_state: 'scheduled',
  }),
]

const USER = {
  id: 1,
  email: 'ops@gssg.local',
  employee_id: 'G9100',
  name_en: 'A. Alhamadi',
  name_ar: 'أ. الحمادي',
  position: 'Operations',
  department: 'Operations',
  photo_url: null,
  role: 'manager',
  status: 'active',
  is_admin: false,
  is_manager: true,
  has_signature: false,
} as SessionUser

function sheet(props: Partial<React.ComponentProps<typeof AttendancePrintSheet>> = {}) {
  return (
    <AuthContext.Provider
      value={{
        user: USER,
        status: 'authed',
        login: vi.fn(),
        logout: vi.fn(),
        refetch: vi.fn(),
        setUser: vi.fn(),
      }}
    >
      <AttendancePrintSheet
        rows={ROWS}
        now={new Date('2026-08-19T12:00:00Z')}
        operationalDate="2026-08-19"
        shiftCode={null}
        search=""
        filter={EMPTY_FILTER}
        company={null}
        totalRows={ROWS.length}
        {...props}
      />
    </AuthContext.Provider>
  )
}

function renderSheet(props: Partial<React.ComponentProps<typeof AttendancePrintSheet>> = {}) {
  return render(sheet(props))
}

beforeEach(() => {
  // The stamp is real wall-clock time, so it needs a pinned clock to assert.
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-08-19T12:00:00Z'))
})

afterEach(async () => {
  await act(() => i18n.changeLanguage('en'))
  vi.useRealTimers()
})

describe('AttendancePrintSheet', () => {
  it.each(['en', 'ar'])('prints office duty as a workplace with hours, not a second shift label in %s', async (language) => {
    i18n.addResourceBundle('ar', 'translation', ar, true, true)
    await act(() => i18n.changeLanguage(language))
    const office = 'الدوام الرسمي'
    renderSheet({
      company: office,
      shiftCode: 'office_day',
      rows: [row({
        duty_unit: office, shift_code: 'office_day',
        scheduled_start_at: '2026-08-19T03:00:00Z', scheduled_end_at: '2026-08-19T11:00:00Z',
      })],
    })
    const band = screen.getByText('07:00 – 15:00').closest('tr')
    expect(band?.textContent?.match(/الدوام الرسمي/g)).toHaveLength(1)
    expect(band).not.toHaveTextContent('Office')
    expect(screen.getByTestId('attendance-print-declaration')).toHaveTextContent(i18n.t('attendance.print.officeHours'))
  })

  it.each(['en', 'ar'])('keeps the Friday duty label and shorter office hours in %s', async (language) => {
    i18n.addResourceBundle('ar', 'translation', ar, true, true)
    await act(() => i18n.changeLanguage(language))
    renderSheet({
      operationalDate: '2026-08-21',
      shiftCode: 'friday_duty',
      rows: [row({
        duty_unit: 'الدوام الرسمي', shift_code: 'friday_duty', crew_code: 'office',
        scheduled_start_at: '2026-08-21T03:00:00', scheduled_end_at: '2026-08-21T07:30:00',
      })],
    })
    const band = screen.getByText('07:00 – 11:30').closest('tr')
    expect(band).toHaveTextContent('الدوام الرسمي')
    expect(band).toHaveTextContent(i18n.t('attendance.shift.friday_duty'))
    expect(screen.getByRole('table')).toHaveTextContent(i18n.t('attendance.print.officeAssigned'))
  })

  it('prints the shift name and its working window for each rotation', () => {
    renderSheet()

    // The defect: names printed, shift and window did not.
    expect(screen.getByText('05:00 – 13:00').closest('tr')).toHaveTextContent('Morning')
    expect(screen.getByText('21:00 – 05:00').closest('tr')).toHaveTextContent('Night')
    const unit = screen.getAllByTestId('attendance-print-unit')[0]
    const morning = screen.getByText('05:00 – 13:00').closest('table')
    const night = screen.getByText('21:00 – 05:00').closest('table')
    expect(morning).toContainElement(unit)
    expect(morning).not.toBe(night)
    expect(morning).toHaveTextContent('Ahmed Al Mansoori')
    expect(night).not.toHaveTextContent('Ahmed Al Mansoori')
  })

  it('carries the PROTECT logo and the provenance line on the sheet', () => {
    const { container } = renderSheet()

    const logo = container.querySelector('img')
    expect(logo).toHaveAttribute('src', '/brand/protect-logo.png')
    expect(logo).toHaveAttribute('alt', 'PROTECT')

    for (const link of screen.getAllByRole('link')) {
      expect(link.getAttribute('href')).toContain('/employees/attendance?date=2026-08-19')
    }
    expect(screen.getAllByTestId('attendance-print-stamp')[0]).toHaveTextContent('19 Aug 2026, 16:00')
    // The G-number, not the name: it is what a query about the printout is filed
    // under, and two men on this roster can share a name.
    expect(screen.getAllByText('G9100')[0]).toBeInTheDocument()
  })

  it('still prints the register when no operator is signed in', () => {
    // `useAuth` throws without a provider. The operator's name is one courtesy
    // line in the footer, so requiring the provider would make the whole
    // register unmountable for it — the line goes, the sheet stays.
    render(
      <AttendancePrintSheet
        rows={ROWS}
        now={new Date('2026-08-19T12:00:00Z')}
        operationalDate="2026-08-19"
        shiftCode={null}
        search=""
        filter={EMPTY_FILTER}
        company={null}
        totalRows={ROWS.length}
      />,
    )

    expect(screen.getByText('05:00 – 13:00').closest('tr')).toHaveTextContent('Morning')
    expect(screen.queryByText('By')).not.toBeInTheDocument()
  })
  it('re-stamps the printed time when the dialog opens', () => {
    renderSheet()
    expect(screen.getAllByTestId('attendance-print-stamp')[0]).toHaveTextContent('16:00')

    // The page is a wall-mounted dashboard on some desks: a stamp captured at
    // mount would put the wrong hour on paper printed later.
    vi.setSystemTime(new Date('2026-08-19T15:30:00Z'))
    act(() => window.dispatchEvent(new Event('beforeprint')))

    expect(screen.getAllByTestId('attendance-print-stamp')[0]).toHaveTextContent('19:30')
  })

  it(
    'declares both tiers, scopes, row coverage and the snapshot time',
    () => {
      renderSheet({
        filter: { who: 'left', states: ['late', 'unpaired'], corrected: true },
        company: 'Alpha',
        shiftCode: 'morning',
        search: 'rashid',
        rows: [row({ late_minutes: 47, corrected: true, final_out_at: MORNING_END })],
      })
      const declaration = screen.getByTestId('attendance-print-declaration')
      expect(declaration).toHaveTextContent('Filtered: People: Left')
      expect(declaration).toHaveTextContent('Row status: Late, Single punch')
      expect(declaration).toHaveTextContent('Corrected · Company: Alpha · Morning · search "rashid"')
      expect(declaration).toHaveTextContent('1 of 6 rows · as of 16:00')
      expect(declaration.querySelectorAll('bdi[dir="ltr"]')).toHaveLength(3)
      expect(within(declaration).getByText('rashid')).toHaveAttribute('dir', 'auto')
      const source = screen.getByRole('link').getAttribute('href')
      expect(source).toContain('who=left')
      expect(source).toContain('state=late%2Cunpaired')
      expect(source).toContain('corrected=1')
      expect(source).toContain('company=Alpha')
      expect(source).toContain('shift=morning')
    },
  )

  it('declares All rows on an unfiltered register', () => {
    renderSheet()

    const declarations = screen.getAllByTestId('attendance-print-declaration')
    expect(declarations).toHaveLength(screen.getAllByRole('table').length)
    for (const declaration of declarations) {
      expect(declaration).toHaveTextContent('All rows · Company: All companies · 6 of 6 rows · as of 16:00')
      expect(declaration.querySelectorAll('bdi[dir="ltr"]')).toHaveLength(3)
      expect(declaration).not.toHaveTextContent('Filtered')
    }
  })

  it.each([
    ['Alpha', 'Alpha'],
    ['__unassigned__', 'Unassigned'],
    ['العنصر النسائي', 'Female Staff'],
  ])('declares company-only scope %s as filtered without claiming a tier filter', (company, label) => {
    renderSheet({ company, rows: [row({ duty_unit: company === '__unassigned__' ? null : company })] })

    const declaration = screen.getByTestId('attendance-print-declaration')
    expect(declaration).toHaveTextContent(`Filtered · Company: ${label} · 1 of 6 rows`)
    expect(declaration).not.toHaveTextContent('People:')
    expect(declaration).not.toHaveTextContent('Row status:')
  })

  it.each([
    ['company', { company: 'Alpha' }, 'Company: Alpha'],
    ['shift', { shiftCode: 'morning' }, 'Morning'],
    ['search', { search: 'Ahmed' }, 'search "Ahmed"'],
  ] as const)('declares an active %s filter even when every row matches', (_scope, props, clause) => {
    renderSheet({ rows: [row({ duty_unit: 'Alpha' })], totalRows: 1, ...props })

    const declaration = screen.getByTestId('attendance-print-declaration')
    expect(declaration).toHaveTextContent(/^Filtered ·/)
    expect(declaration).toHaveTextContent(`${clause} · 1 of 1 row`)
  })

  it('declares a partial register as filtered even with no active filter', () => {
    renderSheet({ rows: [row()] })

    expect(screen.getByTestId('attendance-print-declaration')).toHaveTextContent(
      'Filtered · Company: All companies · 1 of 6 rows',
    )
  })

  it('declares Arabic company-only scope as filtered', async () => {
    i18n.addResourceBundle('ar', 'translation', ar, true, true)
    await act(() => i18n.changeLanguage('ar'))
    renderSheet({ company: 'السرية الثانية', rows: [row()] })

    expect(screen.getByTestId('attendance-print-declaration')).toHaveTextContent(
      'مُرشَّح · السرية: السرية الثانية · الصفوف: 1 من 6',
    )
  })

  it('isolates Arabic declaration counts, time and the search query without English fallbacks', async () => {
    i18n.addResourceBundle('ar', 'translation', ar, true, true)
    await act(() => i18n.changeLanguage('ar'))
    renderSheet({
      filter: { who: 'left', states: ['late'], corrected: false },
      company: 'السرية الثانية',
      search: 'Salem',
      rows: [row()],
    })

    const declaration = screen.getByTestId('attendance-print-declaration')
    expect(declaration).toHaveTextContent('مُرشَّح: الموظفون: غادروا')
    expect(declaration).toHaveTextContent('حالة الصف: متأخر')
    expect(declaration).toHaveTextContent('السرية: السرية الثانية')
    expect(declaration).toHaveTextContent('الصفوف: 1 من 6')
    expect(declaration).toHaveTextContent('حتى 16:00')
    expect(Array.from(declaration.querySelectorAll('bdi[dir="ltr"]'), (value) => value.textContent)).toEqual(['1', '6', '16:00'])
    expect(within(declaration).getByText('Salem')).toHaveAttribute('dir', 'auto')
  })

  it('dates the overnight snapshot and prints the applicable grace for each late arrival', () => {
    renderSheet({
      now: new Date('2026-08-19T22:00:00Z'),
      rows: [15, 30].map((grace) => row({
        employee_id: `G${grace}`, grace_minutes: grace, late_minutes: 42,
        first_punch_at: '2026-08-19T01:42:00Z',
      })),
    })
    const snapshot = screen.getByTestId('attendance-print-declaration')
    expect(snapshot).toHaveTextContent('02:00')
    expect(snapshot).toHaveTextContent('20 Aug 2026')
    for (const grace of [15, 30]) {
      const line = screen.getByText(`G${grace}`).closest('tr')
      expect(line).toHaveTextContent(`+${42 - grace}`)
      expect(line).toHaveTextContent(i18n.t('attendance.tab.grace', { minutes: grace }))
    }
  })

  it('counts only review cases on each printed section, including early exits', () => {
    renderSheet({
      decisionIds: new Set([42, 99]),
      rows: [
        row({ case_id: 42, early_exit_minutes: 30, final_out_at: '2026-08-19T08:30:00Z' }),
        row({ case_id: 43, shift_code: 'night', scheduled_start_at: NIGHT_START, scheduled_end_at: NIGHT_END }),
      ],
    })
    const counts = screen.getAllByText(i18n.t('attendance.print.exceptions'))
    expect(counts.map((label) => label.nextElementSibling?.textContent)).toEqual(['1', '0'])
  })

  it('prints each verdict in words beside explicit In, Out and Total fields', () => {
    renderSheet()

    const people = screen.getAllByTestId('attendance-print-person')
    const text = people.map((person) => person.textContent).join(' ')
    expect(text).toContain('04:52')
    expect(screen.getByText('Salem Obaid').closest('tr')).toHaveTextContent('Present')
    expect(text).toContain('+17')
    expect(text).toContain('Absent')
    expect(text).toContain(i18n.t('attendance.state.unpaired'))
    expect(text).toContain(i18n.t('attendance.state.pending'))
    for (const name of ['In', 'Out', 'Total']) {
      expect(screen.getAllByRole('columnheader', { name })).toHaveLength(screen.getAllByRole('table').length)
    }
  })

  it(
    'prints National Service and leave subtype',
    () => {
      renderSheet({
        rows: [
          row({ employee_id: 'G9101', name_en: 'Hamad Saif', on_leave: true, presence_state: 'excused_leave', leave_kind: 'national_service', punch_count: 0, first_punch_at: null, last_punch_at: null }),
          row({ employee_id: 'G9102', name_en: 'Ali Obaid', on_leave: true, presence_state: 'excused_leave', leave_kind: 'other', leave_label: 'Hajj Leave', punch_count: 0, first_punch_at: null, last_punch_at: null }),
          row({ employee_id: 'G9103', name_en: 'Salem Ali', reason_code: 'PUNCH_ON_DAY_OFF', leave_label: 'Sick', first_in_at: MORNING_START, final_out_at: MORNING_END }),
          row({ employee_id: 'G9104', name_en: 'Omar Khalid', reason_code: 'PUNCH_ON_DAY_OFF', leave_label: 'Weapons Course: Range day', first_in_at: MORNING_START, final_out_at: MORNING_END }),
        ],
      })
      const person = (name: string): HTMLElement =>
        screen.getByText(name).closest('tr') as HTMLElement
      expect(person('Hamad Saif')).toHaveTextContent('National Service')
      expect(person('Ali Obaid')).toHaveTextContent('Hajj Leave')
      expect(person('Ali Obaid')).not.toHaveTextContent('On leave ·')
      expect(person('Salem Ali')).toHaveTextContent('Present · Sick Leave')
      expect(person('Salem Ali')).toHaveTextContent('08:00')
      expect(person('Omar Khalid').textContent).toMatch(/Present · Weapons course · \u2068Range day\u2069$/)
    },
  )

  it.each(['en', 'ar'])('keeps generic leave types identifiable as leave in %s', async (language) => {
    i18n.addResourceBundle('ar', 'translation', ar, true, true)
    await act(() => i18n.changeLanguage(language))
    const excused = { on_leave: true, punch_count: 0, first_punch_at: null, last_punch_at: null }
    renderSheet({
      rows: [
        row({ ...excused, employee_id: 'G9104', leave_label: ' Others ' }),
        row({ ...excused, employee_id: 'G9105', leave_label: 'Unknown' }),
        row({ ...excused, employee_id: 'G9106', leave_label: null, leave_kind: 'annual' }),
        row({ ...excused, employee_id: 'G9107', leave_label: 'Administrative Leave', leave_kind: 'other' }),
        row({ employee_id: 'G9108', leave_label: 'Others', reason_code: 'PUNCH_ON_DAY_OFF', first_in_at: MORNING_START, final_out_at: MORNING_END }),
      ],
    })
    for (const id of ['G9104', 'G9105', 'G9108']) {
      const line = screen.getByText(id).closest('tr')
      expect(line).toHaveTextContent(i18n.t('attendance.state.leave'))
      expect(line).not.toHaveTextContent(/other|أخرى/i)
    }
    expect(screen.getByText('G9106').closest('tr')).toHaveTextContent(i18n.t('leaves.type.Annual Leave'))
    expect(screen.getByText('G9107').closest('tr')).toHaveTextContent(i18n.t('leaves.type.Administrative Leave'))
    expect(screen.getByText('G9108').closest('tr')).toHaveTextContent('08:00')
  })

  it(
    'prints completed overnight hours and distinguishes live and unknown totals',
    () => {
      renderSheet({
        now: new Date('2026-08-20T01:30:00Z'),
        rows: [
          row({
            employee_id: 'G9103', name_en: 'Khalid Hamad', shift_code: 'night',
            scheduled_start_at: NIGHT_START, scheduled_end_at: NIGHT_END,
            absence_due_at: NIGHT_END, judgment_due_at: '2026-08-20T03:00:00Z',
            first_punch_at: '2026-08-19T16:50:00Z', last_punch_at: '2026-08-20T01:10:00Z',
            final_out_at: '2026-08-20T00:42:00Z', early_exit_minutes: 18,
          }),
          row({
            employee_id: 'G9104', name_en: 'Salem Saif', shift_code: 'office_day',
            scheduled_start_at: '2026-08-20T01:00:00Z', scheduled_end_at: '2026-08-20T09:00:00Z',
            absence_due_at: '2026-08-20T09:00:00Z',
            presence_state: 'on_duty', punch_count: 2,
            first_punch_at: '2026-08-20T00:56:00Z', last_punch_at: '2026-08-20T01:10:00Z',
            final_out_at: null, judgment_due_at: '2026-08-20T11:00:00Z',
          }),
          row({ employee_id: 'G9105', name_en: 'Obaid Saif', final_out_at: null }),
        ],
      })
      const person = (name: string): HTMLElement =>
        screen.getByText(name).closest('tr') as HTMLElement
      const complete = within(person('Khalid Hamad'))
      expect(complete.getByText('20:50')).toHaveAttribute('dir', 'ltr')
      expect(complete.getByText('04:42')).toBeInTheDocument()
      expect(complete.getByText('20 Aug')).toBeInTheDocument()
      expect(complete.getByText('07:52')).toHaveAttribute('dir', 'ltr')
      expect(complete.getByText('Early by 18 min')).toBeInTheDocument()
      expect(complete.queryByText('05:10')).not.toBeInTheDocument()
      expect(complete.queryByText('Live')).not.toBeInTheDocument()

      const active = within(person('Salem Saif'))
      expect(active.getByText('04:56')).toBeInTheDocument()
      expect(active.getByText('—')).toBeInTheDocument()
      expect(active.getByText('00:34')).toHaveAttribute('dir', 'ltr')
      expect(active.getByText('Live')).toBeInTheDocument()
      expect(active.queryByText('05:10')).not.toBeInTheDocument()

      const missing = within(person('Obaid Saif'))
      expect(missing.getAllByText('—')).toHaveLength(2)
      expect(missing.queryByText('Live')).not.toBeInTheDocument()
    },
  )

  describe('roster layout', () => {
    it('carries total time worked instead of the scheduled window column', () => {
      renderSheet()

      const table = within(screen.getByText('Ahmed Al Mansoori').closest('table') as HTMLElement)
      expect(table.getByRole('columnheader', { name: 'Total' })).toBeInTheDocument()
      expect(table.getByText('05:00 – 13:00')).toBeInTheDocument()

      // Directionless punches are evidence, not a worked span: only an
      // evaluated/corrected departure can establish Out and total time.
      const line = screen.getByText('Ahmed Al Mansoori').closest('tr')
      expect(line).not.toBeNull()
      expect(line).toHaveTextContent('04:52')
      expect(line).not.toHaveTextContent('13:06')
      const cells = within(line as HTMLElement).getAllByRole('cell')
      expect(cells[5]).toHaveTextContent(/^—$/)
      expect(cells[6]).toHaveTextContent(/^—$/)
    })

    it('repeats the PROTECT logo and the stamp on every sheet, and counts its lines', () => {
      const { container } = renderSheet()

      // thead/tfoot groups are the only thing a browser repeats across the
      // fragments of a broken table, so the masthead and provenance live there.
      expect(container.querySelector('thead img')).toHaveAttribute('src', '/brand/protect-logo.png')
      expect(container.querySelector('tfoot [data-testid="attendance-print-stamp"]')).not.toBeNull()
      for (const table of screen.getAllByRole('table')) {
        expect(table).toHaveTextContent('6 lines in this printout')
        expect(table).toHaveTextContent('All rows · Company: All companies · 6 of 6 rows · as of 16:00')
      }
    })

    it('names the shift and its window once per band, above the lines', () => {
      renderSheet()

      const band = screen.getByText('05:00 – 13:00').closest('tr')
      expect(band).toHaveTextContent('Morning')
      expect(band).toHaveTextContent('السرية الثانية')
    })
  })

  describe('save as pdf', () => {
    // The dialog takes its suggested filename from `document.title` and nowhere
    // else, so the swap has to happen on `beforeprint` and be undone after.
    it('suggests the Arabic register name while the dialog is open', () => {
      const original = document.title
      const morning = ROWS.filter((r) => r.shift_code === 'morning')
      renderSheet({ rows: morning, shiftCode: 'morning' })

      expect(document.title).toBe(original)

      act(() => window.dispatchEvent(new Event('beforeprint')))
      expect(document.title).toBe('سجل الحضور والانصراف بالبصمة_السرية الثانية_الأربعاء_صباحية_19-08-2026')

      act(() => window.dispatchEvent(new Event('afterprint')))
      expect(document.title).toBe(original)
    })

    it('puts the tab title back when the register unmounts mid-dialog', () => {
      const original = document.title
      const { unmount } = renderSheet()

      act(() => window.dispatchEvent(new Event('beforeprint')))
      expect(document.title).not.toBe(original)

      unmount()
      expect(document.title).toBe(original)
    })

    it('keeps the register name when the day refetches mid-dialog', () => {
      const original = document.title
      const morning = ROWS.filter((r) => r.shift_code === 'morning')
      const { rerender } = renderSheet({ rows: morning, shiftCode: 'morning' })

      act(() => window.dispatchEvent(new Event('beforeprint')))

      // The day is on a 30-second staleTime, so a payload can land while the
      // dialog is open and change the rows the name is built from. The dialog
      // already has the name it was given; what must never happen is the tab
      // reverting to the app title, which is the name the PDF would be saved
      // under. The next print picks up the new one.
      const day = [...morning, ...ROWS.filter((r) => r.shift_code === 'night')]
      act(() => rerender(sheet({ rows: day, shiftCode: null })))

      expect(document.title).toBe('سجل الحضور والانصراف بالبصمة_السرية الثانية_الأربعاء_صباحية_19-08-2026')
      expect(document.title).not.toBe(original)

      act(() => window.dispatchEvent(new Event('beforeprint')))
      expect(document.title).toBe('سجل الحضور والانصراف بالبصمة_كل السرايا_الأربعاء_كل الورديات_19-08-2026')

      act(() => window.dispatchEvent(new Event('afterprint')))
      expect(document.title).toBe(original)
    })
  })
})
