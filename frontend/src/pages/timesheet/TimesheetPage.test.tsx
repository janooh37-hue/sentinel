/**
 * TimesheetPage workbook and editing behaviour.
 *
 * Which month it opens on is pinned here too, against a faked clock: the roster
 * is corrected during the month, so the page opens on the month in progress and
 * not on the one that closed.
 *
 * `useSetCell`'s optimistic rollback is tested here too — a failed correction
 * that leaves the wrong code on screen is the one failure mode this page
 * cannot have, and Task 7 owns the mutation.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { toast } from '@/lib/toast'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as ApiModule from '@/lib/api'

vi.mock('@/lib/toast', () => ({ toast: { loading: vi.fn(), dismiss: vi.fn(), success: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof ApiModule>()),
  api: {
    getTimesheet: vi.fn(),
    fetchTimesheetExport: vi.fn(),
    setTimesheetCell: vi.fn(),
    // The roster editor's gate (Task 6): the page reads the catalog to know
    // whether there is anything to drop onto, so every case here reaches it.
    listDesignations: vi.fn(),
    patchTimesheetPeriod: vi.fn(),
    setTimesheetRoster: vi.fn(),
    listEmployeeNationalities: vi.fn(),
    updateEmployee: vi.fn(),
  },
}))
// `useCapabilities` reads AuthContext, which throws outside <AuthProvider> —
// stub it as the house tests do (components/perms/CapabilityGate.test.tsx:18).
// A `vi.fn()` rather than a fixed value, because amendment A3's read-only page
// is only reachable by handing back `timesheet.view` WITHOUT `timesheet.edit`.
vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: vi.fn() }))
// The band's tab badge reads today's attendance, whose query calls
// `api.listAttendanceDay` — absent from the api mock above, so an unmocked hook
// throws on every render. Stubbed as the directory suite does
// (EmployeeLookupPage.test.tsx:62).
vi.mock('@/components/employees/useAttendanceAttention', () => ({
  siteToday: () => '2026-08-22',
  useAttendanceAttention: () => ({
    allowed: false,
    isLoading: false,
    attention: null,
    seen: 0,
    late: 0,
    absent: 0,
    unpaired: 0,
    worst: [],
    judgedAt: new Date(0),
  }),
}))

import { api, ApiError } from '@/lib/api'
import type { EmployeeNationality, EmployeeRead, TimesheetDesignationRead, TimesheetGridResponse, TimesheetIssue, TimesheetRow } from '@/lib/api'
import { useCapabilities } from '@/lib/useCapabilities'
import { FRIDAY_DUTY_READ_CAPS } from '@/lib/fridayDutyAccess'
import i18n from '@/lib/i18n'

import { TimesheetPage } from './TimesheetPage'
import { currentMonth, previousMonth, timesheetMonthKey, useSetCell, useTimesheetGrid } from './useTimesheet'

const EMPTY_MONTH: TimesheetGridResponse = {
  year: 2026,
  month: 7,
  days_in_month: 31,
  sheet: 'main',
  post_count: 249,
  rows: [],
  blocking: [],
  warnings: [],
  removed: [],
  closed_at: null,
  closed_by: null,
}

const ROW: TimesheetRow = {
  employee_id: 'G1001',
  row_no: 1,
  name_en: 'AHMED BILAL NOOR',
  nationality_en: 'India',
  designation_en: 'SECURITY GUARD',
  designation_ar: 'حارس أمن',
  rank_order: 1,
  codes: Array.from({ length: 31 }, () => 'P'),
  stat_codes: Array.from({ length: 31 }, () => 'P'),
  stat_block: 1,
  joined_day: null,
  left_day: null,
  start_confirmed: false,
  notes: {},
  edits: {},
}

const NATIONALITY_MONTH: TimesheetGridResponse = {
  ...EMPTY_MONTH,
  rows: [{ ...ROW, nationality_en: null }],
  blocking: [{ employee_id: ROW.employee_id, kind: 'no_nationality', detail: ROW.name_en }],
}

const COUNTRIES: EmployeeNationality[] = [
  {
    code: 'AE',
    label_ar: 'الإمارات العربية المتحدة',
    label_en: 'United Arab Emirates',
    aliases: ['UAE', 'U.A.E'],
  },
  { code: 'JO', label_ar: 'الأردن', label_en: 'Jordan', aliases: [] },
  {
    code: 'SA',
    label_ar: 'السعودية',
    label_en: 'Saudi Arabia',
    aliases: ['المملكة العربية السعودية', 'سعودي', 'KSA'],
  },
]

const SAVED_EMPLOYEE: EmployeeRead = {
  id: ROW.employee_id,
  name_en: ROW.name_en,
  name_ar: null,
  dob: null,
  doj: null,
  doj_company: null,
  status: 'Active',
  end_date: null,
  pending_status: null,
  site: 'al_wathba_2',
  department: null,
  position: null,
  position_ar: null,
  other: null,
  duty_unit: null,
  duty_post: null,
  notes: null,
  passport_no: null,
  uae_id_no: null,
  nationality: 'الأردن',
  contact: null,
  msg_language: 'ar',
  passport_expiry: null,
  uae_id_expiry: null,
  iban: null,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-07-01T00:00:00Z',
  has_photo: false,
  has_passport_scan: false,
}
const filterRow = (
  employee_id: string,
  row_no: number,
  name_en: string,
  designation_en: string,
  alDays: readonly number[],
): TimesheetRow => ({
  ...ROW,
  employee_id,
  row_no,
  name_en,
  designation_en,
  designation_ar: designation_en,
  codes: Array.from({ length: 31 }, (_, index) => (alDays.includes(index + 1) ? 'AL' : 'P')),
  stat_codes: Array.from({ length: 31 }, (_, index) => (alDays.includes(index + 1) ? 'AL' : 'P')),
})

const FILTER_ROWS: TimesheetRow[] = [
  filterRow('G7014', 1, 'MOHAMMED ASLAM', 'SECURITY GUARD', [1, 2]),
  filterRow('G7999', 2, 'UNMATCHED ROW', 'SECURITY GUARD', []),
  filterRow('G7068', 3, 'RAJESH KUMAR', 'SECURITY GUARD', [3]),
  filterRow('G7091', 4, 'SURESH DAS', 'MESSENGER', [4]),
  filterRow('G7120', 5, 'OMAR HASSAN', 'MESSENGER', [5]),
]

const FILTER_MONTH: TimesheetGridResponse = {
  ...EMPTY_MONTH,
  rows: FILTER_ROWS,
  days_in_month: 31,
}

/**
 * The same month with findings on it: one blocking check naming a man who HAS a
 * row (so the glance can jump to it) and one warning naming a man who does not
 * (`departed_but_active` is recomputed live and deliberately reports those).
 */
const CHECK_MONTH: TimesheetGridResponse = {
  ...FILTER_MONTH,
  blocking: [{ employee_id: 'G7091', kind: 'no_designation', detail: 'G7091 SURESH DAS', count: null }],
  warnings: [
    {
      employee_id: 'G6001',
      kind: 'departed_but_active',
      detail: 'OMAR SAEED finished on 2026-05-31 but is still Active.',
      count: null,
    },
  ],
}
const DESIGNATION = {
  id: 1,
  name_en: 'SECURITY GUARD',
  name_ar: 'حارس أمن',
  rank_order: 1,
  sheet: 'main',
  active: true,
  system_key: null,
}

const CHECK_FIX_ROW: TimesheetRow = {
  ...ROW,
  employee_id: 'TEST-CHECKS',
  name_en: 'Sample checks employee',
  designation_id: null,
  designation_en: null,
  designation_ar: null,
  rank_order: null,
  nationality_en: null,
}
const CHECK_FIX_MONTH: TimesheetGridResponse = {
  ...EMPTY_MONTH,
  post_count: 3,
  rows: [CHECK_FIX_ROW],
  blocking: [
    { employee_id: '', kind: 'stat_overflow', detail: 'Sample overflow', count: 1, suggested_post_count: 0 },
    { employee_id: CHECK_FIX_ROW.employee_id, kind: 'no_designation', detail: 'Sample missing designation' },
    { employee_id: CHECK_FIX_ROW.employee_id, kind: 'no_nationality', detail: 'Sample missing nationality' },
  ],
  warnings: [
    { employee_id: CHECK_FIX_ROW.employee_id, kind: 'amended_leave', detail: 'Sample amended leave', leave_id: 42 },
  ],
}



/** A recomputed blocking check — the kind of fact only the server can supply. */
const ISSUE: TimesheetIssue = {
  employee_id: 'G1001',
  kind: 'unconfirmed_start',
  detail: 'Starting point not accepted.',
  count: null,
}

const getTimesheet = vi.mocked(api.getTimesheet)
const setTimesheetCell = vi.mocked(api.setTimesheetCell)
const listDesignations = vi.mocked(api.listDesignations)
const mockCapabilities = vi.mocked(useCapabilities)

/** Everything, i.e. a manager: the default for every case but the A3 one. */
function grantAll(): void {
  mockCapabilities.mockReturnValue({
    capabilities: new Set(['timesheet.view', 'timesheet.edit']),
    isLoading: false,
    has: () => true,
  })
}

function makeQc(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
}

function renderPage(qc = makeQc()) {
  return render(
    <MemoryRouter>
      <QueryClientProvider client={qc}>
        <TimesheetPage />
      </QueryClientProvider>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  if (!globalThis.CSS?.escape) {
    Object.defineProperty(globalThis, 'CSS', {
      configurable: true,
      value: {
        ...(globalThis.CSS ?? {}),
        escape: (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, (char) => `\\${char}`),
      },
    })
  }
  vi.clearAllMocks()
  grantAll()
  getTimesheet.mockResolvedValue(EMPTY_MONTH)
  // Empty on purpose: the roster affordance is Task 6's own suite's subject,
  // and this file's cases are the shell. An empty catalog is also the honest
  // default for a month with no rows.
  listDesignations.mockResolvedValue([])
})

describe('TimesheetPage workbook download', () => {
  it.each(['dock', 'release panel'])('offers a forced statistics download when the other sheet blocks the %s request', async (surface) => {
    const user = userEvent.setup()
    getTimesheet.mockImplementation(async (period) => ({ ...EMPTY_MONTH, ...period }))
    const fetchExport = vi.mocked(api.fetchTimesheetExport)
    fetchExport
      .mockRejectedValueOnce(new ApiError(422, 'TIMESHEET_BLOCKED', 'Fix the checks.', {
        blocking: [{ sheet: 'drivers' }, { sheet: 'drivers' }],
      }))
      .mockRejectedValueOnce(new ApiError(500, 'EXPORT_FAILED', 'Could not download the draft.'))
    renderPage()
    const dock = within(await screen.findByTestId('timesheet-dock'))
    let trigger: HTMLElement
    if (surface === 'release panel') {
      await user.click(dock.getByRole('button', { name: /files/i }))
      trigger = within(dock.getByRole('region')).getByRole('button', { name: /client statistics/i })
    } else {
      trigger = dock.getByRole('button', { name: /client statistics/i })
    }

    expect(trigger).toBeEnabled()
    await user.click(trigger)

    const dialog = await screen.findByRole('dialog', { name: 'Download a draft of the client statistics?' })
    expect(dialog).toHaveAccessibleDescription(/2 issues are still open/)
    expect(fetchExport).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: 'Download draft' }))

    await waitFor(() => expect(fetchExport).toHaveBeenCalledTimes(2))
    expect(fetchExport).toHaveBeenLastCalledWith(
      expect.objectContaining({ sheet: 'main', variant: 'statistics', force: true }),
      expect.any(String),
    )
    await waitFor(() => expect(trigger).toHaveFocus())
  })
})

describe('TimesheetPage shell', () => {
  it('shows a loading skeleton until the roster is empty', async () => {
    let release: (grid: TimesheetGridResponse) => void = () => {}
    getTimesheet.mockReturnValue(
      new Promise<TimesheetGridResponse>((resolve) => {
        release = resolve
      }),
    )
    renderPage()
    expect(await screen.findByTestId('timesheet-skeleton')).toBeInTheDocument()
    expect(screen.queryByText('Ready')).not.toBeInTheDocument()
    expect(screen.queryByTestId('timesheet-dock')).not.toBeInTheDocument()

    act(() => release(EMPTY_MONTH))
    expect(await screen.findByText(/no one was employed at JD 908 in this month/i)).toBeInTheDocument()
    expect(screen.queryByTestId('timesheet-skeleton')).not.toBeInTheDocument()
    expect(within(screen.getByTestId('timesheet-empty')).getByRole('button', { name: /previous month/i })).toBeEnabled()
  })

  it('withholds release when a different workbook fails and restores it on retry', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByTestId('timesheet-dock')
    getTimesheet.mockRejectedValueOnce(new Error('offline'))
    await user.click(screen.getByRole('button', { name: 'Drivers' }))
    const retry = await screen.findByRole('button', { name: 'Retry' })
    expect(screen.queryByText('Ready')).not.toBeInTheDocument()
    expect(screen.queryByTestId('timesheet-dock')).not.toBeInTheDocument()
    getTimesheet.mockResolvedValueOnce({ ...EMPTY_MONTH, sheet: 'drivers' })
    await user.click(retry)
    expect(await screen.findByTestId('timesheet-dock')).toBeVisible()
    expect(getTimesheet).toHaveBeenLastCalledWith(expect.objectContaining({ sheet: 'drivers' }))
  })

  // Amendment A3: `timesheet.view` alone must still be a USABLE page, not a
  // page of dead controls.
  it('hands a view-only operator the legend, the reason, and no edit affordance', async () => {
    mockCapabilities.mockReturnValue({
      capabilities: new Set(['timesheet.view']),
      isLoading: false,
      has: (cap) => cap === 'timesheet.view',
    })
    renderPage()
    await screen.findByTestId('timesheet-glance')

    // The side glance prints the same eight meanings as a filter list, so both
    // assertions below are about the RIBBON and have to say so: an unscoped
    // query would find the glance's own "Annual leave" row and pass, or throw
    // on two matches, without ever looking at the legend.
    const glance = screen.getByTestId('timesheet-glance')

    // The ribbon is the legend it looks like. Not a disabled button: a disabled
    // control still answers Enter and Space (UI spec §14).
    expect(
      screen.getAllByText('Annual leave').filter((node) => !glance.contains(node)),
    ).toHaveLength(1)
    expect(
      screen.queryAllByRole('button', { name: /annual leave/i }).filter(
        (node) => !glance.contains(node),
      ),
    ).toEqual([])
    // No <kbd> either: there is no shortcut to teach when there is no brush.
    expect(document.querySelectorAll('kbd')).toHaveLength(0)

    // The hint names the missing permission instead of leaving them to wonder.
    expect(screen.getByText(/reading only/i)).toBeInTheDocument()
    expect(screen.queryByText(/arm a code/i)).not.toBeInTheDocument()

    // No edit-only furniture: a viewer can never push onto the stack, so the
    // chip and its permanently dead undo are not rendered.
    expect(screen.queryByText('No corrections yet')).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /undo last change/i }),
    ).not.toBeInTheDocument()

    // Still complete: the month stepper and both roster/deliverable controls.
    expect(screen.getAllByRole('button', { name: /previous month/i }).length).toBeGreaterThan(0)
    expect(screen.getByRole('group', { name: 'Roster' })).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Deliverable' })).toBeInTheDocument()
  })
})

describe('TimesheetPage phone workspace', () => {
  let narrow: boolean
  let mediaEvents: EventTarget
  function widenWindow() {
    narrow = false
    act(() => { mediaEvents.dispatchEvent(new Event('change')) })
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 6, 1, 12))
    narrow = true
    mediaEvents = new EventTarget()
    const matchMedia = window.matchMedia
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => query.startsWith('(width < 48rem)') ? {
      ...matchMedia(query),
      get matches() { return narrow },
      addEventListener: mediaEvents.addEventListener.bind(mediaEvents),
      removeEventListener: mediaEvents.removeEventListener.bind(mediaEvents),
    } : matchMedia(query))
    getTimesheet.mockImplementation(async (period) => ({ ...FILTER_MONTH, ...period }))
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it.each([null, ...FRIDAY_DUTY_READ_CAPS])('gates the Friday schedule on phone and desktop without requiring timesheet editing (permission=%s)', async (granted) => {
    const capabilities = new Set(['timesheet.view'])
    if (granted) capabilities.add(granted)
    mockCapabilities.mockReturnValue({ capabilities, isLoading: false, has: (cap) => capabilities.has(cap) })
    renderPage()
    await screen.findByText(FILTER_ROWS[0].name_en)

    const name = i18n.t('fridayContext.title')
    if (granted) expect(screen.getByRole('button', { name })).toBeInTheDocument()
    else expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()

    widenWindow()
    await screen.findByTestId('timesheet-body')
    if (granted) expect(await screen.findByRole('button', { name })).toBeInTheDocument()
    else expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
  })

  it('edits the first employee from the day list and reaches the last employee and day by date and ID', async () => {
    const user = userEvent.setup()
    const first = FILTER_ROWS[0]
    const changed = { ...first, codes: ['AB', ...first.codes.slice(1)], notes: { '1': 'Reviewed absence' } }
    setTimesheetCell.mockResolvedValue({ ...FILTER_MONTH, rows: [changed, ...FILTER_ROWS.slice(1)] })
    renderPage()
    const list = await screen.findByRole('list', { name: 'Employees on the sheet' })
    const opener = within(list).getByRole('button', { name: /Edit MOHAMMED ASLAM/ })
    await user.click(opener)
    const editor = await screen.findByRole('dialog', { name: 'Edit day' })
    await user.selectOptions(within(editor).getByLabelText('Attendance code'), 'AB')
    await user.type(within(editor).getByLabelText(/note/i), 'Reviewed absence')
    await user.click(within(editor).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(setTimesheetCell).toHaveBeenCalledWith(
      { year: 2026, month: 7, sheet: 'main' },
      { employee_id: first.employee_id, day: 1, code: 'AB', note: 'Reviewed absence' },
    ))
    await waitFor(() => expect(opener).toHaveFocus())

    await user.click(screen.getByRole('button', { name: /choose date/i }))
    const picker = await screen.findByRole('dialog', { name: 'Choose date' })
    fireEvent.change(within(picker).getByLabelText('Date'), { target: { value: '2026-07-31' } })
    await user.click(within(picker).getByRole('button', { name: 'Show date' }))
    await user.type(screen.getByRole('searchbox', { name: 'Find employee' }), '٧١٢٠')
    expect(within(list).queryByRole('button', { name: /MOHAMMED ASLAM/ })).not.toBeInTheDocument()
    const weekOpener = within(list).getByRole('button', { name: /OMAR HASSAN.*Show week/ })
    await user.click(weekOpener)
    expect(screen.getByRole('heading', { name: 'OMAR HASSAN' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Edit OMAR HASSAN.*Jul 31/ }))
    const lastDay = await screen.findByRole('dialog', { name: 'Edit day' })
    await user.click(within(lastDay).getByRole('button', { name: 'Cancel' }))
    await user.click(screen.getByRole('button', { name: 'Back to day' }))
    expect(screen.getByRole('searchbox', { name: 'Find employee' })).toHaveValue('٧١٢٠')
    expect(screen.getByRole('button', { name: /OMAR HASSAN.*Show week/ })).toHaveFocus()
    expect(setTimesheetCell).toHaveBeenCalledTimes(1)
  })

  it('keeps an unsaved absence note when widening until the user saves it', async () => {
    const user = userEvent.setup()
    setTimesheetCell.mockResolvedValue(FILTER_MONTH)
    renderPage()
    await user.click(await screen.findByRole('button', { name: /Edit MOHAMMED ASLAM/ }))
    const dialog = within(await screen.findByRole('dialog', { name: 'Edit day' }))
    await user.selectOptions(dialog.getByLabelText('Attendance code'), 'AB')
    await user.type(dialog.getByLabelText(/note/i), 'Follow up')
    widenWindow()
    expect(screen.getByLabelText(/note/i)).toHaveValue('Follow up')
    await user.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(setTimesheetCell).toHaveBeenCalledWith(
      { year: 2026, month: 7, sheet: 'main' },
      { employee_id: 'G7014', day: 1, code: 'AB', note: 'Follow up' },
    ))
    expect(await screen.findByTestId('timesheet-scroll')).toBeVisible()
  })

  it('keeps the selected range on widening and switches to desktop after cancel', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: /MOHAMMED ASLAM.*Show week/ }))
    await user.click(screen.getByRole('button', { name: 'Edit date range' }))
    const dialog = within(await screen.findByRole('dialog', { name: 'Edit date range' }))
    await user.selectOptions(dialog.getByLabelText('Start date'), '4')
    await user.selectOptions(dialog.getByLabelText('End date'), '7')
    widenWindow()
    expect(screen.getByLabelText('Start date')).toHaveValue('4')
    expect(screen.getByLabelText('End date')).toHaveValue('7')
    await user.click(dialog.getByRole('button', { name: 'Cancel' }))
    expect(await screen.findByTestId('timesheet-scroll')).toBeVisible()
    expect(setTimesheetCell).not.toHaveBeenCalled()
  })

  it('fills only the explicit range for the employee, not dates outside the roster', async () => {
    const user = userEvent.setup()
    const joiner = {
      ...ROW,
      joined_day: 26,
      left_day: 29,
      codes: ROW.codes.map((_, index) => index < 25 ? 'NG' : index > 28 ? '-' : 'P'),
    }
    const month = { ...FILTER_MONTH, rows: [joiner] }
    getTimesheet.mockResolvedValue(month)
    setTimesheetCell.mockResolvedValue(month)
    renderPage()
    await user.click(await screen.findByRole('button', { name: /AHMED BILAL NOOR.*Show week/ }))
    expect(screen.queryByRole('button', { name: /Edit AHMED BILAL NOOR/ })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Edit date range' }))
    const editor = await screen.findByRole('dialog', { name: 'Edit date range' })
    const start = within(editor).getByLabelText('Start date')
    const end = within(editor).getByLabelText('End date')
    expect(within(start).queryByRole('option', { name: /Jul 25/ })).not.toBeInTheDocument()
    expect(within(end).queryByRole('option', { name: /Jul 30/ })).not.toBeInTheDocument()
    await user.selectOptions(start, '27')
    await user.selectOptions(end, '29')
    await user.selectOptions(within(editor).getByLabelText('Attendance code'), 'SL ')
    await user.click(within(editor).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(setTimesheetCell).toHaveBeenCalledTimes(3))
    expect(setTimesheetCell.mock.calls.map(([, payload]) => [payload.employee_id, payload.day, payload.code]))
      .toEqual([27, 28, 29].map((day) => [joiner.employee_id, day, 'SL ']))
  })

  it('routes a blocking check to the right employee without unlocking normal export', async () => {
    const user = userEvent.setup()
    getTimesheet.mockResolvedValue(CHECK_MONTH)
    renderPage()
    await user.click(await screen.findByRole('button', { name: /^Checks/ }))
    const issue = await screen.findByTestId('check-issue-G7091-no_designation-0')
    await user.click(within(issue).getByRole('button', { name: 'Show row' }))
    expect(screen.getByRole('heading', { name: 'SURESH DAS' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Export' }))
    expect(screen.getByRole('button', { name: /download attendance sheet/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /download client statistics/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Download anyway' })).toBeEnabled()
    expect(api.fetchTimesheetExport).not.toHaveBeenCalled()
  })

  it('keeps the employee extract available without exposing correction or workbook export to a viewer', async () => {
    const user = userEvent.setup()
    mockCapabilities.mockReturnValue({
      capabilities: new Set(['timesheet.view']),
      isLoading: false,
      has: (cap) => cap === 'timesheet.view',
    })
    renderPage()
    await user.click(await screen.findByRole('button', { name: /OMAR HASSAN.*Show week/ }))
    expect(screen.queryByRole('button', { name: /Edit OMAR HASSAN|Edit date range|^Export$/ })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Employee sheet' }))
    expect(screen.getByRole('button', { name: /extract.*2 months/i })).toBeEnabled()
    expect(screen.queryByRole('button', { name: /red block/i })).not.toBeInTheDocument()
  })

  it('keeps the phone employee action target in sync with the picker after selecting a different week', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Workbook' }))
    await user.click(await screen.findByRole('button', { name: 'Employee sheet' }))
    await user.type(screen.getByRole('searchbox', { name: 'Find employee' }), '٧١٢٠')
    expect(screen.getByRole('combobox', { name: 'Results' })).toHaveValue('G7120')
    await user.click(screen.getByRole('button', { name: 'Show week' }))
    await user.click(screen.getByRole('button', { name: 'Back to day' }))
    await user.click(screen.getByRole('button', { name: /MOHAMMED ASLAM.*Show week/ }))
    await user.click(screen.getByRole('button', { name: 'Back to day' }))
    await user.click(screen.getByRole('button', { name: 'Workbook' }))
    await user.click(screen.getByRole('button', { name: 'Employee sheet' }))
    expect(screen.getByRole('combobox', { name: 'Results' })).toHaveValue('G7014')
    expect(screen.getByRole('link', { name: 'G7014' })).toBeVisible()
  })

  it('keeps an unfinished designation rename while widening the roster editor', async () => {
    const user = userEvent.setup()
    listDesignations.mockResolvedValue([DESIGNATION])
    renderPage()
    await user.click(screen.getByRole('button', { name: 'Workbook' }))
    await user.click(await screen.findByRole('button', { name: 'Edit roster' }))
    await user.click(screen.getByText('Rename designations'))
    await user.click(await screen.findByRole('button', { name: `Edit ${DESIGNATION.name_en}` }))
    const name = screen.getByLabelText('English name')
    await user.clear(name)
    await user.type(name, 'Updated name')
    widenWindow()
    expect(screen.getByLabelText('English name')).toHaveValue('Updated name')
    await user.keyboard('{Escape}')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(await screen.findByTestId('timesheet-scroll')).toBeVisible()
  })

  it('stages a selected roster move and blocks release until the draft is saved', async () => {
    const user = userEvent.setup()
    const rosterWrite = vi.mocked(api.setTimesheetRoster)
    rosterWrite.mockRejectedValue(new ApiError(422, 'DESIGNATION_INACTIVE', 'Target no longer active.'))
    getTimesheet.mockImplementation(async (period) => ({
      ...EMPTY_MONTH, ...period, rows: period.sheet === 'main' ? [{ ...ROW, designation_id: 1 }] : [],
    }))
    listDesignations.mockResolvedValue([
      DESIGNATION, { ...DESIGNATION, id: 2, name_en: 'SUPERVISOR', name_ar: 'مشرف', rank_order: 2 },
    ])
    renderPage()
    await user.click(screen.getByRole('button', { name: 'Workbook' }))
    await user.click(await screen.findByRole('button', { name: 'Edit roster' }))
    const move = screen.getByRole('region', { name: 'Move within this workbook' })
    await user.selectOptions(within(move).getByLabelText('Employee to move'), ROW.employee_id)
    await user.selectOptions(within(move).getByLabelText('Move to designation'), '2')
    await user.click(within(move).getByRole('button', { name: 'Stage move' }))
    await user.click(screen.getByRole('button', { name: 'Export' }))
    expect(screen.queryByRole('button', { name: /download attendance sheet/i })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Workbook' }))
    await user.click(screen.getByRole('button', { name: 'Return to roster edits' }))
    await user.click(screen.getByRole('button', { name: 'Save roster' }))
    await waitFor(() => expect(rosterWrite).toHaveBeenCalledWith({
      year: 2026, month: 7, assignments: [{ employee_id: ROW.employee_id, designation_id: 2 }],
    }))
    expect(await screen.findByRole('alert')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Save roster' })).toBeEnabled()
  })
})

describe('TimesheetPage month', () => {
  beforeEach(() => {
    // Date only: faking the whole timer set starves react-query and `waitFor`,
    // which is why EmployeeIdCard.test.tsx pins the clock exactly this way.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 7, 22))
  })
  afterEach(() => vi.useRealTimers())

  it('opens on the month in progress, not the one that closed', async () => {
    renderPage()
    await screen.findByTestId('timesheet-shell')

    // 22 Aug 2026 — `lastCompletedMonth()` would have asked for July.
    await waitFor(() =>
      expect(getTimesheet).toHaveBeenCalledWith({ year: 2026, month: 8, sheet: 'main' }),
    )
  })
})

describe('TimesheetPage code filtering', () => {
  async function activateAnnualLeave(user: UserEvent) {
    await user.click(screen.getByRole('button', { name: /^codes — cells by code$/i }))
    const panel = await screen.findByRole('region', { name: /cells by code/i })
    await user.click(within(panel).getByRole('button', { name: /annual leave/i }))
    expect(await screen.findByTestId('code-filter-bar')).toBeInTheDocument()
  }

  it('activates AL with employee and cell totals, wraps both directions, and scrolls the viewport', async () => {
    getTimesheet.mockResolvedValue(FILTER_MONTH)
    const user = userEvent.setup()
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView')
    renderPage()
    await screen.findByText('MOHAMMED ASLAM')

    await activateAnnualLeave(user)
    expect(screen.getByText('4 employees')).toBeInTheDocument()
    expect(screen.getByText('5 cells')).toBeInTheDocument()
    expect(screen.getByTestId('code-filter-bar')).toHaveTextContent('G7014')
    expect(screen.getByText('1 of 4')).toBeInTheDocument()
    expect(screen.getAllByTestId('timesheet-row')).toHaveLength(4)
    expect(screen.getAllByTestId('timesheet-headcount')[0]).toHaveTextContent('4')

    await user.click(screen.getByRole('button', { name: /previous employee/i }))
    expect(screen.getByText('4 of 4')).toBeInTheDocument()
    expect(scroll).toHaveBeenCalledWith({ block: 'center', inline: 'nearest' })
    expect(
      screen.getByTestId('timesheet-scroll').querySelector('tr[data-employee="G7120"]'),
    ).not.toBeNull()

    await user.click(screen.getByRole('button', { name: /next employee/i }))
    expect(screen.getByText('1 of 4')).toBeInTheDocument()
    scroll.mockRestore()
  })

  it('shows zero-match codes disabled and Clear or variant changes restore the full sheet', async () => {
    getTimesheet.mockResolvedValue(FILTER_MONTH)
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('MOHAMMED ASLAM')

    await user.click(screen.getByRole('button', { name: /^codes — cells by code$/i }))
    const panel = await screen.findByRole('region', { name: /cells by code/i })
    expect(within(panel).getByRole('button', { name: /sick leave/i })).toBeDisabled()
    await user.click(within(panel).getByRole('button', { name: /annual leave/i }))
    await screen.findByTestId('code-filter-bar')

    await user.click(screen.getByRole('button', { name: /clear filter/i }))
    expect(screen.queryByTestId('code-filter-bar')).not.toBeInTheDocument()
    expect(screen.getAllByTestId('timesheet-row')).toHaveLength(5)

    await activateAnnualLeave(user)
    await user.click(
      within(screen.getByRole('group', { name: 'Deliverable' })).getByRole('button', {
        name: /client statistics/i,
      }),
    )
    expect(screen.queryByTestId('code-filter-bar')).not.toBeInTheDocument()
    expect(screen.getAllByTestId('timesheet-row')).toHaveLength(5)
  })
  it('centers a selected row without competing with filter scrolling', async () => {
    getTimesheet.mockResolvedValue(FILTER_MONTH)
    const user = userEvent.setup()
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView')
    renderPage()
    await screen.findByText('MOHAMMED ASLAM')

    await user.click(screen.getByRole('button', { name: /select G7014/i }))
    expect(scroll).toHaveBeenCalledWith({ block: 'center', inline: 'nearest', behavior: 'smooth' })
    scroll.mockRestore()
  })

  it('focuses the filter announcement once', async () => {
    getTimesheet.mockResolvedValue(FILTER_MONTH)
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('MOHAMMED ASLAM')
    await activateAnnualLeave(user)

    const bar = screen.getByRole('group', { name: /filtered by annual leave/i })
    expect(bar).toHaveFocus()

    await user.click(screen.getByRole('button', { name: /next employee/i }))
    expect(bar).not.toHaveFocus()
  })

  it('does not let roster edit retain or regain a code filter', async () => {
    getTimesheet.mockResolvedValue(FILTER_MONTH)
    listDesignations.mockResolvedValue([DESIGNATION])
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('MOHAMMED ASLAM')
    await user.click(await screen.findByRole('button', { name: /edit roster/i }))
    expect(screen.getByRole('button', { name: /^cancel$/i })).toBeInTheDocument()

    const codes = screen.getByRole('button', { name: /^codes — cells by code/i })
    expect(codes).toBeDisabled()
    expect(screen.queryByRole('region', { name: /cells by code/i })).not.toBeInTheDocument()
    expect(screen.queryByTestId('code-filter-bar')).not.toBeInTheDocument()
    expect(screen.getAllByTestId('timesheet-row')).toHaveLength(5)
    // The side offers the same filter, so roster mode has to refuse it in both
    // places: a live-looking code row calling a callback the page ignores is
    // the dead control amendment A3 forbids.
    const side = screen.getByTestId('timesheet-glance')
    expect(within(side).getByRole('button', { name: /annual leave/i })).toBeDisabled()

    await user.click(screen.getByRole('button', { name: /^cancel$/i }))
    expect(screen.queryByTestId('code-filter-bar')).not.toBeInTheDocument()
    expect(screen.getAllByTestId('timesheet-row')).toHaveLength(5)
  })
  it('closes and disables the bottom code surface when roster edit starts', async () => {
    getTimesheet.mockResolvedValue(FILTER_MONTH)
    listDesignations.mockResolvedValue([DESIGNATION])
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('MOHAMMED ASLAM')
    await user.click(screen.getByRole('button', { name: /^codes — cells by code$/i }))
    expect(await screen.findByRole('region', { name: /cells by code/i })).toBeInTheDocument()

    await user.click(await screen.findByRole('button', { name: /edit roster/i }))
    expect(screen.queryByRole('region', { name: /cells by code/i })).not.toBeInTheDocument()
    const codes = screen.getByRole('button', { name: /^codes — cells by code/i })
    expect(codes).toBeDisabled()
    codes.focus()
    expect(document.activeElement).not.toBe(codes)
  })
})

/**
 * The side glance, in place (design §"Side glance"): the second column of the
 * sheet body, the 36px rail, standing down for a bottom panel, and the two
 * things it is the way into — the checks and the shared code filter.
 */
describe('TimesheetPage side glance', () => {
  /**
   * One `matchMedia` for the two media queries this page asks about — the
   * narrow default and reduced motion. `setup.ts` answers `matches: false` to
   * everything, so a case that needs either one has to say so here.
   */
  function media(matching: RegExp): () => void {
    const original = window.matchMedia
    window.matchMedia = ((query: string) =>
      ({
        matches: matching.test(query),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }) as unknown as MediaQueryList) as typeof window.matchMedia
    return () => {
      window.matchMedia = original
    }
  }

  beforeEach(() => {
    getTimesheet.mockResolvedValue(CHECK_MONTH)
  })

  function checksPeriods() {
    const current = currentMonth()
    const following = new Date(current.year, current.month, 1)
    return {
      original: { ...current, sheet: 'main' } as const,
      previous: { ...previousMonth(current.year, current.month), sheet: 'main' } as const,
      next: { year: following.getFullYear(), month: following.getMonth() + 1, sheet: 'main' } as const,
    }
  }

  function renderCachedTimesheets(...grids: TimesheetGridResponse[]): QueryClient {
    const qc = makeQc()
    qc.setQueryDefaults(['timesheet'], { staleTime: Infinity })
    for (const grid of grids) qc.setQueryData(timesheetMonthKey(grid), grid)
    renderPage(qc)
    return qc
  }

  // The ES2023 lib predates Promise.withResolvers.
  function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (reason: unknown) => void
    const promise = new Promise<T>((fulfill, refuse) => {
      resolve = fulfill
      reject = refuse
    })
    return { promise, resolve, reject }
  }

  it('starts on the rail at narrow widths and keeps the view across a collapse', async () => {
    const restore = media(/max-width/)
    try {
      const user = userEvent.setup()
      renderPage()
      await screen.findByText('MOHAMMED ASLAM')
      expect(screen.queryByTestId('glance-code-AL')).not.toBeInTheDocument()

      // Explicit state persists: reopening is the operator's answer, and
      // nothing re-collapses it behind them.
      await user.click(screen.getByTestId('glance-toggle'))
      expect(screen.getByTestId('glance-toggle')).toHaveAttribute('aria-expanded', 'true')

      await user.click(screen.getByRole('button', { name: /^checks/i }))
      expect(screen.getByText('G7091 SURESH DAS')).toBeInTheDocument()
      await user.click(screen.getByTestId('glance-toggle'))
      await user.click(screen.getByTestId('glance-toggle'))
      // The view survived the round trip: still Checks, not back to codes.
      expect(screen.getByRole('button', { name: /^checks/i })).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      expect(screen.getByText('G7091 SURESH DAS')).toBeInTheDocument()
    } finally {
      restore()
    }
  })
  it('does not focus the initial toggle, then restores focus after collapse and expand', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('MOHAMMED ASLAM')

    const initial = screen.getByTestId('glance-toggle')
    expect(document.activeElement).not.toBe(initial)
    await user.click(initial)
    const rail = screen.getByTestId('glance-toggle')
    await user.click(rail)
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('glance-toggle')))
  })


  it('suspends the glance while a bottom panel is open and restores the collapsed rail', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('MOHAMMED ASLAM')

    await user.click(screen.getByTestId('glance-toggle'))

    await user.click(screen.getByRole('button', { name: /^codes — cells by code$/i }))
    expect(await screen.findByRole('region', { name: /cells by code/i })).toBeInTheDocument()
    const hidden = screen.getByTestId('timesheet-glance')
    expect(hidden).toHaveAttribute('inert')
    expect(within(hidden).queryByTestId('glance-toggle')).not.toBeInTheDocument()

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('region', { name: /cells by code/i })).not.toBeInTheDocument()
    // The state it had before the panel, not a fresh one.
    expect(screen.getByTestId('glance-toggle')).toHaveAttribute('aria-expanded', 'false')
  })

  it('opens the glance on Checks from the fix-before-download notice', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('MOHAMMED ASLAM')

    // The worst case the notice has to undo: a bottom panel covering the sheet
    // and the column collapsed to its rail.
    await user.click(screen.getByTestId('glance-toggle'))
    await user.click(screen.getByRole('button', { name: /^codes — cells by code$/i }))
    await screen.findByRole('region', { name: /cells by code/i })

    await user.click(screen.getByRole('button', { name: /fix before download/i }))
    expect(screen.queryByRole('region', { name: /cells by code/i })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^checks/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getByText('G7091 SURESH DAS')).toBeInTheDocument()
  })

  it.each([
    { reason: 'a viewer has no timesheet edit access', timesheetEdit: false, closedAt: null },
    { reason: 'the month is closed', timesheetEdit: true, closedAt: '2026-07-31T12:00:00Z' },
  ])('hides inline mutations but keeps the leave link when $reason', async ({ timesheetEdit, closedAt }) => {
    const user = userEvent.setup()
    const capabilities = new Set(['timesheet.view', 'employees.edit', 'leaves.view'])
    if (timesheetEdit) capabilities.add('timesheet.edit')
    mockCapabilities.mockReturnValue({
      capabilities,
      isLoading: false,
      has: (cap) => capabilities.has(cap),
    })
    getTimesheet.mockResolvedValue({ ...CHECK_FIX_MONTH, closed_at: closedAt })
    listDesignations.mockResolvedValue([DESIGNATION])
    renderPage()

    await screen.findByText(CHECK_FIX_ROW.name_en)
    const glance = within(screen.getByTestId('timesheet-glance'))
    await user.click(glance.getByRole('button', { name: /^checks/i }))
    expect(glance.getByText('No designation')).toBeInTheDocument()
    expect(glance.queryByRole('button', { name: /set post count|assign designation|set nationality/i })).not.toBeInTheDocument()
    expect(glance.getByRole('link', { name: 'Open leave' })).toHaveAttribute('href', '/leaves?open=42')
  })

  it('hides the designation fix until the active catalog arrives', async () => {
    let finishCatalog!: (catalog: TimesheetDesignationRead[]) => void
    listDesignations.mockImplementationOnce(() => new Promise((resolve) => { finishCatalog = resolve }))
    getTimesheet.mockResolvedValue({
      ...CHECK_FIX_MONTH,
      blocking: CHECK_FIX_MONTH.blocking.filter(({ kind }) => kind === 'no_designation'),
    })
    const user = userEvent.setup()
    renderPage()

    await screen.findByText(CHECK_FIX_ROW.name_en)
    const glance = within(screen.getByTestId('timesheet-glance'))
    await user.click(glance.getByRole('button', { name: /^checks/i }))
    expect(glance.getByText('No designation')).toBeInTheDocument()
    expect(glance.queryByRole('button', { name: 'Assign designation' })).not.toBeInTheDocument()

    await act(async () => finishCatalog([DESIGNATION]))
    expect(await glance.findByRole('button', { name: 'Assign designation' })).toBeInTheDocument()
  })

  it('describes only existing rows when the post count exceeds the roster', async () => {
    getTimesheet.mockResolvedValue(CHECK_FIX_MONTH)
    const user = userEvent.setup()
    renderPage()

    await screen.findByText(CHECK_FIX_ROW.name_en)
    const glance = within(screen.getByTestId('timesheet-glance'))
    await user.click(glance.getByRole('button', { name: /^checks/i }))
    expect(glance.getByRole('button', { name: 'Set post count to 0' })).toHaveAccessibleDescription(
      'Row 1 moves below the line. This makes room for 1 more leave day.',
    )
  })

  it('patches the month from Checks and clears overflow from the returned grid', async () => {
    const user = userEvent.setup()
    getTimesheet.mockResolvedValue(CHECK_FIX_MONTH)
    const patch = vi.mocked(api.patchTimesheetPeriod)
    patch.mockImplementationOnce(async (params) => ({ ...CHECK_FIX_MONTH, ...params, post_count: 0, blocking: [] }))
    renderPage()

    await screen.findByText(CHECK_FIX_ROW.name_en)
    const glance = within(screen.getByTestId('timesheet-glance'))
    await user.click(glance.getByRole('button', { name: /^checks/i }))
    await user.click(glance.getByRole('button', { name: 'Set post count to 0' }))
    expect(patch).toHaveBeenCalledWith(getTimesheet.mock.calls[0][0], { post_count: 0 })
    await waitFor(() => expect(glance.queryByText('Leave does not fit below the line')).not.toBeInTheDocument())
    expect(glance.getByRole('group', { name: 'Checks' })).toHaveFocus()
  })

  it.each(['Previous month', 'Drivers'])('keeps the destination sealed when a Checks save completes after selecting %s', async (navigation) => {
    const user = userEvent.setup()
    const { original, previous } = checksPeriods()
    const destination = navigation === 'Drivers' ? { ...original, sheet: 'drivers' } as const : previous
    const originalGrid = { ...CHECK_FIX_MONTH, ...original }
    const destinationGrid = {
      ...CHECK_FIX_MONTH,
      ...destination,
      closed_at: '2026-07-31T12:00:00Z',
      rows: [{ ...CHECK_FIX_ROW, name_en: 'Employee on the closed sheet' }],
    }
    const savedGrid = { ...originalGrid, post_count: 0, blocking: [] }
    const refreshedSibling = { ...destinationGrid, post_count: 0 }
    getTimesheet.mockResolvedValue(refreshedSibling)
    const response = deferred<TimesheetGridResponse>()
    const patch = vi.mocked(api.patchTimesheetPeriod)
    patch.mockReturnValueOnce(response.promise)
    const qc = renderCachedTimesheets(originalGrid, destinationGrid)

    const glance = within(screen.getByTestId('timesheet-glance'))
    await user.click(glance.getByRole('button', { name: /^checks/i }))
    await user.click(glance.getByRole('button', { name: 'Set post count to 0' }))
    expect(patch).toHaveBeenCalledWith(original, { post_count: 0 })

    await user.click(screen.getByRole('button', { name: navigation }))
    expect(await screen.findByText('Employee on the closed sheet')).toBeInTheDocument()
    expect(glance.queryByRole('button', { name: 'Set post count to 0' })).not.toBeInTheDocument()
    await act(async () => response.resolve(savedGrid))
    await waitFor(() => expect(qc.isMutating()).toBe(0))

    if (navigation === 'Drivers') {
      expect(getTimesheet).toHaveBeenCalledExactlyOnceWith(destination)
      expect(qc.getQueryData(timesheetMonthKey(destination))).toEqual(refreshedSibling)
    } else {
      expect(getTimesheet).not.toHaveBeenCalled()
      expect(qc.getQueryData<TimesheetGridResponse>(timesheetMonthKey(destination))?.closed_at).toBe(destinationGrid.closed_at)
    }
    expect(qc.getQueryData(timesheetMonthKey(original))).toEqual(savedGrid)
    expect(screen.getByText('Employee on the closed sheet')).toBeInTheDocument()
  })

  it('keeps an identical designation check actionable in the next month while the first save is pending', async () => {
    const user = userEvent.setup()
    const { original, next } = checksPeriods()
    listDesignations.mockResolvedValue([DESIGNATION])
    const response = deferred<void>()
    const save = vi.mocked(api.setTimesheetRoster)
    save.mockReturnValueOnce(response.promise)
    // A later month can still lack a designation after refreshing, for example
    // when its own effective-dated assignment clears an earlier one.
    const nextGrid = { ...CHECK_FIX_MONTH, ...next, rows: [{ ...CHECK_FIX_ROW, name_en: 'Employee in the next month' }] }
    getTimesheet.mockResolvedValue(nextGrid)
    const qc = renderCachedTimesheets({ ...CHECK_FIX_MONTH, ...original }, nextGrid)

    const glance = within(screen.getByTestId('timesheet-glance'))
    await user.click(glance.getByRole('button', { name: /^checks/i }))
    await user.click(await glance.findByRole('button', { name: 'Assign designation' }))
    await user.click(screen.getByRole('menuitem', { name: DESIGNATION.name_en }))
    expect(save).toHaveBeenCalledWith({
      year: original.year,
      month: original.month,
      assignments: [{ employee_id: CHECK_FIX_ROW.employee_id, designation_id: DESIGNATION.id }],
    })
    expect(glance.getByRole('button', { name: /^saving/i })).toHaveAttribute('aria-busy', 'true')

    await user.click(screen.getByRole('button', { name: 'Next month' }))
    expect(screen.getByText('Employee in the next month')).toBeInTheDocument()
    const nextFix = glance.getByRole('button', { name: 'Assign designation' })
    expect(nextFix).toHaveAttribute('aria-busy', 'false')
    nextFix.focus()

    await act(async () => response.resolve())
    await waitFor(() => expect(qc.isMutating()).toBe(0))
    expect(nextFix).toHaveFocus()
    await user.click(nextFix)
    expect(screen.getByRole('menuitem', { name: DESIGNATION.name_en })).toBeInTheDocument()
  })

  it('refreshes a cached future designation check after a roster fix without invalidating earlier or other data', async () => {
    const user = userEvent.setup()
    const { original, previous, next } = checksPeriods()
    const futureDrivers = { ...next, sheet: 'drivers' } as const
    const monthOnlyIssue = {
      ...CHECK_FIX_MONTH,
      blocking: CHECK_FIX_MONTH.blocking.filter(({ kind }) => kind === 'no_designation'),
      warnings: [],
    }
    getTimesheet.mockImplementation(async (params) => ({
      ...monthOnlyIssue,
      ...params,
      rows: [{ ...CHECK_FIX_ROW, designation_id: DESIGNATION.id }],
      blocking: [],
    }))
    listDesignations.mockResolvedValue([DESIGNATION])
    vi.mocked(api.setTimesheetRoster).mockResolvedValueOnce(undefined)
    const qc = renderCachedTimesheets(
      { ...monthOnlyIssue, ...previous },
      { ...monthOnlyIssue, ...original },
      { ...monthOnlyIssue, ...next },
      { ...monthOnlyIssue, ...futureDrivers },
    )
    const otherKey = ['timesheet', 'overview']
    qc.setQueryData(otherKey, {})

    const glance = within(screen.getByTestId('timesheet-glance'))
    await user.click(glance.getByRole('button', { name: /^checks/i }))
    await user.click(await glance.findByRole('button', { name: 'Assign designation' }))
    await user.click(screen.getByRole('menuitem', { name: DESIGNATION.name_en }))
    const allClear = '✓ Every check passed. Both workbooks are ready.'
    expect(await glance.findByText(allClear)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Next month' }))
    expect(await glance.findByText(allClear)).toBeInTheDocument()
    expect(glance.queryByRole('button', { name: 'Assign designation' })).not.toBeInTheDocument()
    expect(qc.getQueryState(timesheetMonthKey(futureDrivers))?.isInvalidated).toBe(true)
    expect(qc.getQueryState(timesheetMonthKey(previous))?.isInvalidated).toBe(false)
    expect(qc.getQueryState(otherKey)?.isInvalidated).toBe(false)
  })

  it.each([
    { action: 'Set post count to 0', navigate: false },
    { action: 'Assign designation', navigate: false },
    { action: 'Set post count to 0', navigate: true },
    { action: 'Assign designation', navigate: true },
  ])('refreshes the sealed submission after refusing "$action" (navigates: $navigate)', async ({ action, navigate }) => {
    const user = userEvent.setup()
    const { original, next } = checksPeriods()
    const originalGrid = { ...CHECK_FIX_MONTH, ...original }
    const sealed = { ...originalGrid, closed_at: '2026-07-31T12:00:00Z' }
    getTimesheet.mockResolvedValue(sealed)
    listDesignations.mockResolvedValue([DESIGNATION])
    const rosterResponse = deferred<void>()
    const patchResponse = deferred<TimesheetGridResponse>()
    const isRoster = action === 'Assign designation'
    if (isRoster) vi.mocked(api.setTimesheetRoster).mockReturnValueOnce(rosterResponse.promise)
    else vi.mocked(api.patchTimesheetPeriod).mockReturnValueOnce(patchResponse.promise)
    const activeResponse = isRoster ? rosterResponse : patchResponse
    const qc = renderCachedTimesheets(originalGrid, { ...CHECK_FIX_MONTH, ...next })

    const glance = within(screen.getByTestId('timesheet-glance'))
    await user.click(glance.getByRole('button', { name: /^checks/i }))
    await user.click(await glance.findByRole('button', { name: action }))
    if (isRoster) await user.click(screen.getByRole('menuitem', { name: DESIGNATION.name_en }))
    expect(glance.getByRole('button', { name: /^saving/i })).toHaveAttribute('aria-busy', 'true')

    if (navigate) await user.click(screen.getByRole('button', { name: 'Next month' }))
    await act(async () => activeResponse.reject(new ApiError(409, 'TIMESHEET_CLOSED', 'The submitted month is sealed.')))
    await waitFor(() => expect(qc.isMutating()).toBe(0))
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(isRoster
      ? 'This month is closed — the grid is frozen as printed.'
      : 'The submitted month is sealed.')

    if (navigate) {
      expect(getTimesheet).not.toHaveBeenCalled()
      expect(glance.getByRole('button', { name: action })).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Previous month' }))
    }
    await waitFor(() => expect(getTimesheet).toHaveBeenCalledExactlyOnceWith(original))
    await waitFor(() => expect(glance.queryByRole('button', { name: action })).not.toBeInTheDocument())
    expect(qc.getQueryData<TimesheetGridResponse>(timesheetMonthKey(original))?.closed_at).toBe(sealed.closed_at)
  })

  it('offers ranked active designations from both sheets and saves one assignment outside the roster draft', async () => {
    const user = userEvent.setup()
    const driver = { ...DESIGNATION, id: 2, name_en: 'Test driving post', sheet: 'drivers', rank_order: 2 }
    const extraMain = { ...DESIGNATION, id: 3, name_en: 'Test alternate post', rank_order: 3 }
    const inactive = { ...DESIGNATION, id: 4, name_en: 'Test retired post', active: false }
    const firstDriver = { ...driver, id: 5, name_en: 'Test lead driver', rank_order: 1 }
    const leaver = {
      ...CHECK_FIX_ROW,
      employee_id: 'TEST-LEAVER',
      name_en: 'Sample departing employee',
      nationality_en: 'India',
      designation_id: DESIGNATION.id,
      designation_en: DESIGNATION.name_en,
      designation_ar: DESIGNATION.name_ar,
      rank_order: DESIGNATION.rank_order,
      left_day: 17,
      row_no: 2,
    }
    listDesignations.mockResolvedValue([driver, extraMain, inactive, firstDriver, DESIGNATION])
    getTimesheet.mockResolvedValue({
      ...CHECK_FIX_MONTH,
      rows: [CHECK_FIX_ROW, leaver],
      blocking: CHECK_FIX_MONTH.blocking.filter(({ kind }) => kind === 'no_designation'),
    })
    const save = vi.mocked(api.setTimesheetRoster)
    save.mockImplementation(async () => {
      getTimesheet.mockResolvedValue({ ...CHECK_FIX_MONTH, rows: [leaver], blocking: [] })
    })
    renderPage()

    await screen.findByText(CHECK_FIX_ROW.name_en)
    const glance = within(screen.getByTestId('timesheet-glance'))
    await user.click(glance.getByRole('button', { name: /^checks/i }))
    await user.click(screen.getByRole('button', { name: 'Edit roster' }))
    expect(glance.queryByRole('button', { name: 'Assign designation' })).not.toBeInTheDocument()
    await user.click(within(screen.getByRole('group', { name: 'Edit roster' })).getByRole('button', { name: 'Cancel' }))
    await user.click(glance.getByRole('button', { name: 'Assign designation' }))
    const menu = within(screen.getByRole('menu', { name: 'Assign designation' }))
    expect(menu.getAllByRole('group').map((group) => group.getAttribute('aria-label'))).toEqual([
      'Replace someone who left', 'All staff', 'Drivers',
    ])
    expect(menu.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      `${leaver.name_en} · ${leaver.designation_en}`,
      DESIGNATION.name_en,
      extraMain.name_en,
      firstDriver.name_en,
      driver.name_en,
    ])
    await user.click(menu.getByRole('menuitem', { name: driver.name_en }))
    const { year, month } = getTimesheet.mock.calls[0][0]
    expect(save).toHaveBeenCalledWith({
      year,
      month,
      assignments: [{ employee_id: CHECK_FIX_ROW.employee_id, designation_id: driver.id }],
    })
    await waitFor(() => expect(glance.queryByText('No designation')).not.toBeInTheDocument())
    expect(glance.getByRole('group', { name: 'Checks' })).toHaveFocus()
  })

  it('reports an inactive designation once in local copy and reloads the catalog and month', async () => {
    const user = userEvent.setup()
    listDesignations.mockResolvedValueOnce([DESIGNATION]).mockResolvedValue([])
    getTimesheet.mockResolvedValue({
      ...CHECK_FIX_MONTH,
      blocking: CHECK_FIX_MONTH.blocking.filter(({ kind }) => kind === 'no_designation'),
    })
    vi.mocked(api.setTimesheetRoster).mockRejectedValueOnce(
      new ApiError(422, 'DESIGNATION_INACTIVE', 'Roster assignments require active designations.'),
    )
    renderPage()

    await screen.findByText(CHECK_FIX_ROW.name_en)
    const glance = within(screen.getByTestId('timesheet-glance'))
    await user.click(glance.getByRole('button', { name: /^checks/i }))
    await user.click(await glance.findByRole('button', { name: 'Assign designation' }))
    await user.click(screen.getByRole('menuitem', { name: DESIGNATION.name_en }))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
      'That designation no longer takes new assignments — the catalog has been reloaded.',
    ))
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(listDesignations).toHaveBeenCalledTimes(2)
    expect(getTimesheet).toHaveBeenCalledTimes(2)
    expect(glance.getByText('No designation')).toBeInTheDocument()
    await waitFor(() => expect(glance.queryByRole('button', { name: 'Assign designation' })).not.toBeInTheDocument())
  })

  it('returns focus to Checks after saving nationality from its inline picker', async () => {
    const user = userEvent.setup()
    vi.mocked(api.listEmployeeNationalities).mockResolvedValue(COUNTRIES)
    getTimesheet.mockResolvedValue(NATIONALITY_MONTH)
    vi.mocked(api.updateEmployee).mockImplementationOnce(async () => {
      getTimesheet.mockResolvedValue({ ...EMPTY_MONTH, rows: [{ ...ROW, nationality_en: 'Jordan' }] })
      return SAVED_EMPLOYEE
    })
    renderPage()

    await screen.findByTestId('timesheet-row')
    const glance = within(screen.getByTestId('timesheet-glance'))
    await user.click(glance.getByRole('button', { name: /^checks/i }))
    await user.click(glance.getByRole('button', { name: 'Set nationality' }))
    const search = screen.getByRole('combobox', { name: 'Search countries' })
    await user.type(search, 'jordan')
    await screen.findByRole('option', { name: /jordan/i })
    await user.keyboard('{ArrowDown}{Enter}')

    expect(await glance.findByText(/every check passed/i)).toBeInTheDocument()
    expect(glance.getByRole('group', { name: 'Checks' })).toHaveFocus()
  })

  it('filters from the bottom panel and the side through one page filter', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('MOHAMMED ASLAM')

    await user.click(screen.getByTestId('glance-toggle'))
    await user.click(screen.getByRole('button', { name: /^codes — cells by code$/i }))
    const panel = await screen.findByRole('region', { name: /cells by code/i })
    await user.click(within(panel).getByRole('button', { name: /annual leave/i }))

    // Closes the panel, restores the side on codes, then filters — in that
    // order, so the operator never loses sight of what was pressed.
    expect(screen.queryByRole('region', { name: /cells by code/i })).not.toBeInTheDocument()
    expect(await screen.findByTestId('code-filter-bar')).toBeInTheDocument()
    const glance = screen.getByTestId('timesheet-glance')
    expect(within(glance).getByRole('button', { name: /^cells by code$/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(within(glance).getByRole('button', { name: /annual leave/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getAllByTestId('timesheet-row')).toHaveLength(4)

    // The same code from the side is the same one filter, not a second one.
    await user.click(screen.getByRole('button', { name: /clear filter/i }))
    expect(screen.getAllByTestId('timesheet-row')).toHaveLength(5)
    await user.click(within(glance).getByRole('button', { name: /annual leave/i }))
    expect(await screen.findByTestId('code-filter-bar')).toBeInTheDocument()
    expect(screen.getAllByTestId('timesheet-row')).toHaveLength(4)
  })

  it('jumps to the row of a finding, and jumps again on a repeat', async () => {
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView')
    const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'animate')
    const animate = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'animate', {
      configurable: true,
      value: animate,
    })
    try {
      const user = userEvent.setup()
      renderPage()
      await screen.findByText('MOHAMMED ASLAM')
      const glance = screen.getByTestId('timesheet-glance')

      // A filter on, so the jump has one to clear.
      await user.click(within(glance).getByRole('button', { name: /annual leave/i }))
      expect(screen.getAllByTestId('timesheet-row')).toHaveLength(4)
      await user.click(within(glance).getByRole('button', { name: /^checks/i }))

      const line = screen.getByTestId('check-issue-G7091-no_designation-0')
      scroll.mockClear()
      animate.mockClear()
      await user.click(within(line).getByRole('button', { name: /show row/i }))

      expect(screen.queryByTestId('code-filter-bar')).not.toBeInTheDocument()
      expect(screen.getAllByTestId('timesheet-row')).toHaveLength(5)
      expect(
        screen.getByTestId('timesheet-scroll').querySelector('tr[data-employee="G7091"]'),
      ).toHaveAttribute('data-selected', '1')
      expect(scroll).toHaveBeenCalledWith({ block: 'center', inline: 'nearest' })

      expect(animate).toHaveBeenCalledTimes(1)

      // The same man, again. Nothing about the page's state changed, so without
      // a fresh cue the second press is dead — which is the whole point of it.
      const before = scroll.mock.calls.length
      await user.click(within(line).getByRole('button', { name: /show row/i }))
      expect(scroll.mock.calls.length).toBeGreaterThan(before)
      expect(animate).toHaveBeenCalledTimes(2)
    } finally {
      scroll.mockRestore()
      if (descriptor) Object.defineProperty(HTMLElement.prototype, 'animate', descriptor)
      else Reflect.deleteProperty(HTMLElement.prototype, 'animate')
    }
  })

  it('jumps from a nationality check, saves a canonical country, and refreshes the export checks', async () => {
    const catalog = vi.mocked(api.listEmployeeNationalities).mockResolvedValue(COUNTRIES)
    let finishSave: (() => void) | undefined
    const save = vi.mocked(api.updateEmployee)
      .mockRejectedValueOnce(new Error('Network failure'))
      .mockImplementationOnce(() => new Promise((resolve) => {
        finishSave = () => resolve(SAVED_EMPLOYEE)
      }))
    getTimesheet.mockResolvedValue(NATIONALITY_MONTH)
    const user = userEvent.setup()
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView')
    try {
      renderPage()
      const row = await screen.findByTestId('timesheet-row')
      const trigger = within(row).getByRole('button', { name: 'Set nationality' })
      const grid = screen.getByTestId('timesheet-scroll')
      grid.scrollLeft = 320
      const exportButton = within(screen.getByTestId('timesheet-dock')).getByRole('button', {
        name: /^.*attendance$/i,
      })
      expect(exportButton).toBeDisabled()
      await user.click(screen.getByRole('button', { name: /^checks/i }))
      await user.click(screen.getByText(/nationality not recognised/i))

      expect(row).toHaveAttribute('data-selected', '1')
      expect(scroll.mock.contexts).toContain(row)
      expect(grid.scrollLeft).toBe(0)
      expect(trigger).toHaveFocus()
      expect(catalog).not.toHaveBeenCalled()

      await user.keyboard('{Enter}')
      let search = screen.getByRole('combobox', { name: 'Search countries' })
      expect(search).toHaveFocus()
      await user.type(search, 'jordan')
      expect(await screen.findAllByRole('option')).toHaveLength(1)
      await user.keyboard('{Escape}')
      expect(screen.queryByRole('combobox', { name: 'Search countries' })).not.toBeInTheDocument()
      expect(trigger).toHaveFocus()

      await user.keyboard('{Enter}')
      search = screen.getByRole('combobox', { name: 'Search countries' })
      await user.type(search, 'الاردن')
      const option = screen.getByRole('option', { name: /jordan/i })
      expect(screen.queryByRole('option', { name: /emirates/i })).not.toBeInTheDocument()
      expect(catalog).toHaveBeenCalledTimes(1)
      await user.keyboard('{ArrowUp}')
      expect(search).toHaveAttribute('aria-activedescendant', option.id)
      expect(option).toHaveAttribute('aria-selected', 'true')
      await user.keyboard('{Enter}')
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
        'Could not save the nationality. Try choosing the country again.',
      ))
      expect(search).toHaveFocus()
      expect(exportButton).toBeDisabled()

      await user.click(option)
      expect(await screen.findByText('Saving…')).toBeInTheDocument()
      expect(option).toBeDisabled()
      expect(save).toHaveBeenLastCalledWith('G1001', { nationality: 'الأردن' })
      expect(getTimesheet).toHaveBeenCalledTimes(1)
      getTimesheet.mockResolvedValue({
        ...NATIONALITY_MONTH,
        rows: [{ ...ROW, nationality_en: 'Jordan' }],
        blocking: [],
      })
      await act(async () => { finishSave?.() })
      expect(await within(row).findByRole('cell', { name: 'Jordan' })).toHaveFocus()
      expect(getTimesheet).toHaveBeenCalledTimes(2)
      expect(screen.queryByText(/nationality not recognised/i)).not.toBeInTheDocument()
      expect(trigger).not.toBeInTheDocument()
      expect(exportButton).toBeEnabled()
    } finally {
      scroll.mockRestore()
    }
  })

  it.each([
    ['KSA', 'Saudi Arabia'],
    ['u.a.e', 'United Arab Emirates'],
  ])('finds %s in the country aliases and shows %s', async (alias, label) => {
    vi.mocked(api.listEmployeeNationalities).mockResolvedValue(COUNTRIES)
    getTimesheet.mockResolvedValue(NATIONALITY_MONTH)
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Set nationality' }))
    await user.type(screen.getByRole('combobox', { name: 'Search countries' }), alias)

    const options = await screen.findAllByRole('option')
    expect(options).toHaveLength(1)
    expect(within(options[0]).getByText(label)).toBeInTheDocument()
  })

  it('opens the affected employee week from phone checks and focuses the Arabic nationality action', async () => {
    const restore = media(/max-width|width < 48rem/)
    vi.mocked(api.listEmployeeNationalities).mockResolvedValue(COUNTRIES)
    getTimesheet.mockResolvedValue(NATIONALITY_MONTH)
    try {
      await i18n.changeLanguage('ar')
      const user = userEvent.setup()
      renderPage()
      await user.click(await screen.findByRole('button', { name: /^الفحوصات/ }))
      await user.click(await screen.findByText(/الجنسية غير معروفة/))
      const heading = screen.getByRole('heading', { name: ROW.name_en })
      const trigger = screen.getByRole('button', { name: 'تحديد الجنسية' })
      await waitFor(() => expect(trigger).toHaveFocus())
      await user.keyboard('{Enter}')
      const dialog = screen.getByRole('dialog', { name: 'تحديد الجنسية' })
      expect(dialog).toHaveAttribute('dir', 'rtl')
      const option = await within(dialog).findByRole('option', { name: /الأردن.*Jordan/ })
      expect(within(option).getByText('الأردن')).toHaveAttribute('lang', 'ar')
      expect(within(option).getByText('Jordan')).toHaveAttribute('lang', 'en')
      await user.keyboard('{Escape}')
      expect(trigger).toHaveFocus()
      expect(heading).toBeInTheDocument()
    } finally {
      restore()
      await act(async () => { await i18n.changeLanguage('en') })
    }
  })
  it('clears a stale row-jump cue when a code filter supersedes it', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'animate')
    const animate = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'animate', {
      configurable: true,
      value: animate,
    })
    try {
      const user = userEvent.setup()
      renderPage()
      await screen.findByText('MOHAMMED ASLAM')
      await user.click(within(screen.getByTestId('timesheet-glance')).getByRole('button', { name: /^checks/i }))
      await user.click(
        within(screen.getByTestId('check-issue-G7091-no_designation-0')).getByRole('button', {
          name: /show row/i,
        }),
      )
      expect(animate).toHaveBeenCalledTimes(1)
      await user.click(within(screen.getByTestId('timesheet-glance')).getByRole('button', { name: /^cells by code$/i }))
      await user.click(within(screen.getByTestId('timesheet-glance')).getByRole('button', { name: /annual leave/i }))
      await screen.findByTestId('code-filter-bar')
      const afterFilter = animate.mock.calls.length
      await user.click(screen.getByRole('button', { name: /clear filter/i }))
      expect(animate).toHaveBeenCalledTimes(afterFilter)
    } finally {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, 'animate', descriptor)
      else Reflect.deleteProperty(HTMLElement.prototype, 'animate')
    }
  })

  it('centres the jumped row without the pulse when motion is reduced', async () => {
    const restore = media(/prefers-reduced-motion/)
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView')
    const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'animate')
    const animate = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'animate', {
      configurable: true,
      value: animate,
    })
    try {
      const user = userEvent.setup()
      renderPage()
      await screen.findByText('MOHAMMED ASLAM')
      await user.click(screen.getByRole('button', { name: /^checks/i }))
      scroll.mockClear()
      await user.click(
        within(screen.getByTestId('check-issue-G7091-no_designation-0')).getByRole('button', {
          name: /show row/i,
        }),
      )
      expect(scroll).toHaveBeenCalledWith({ block: 'center', inline: 'nearest' })
      expect(animate).not.toHaveBeenCalled()
    } finally {
      scroll.mockRestore()
      restore()
      if (descriptor) Object.defineProperty(HTMLElement.prototype, 'animate', descriptor)
      else Reflect.deleteProperty(HTMLElement.prototype, 'animate')
    }
  })

  describe('under ar', () => {
    beforeAll(async () => {
      await i18n.changeLanguage('ar')
    })
    afterAll(async () => {
      await i18n.changeLanguage('en')
    })

    it('keeps the glance at the inline end, with no physical offsets', async () => {
      renderPage()
      await screen.findByText('MOHAMMED ASLAM')
      expect(document.documentElement.dir).toBe('rtl')

      const body = screen.getByTestId('timesheet-body')
      const glance = screen.getByTestId('timesheet-glance')
      // Grid tracks follow the writing direction, so the second track IS the
      // inline end in Arabic — one declaration, mirrored by the engine.
      expect(body.lastElementChild).toBe(glance)
      const physical = [glance, ...Array.from(glance.querySelectorAll('*'))]
        .flatMap((node) => Array.from((node as HTMLElement).classList))
        .map((token) => token.slice(token.lastIndexOf(':') + 1))
        .filter((token) => /^(?:m[lr]|p[lr]|border-[lr]|left|right)-/.test(token))
      expect(physical).toEqual([])
    })
  })
})

describe('useSetCell', () => {
  const params = { year: 2026, month: 7, sheet: 'main' } as const

  /**
   * Returns the client as well as the hook. The hook's rendered value lags the
   * cache by a render, so an end-state assertion that must not be satisfied by
   * a stale paint reads the cache directly.
   */
  function renderCellHook() {
    const qc = makeQc()
    const rendered = renderHook(
      () => ({ read: useTimesheetGrid(params), write: useSetCell(params) }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={qc}>{children}</QueryClientProvider>
        ),
      },
    )
    const cachedCode = (day: number) =>
      qc.getQueryData<TimesheetGridResponse>(['timesheet', 2026, 7, 'main'])?.rows[0]
        .codes[day - 1]
    return { ...rendered, qc, cachedCode }
  }

  it('paints the cell before the server answers and keeps the server grid', async () => {
    getTimesheet.mockResolvedValue({ ...EMPTY_MONTH, rows: [ROW] })
    const served: TimesheetGridResponse = {
      ...EMPTY_MONTH,
      rows: [{ ...ROW, codes: ROW.codes.map((c, i) => (i === 2 ? 'AL' : c)) }],
    }
    let release: (grid: TimesheetGridResponse) => void = () => {}
    setTimesheetCell.mockReturnValue(
      new Promise<TimesheetGridResponse>((resolve) => {
        release = resolve
      }),
    )

    const { result } = renderCellHook()
    await waitFor(() => expect(result.current.read.rows).toHaveLength(1))

    act(() => {
      result.current.write.mutate({ employeeId: 'G1001', day: 3, code: 'AL' })
    })
    await waitFor(() => expect(result.current.read.rows[0].codes[2]).toBe('AL'))

    await act(async () => {
      release(served)
    })
    await waitFor(() => expect(result.current.read.rows[0].codes[2]).toBe('AL'))
    expect(getTimesheet).toHaveBeenCalledTimes(1) // the write answered with the grid
  })

  it('invalidates the global absence register after a successful cell edit', async () => {
    getTimesheet.mockResolvedValue({ ...EMPTY_MONTH, rows: [ROW] })
    const served: TimesheetGridResponse = {
      ...EMPTY_MONTH,
      rows: [{ ...ROW, codes: ROW.codes.map((code, index) => (index === 2 ? 'AB' : code)) }],
    }
    setTimesheetCell.mockResolvedValue(served)
    const { result, qc } = renderCellHook()
    qc.setQueryData(['absence-register'], { rows: [{ employee_id: 'G1001' }] })
    await waitFor(() => expect(result.current.read.rows).toHaveLength(1))

    await act(async () => {
      await result.current.write.mutateAsync({ employeeId: 'G1001', day: 3, code: 'AB' })
    })

    expect(qc.getQueryState(['absence-register'])?.isInvalidated).toBe(true)
  })

  // The load-bearing case for Task 8, whose whole job is drag-to-fill: two
  // writes from one gesture, the second one refused.
  it('keeps a succeeded write\u2019s server answer when a queued write then fails', async () => {
    getTimesheet.mockResolvedValue({ ...EMPTY_MONTH, rows: [ROW] })
    // The server's answer to the FIRST write. Its recomputed month facts are
    // the ones the release decision is made from, and nothing local can
    // reproduce them.
    const servedFirst: TimesheetGridResponse = {
      ...EMPTY_MONTH,
      post_count: 250,
      blocking: [ISSUE],
      rows: [{ ...ROW, codes: ROW.codes.map((c, i) => (i === 2 ? 'AL' : c)) }],
    }

    const inFlight: {
      resolve: (grid: TimesheetGridResponse) => void
      reject: (err: Error) => void
    }[] = []
    setTimesheetCell.mockImplementation(
      () =>
        new Promise<TimesheetGridResponse>((resolve, reject) => {
          inFlight.push({ resolve, reject })
        }),
    )

    const { result } = renderCellHook()
    await waitFor(() => expect(result.current.read.rows).toHaveLength(1))

    act(() => {
      result.current.write.mutate({ employeeId: 'G1001', day: 3, code: 'AL' })
      result.current.write.mutate({ employeeId: 'G1001', day: 4, code: 'SL ' })
    })
    // Both cells paint at once — the scope holds the REQUEST back, not the fill.
    await waitFor(() => {
      expect(result.current.read.rows[0].codes[2]).toBe('AL')
      expect(result.current.read.rows[0].codes[3]).toBe('SL ')
    })
    expect(setTimesheetCell).toHaveBeenCalledTimes(1)

    await act(async () => {
      inFlight[0].resolve(servedFirst)
    })
    // The server's counts landed, and the queued cell was NOT un-painted.
    await waitFor(() => expect(result.current.read.postCount).toBe(250))
    expect(result.current.read.blocking).toHaveLength(1)
    expect(result.current.read.rows[0].codes[3]).toBe('SL ')
    await waitFor(() => expect(inFlight).toHaveLength(2))

    await act(async () => {
      inFlight[1].reject(new Error('Day 4 is outside the month.'))
    })
    // ONE cell goes back. The first write's server answer survives it: a
    // wholesale snapshot restore would put 249 and zero blocking checks back on
    // screen, which is the release decision made from a grid nobody sent.
    await waitFor(() => expect(result.current.read.rows[0].codes[3]).toBe('P'))
    expect(result.current.read.rows[0].codes[2]).toBe('AL')
    expect(result.current.read.postCount).toBe(250)
    expect(result.current.read.blocking).toHaveLength(1)
    expect(toast.error).toHaveBeenCalledWith('Something went wrong')
  })

  /**
   * Two writes to ONE cell, both refused. Reachable from the shipped Undo
   * button, which re-issues the same cell, and from any second click on a cell
   * whose first write has not answered — and both refusals are the ordinary
   * case once the month is sealed or an `edit` grant has gone stale.
   */
  it('leaves the last confirmed code, not the first refusal\u2019s, when both writes fail', async () => {
    getTimesheet.mockResolvedValue({ ...EMPTY_MONTH, rows: [ROW] })
    const inFlight: { reject: (err: Error) => void }[] = []
    setTimesheetCell.mockImplementation(
      () => new Promise<TimesheetGridResponse>((_resolve, reject) => { inFlight.push({ reject }) }),
    )

    const { result, cachedCode } = renderCellHook()
    await waitFor(() => expect(result.current.read.rows).toHaveLength(1))

    // Two ticks, one cell — the shipped Undo route, and any second click on a
    // cell whose first write has not answered. The first write's paint is
    // already in the cache when the second reads it.
    act(() => {
      result.current.write.mutate({ employeeId: 'G1001', day: 3, code: 'AL' })
    })
    await waitFor(() => expect(result.current.read.rows[0].codes[2]).toBe('AL'))
    act(() => {
      result.current.write.mutate({ employeeId: 'G1001', day: 3, code: 'SL ' })
    })
    await waitFor(() => expect(result.current.read.rows[0].codes[2]).toBe('SL '))
    await act(async () => {
      inFlight[0].reject(new Error('The month is closed.'))
    })
    await waitFor(() => expect(inFlight).toHaveLength(2))
    await act(async () => {
      inFlight[1].reject(new Error('The month is closed.'))
    })

    // 'P' is the last thing the server confirmed. 'AL' would be the first
    // refusal's code — refused twice, and still on screen.
    //
    // Read from the CACHE, and only once both refusals have been reported. The
    // cell legitimately passes through 'P' after the first refusal, and the
    // hook's rendered value lags the cache by a render, so polling the rendered
    // value for 'P' passes on that stale paint even when the second refusal
    // ends on 'AL'. `onError` writes the cache before it toasts, so two toasts
    // means the second revert has already landed.
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2))
    expect(cachedCode(3)).toBe('P')
  })

  it('rolls a refused write back to an accepted one, not to what preceded it', async () => {
    getTimesheet.mockResolvedValue({ ...EMPTY_MONTH, rows: [ROW] })
    // The first write is ACCEPTED, so 'AL' is confirmed for day 3.
    const servedFirst: TimesheetGridResponse = {
      ...EMPTY_MONTH,
      rows: [{ ...ROW, codes: ROW.codes.map((c, i) => (i === 2 ? 'AL' : c)) }],
    }
    const inFlight: {
      resolve: (grid: TimesheetGridResponse) => void
      reject: (err: Error) => void
    }[] = []
    setTimesheetCell.mockImplementation(
      () =>
        new Promise<TimesheetGridResponse>((resolve, reject) => {
          inFlight.push({ resolve, reject })
        }),
    )

    const { result, cachedCode } = renderCellHook()
    await waitFor(() => expect(result.current.read.rows).toHaveLength(1))

    act(() => {
      result.current.write.mutate({ employeeId: 'G1001', day: 3, code: 'AL' })
    })
    await waitFor(() => expect(result.current.read.rows[0].codes[2]).toBe('AL'))
    act(() => {
      result.current.write.mutate({ employeeId: 'G1001', day: 3, code: 'SL ' })
    })
    await waitFor(() => expect(result.current.read.rows[0].codes[2]).toBe('SL '))

    await act(async () => {
      inFlight[0].resolve(servedFirst)
    })
    await waitFor(() => expect(inFlight).toHaveLength(2))
    await act(async () => {
      inFlight[1].reject(new Error('Sick leave needs a note.'))
    })

    // Back to the ACCEPTED 'AL'. Rolling back to 'P' would discard a correction
    // the server had already taken — which is what a baseline inherited at
    // mutate time says, so the accepted answer has to overwrite it.
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(cachedCode(3)).toBe('AL')
    expect(toast.error).toHaveBeenCalledWith('Something went wrong')
  })
})
