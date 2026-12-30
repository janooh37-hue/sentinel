import '@testing-library/jest-dom/vitest'
import '@/lib/i18n'

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { ApiError, type AttendancePeriodRegister, type AttendancePeriodRow } from '@/lib/api'
import { AUTH_KEY } from '@/lib/authContext'

const { getAttendancePeriod, listAttendanceDay, fetchAttendancePeriodExport, attendanceRegisterPdf, dismissToast, errorToast, saveOrShareBlob } = vi.hoisted(() => ({
  attendanceRegisterPdf: vi.fn(),
  dismissToast: vi.fn(),
  errorToast: vi.fn(),
  saveOrShareBlob: vi.fn(),
  getAttendancePeriod: vi.fn(),
  listAttendanceDay: vi.fn(),
  fetchAttendancePeriodExport: vi.fn(),
}))

vi.mock('@/lib/api', async (orig) => {
  const real = await orig<typeof import('@/lib/api')>()
  return {
    ...real,
    api: {
      ...real.api,
      getAttendancePeriod,
      listAttendanceDay,
      fetchAttendancePeriodExport,
      attendanceRegisterPdf,
      listAttendanceExceptions: async () => ({ items: [], next_cursor: null }),
    },
  }
})
vi.mock('@/lib/pwaFileTransfer', () => ({ saveOrShareBlob }))
vi.mock('@/lib/toast', () => ({ toast: { loading: vi.fn(), success: vi.fn(), error: errorToast, dismiss: dismissToast } }))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ capabilities: new Set<string>(), isLoading: false, has: () => true }),
}))

import { AttendancePage } from './AttendancePage'
import { parsePeriod } from './attendancePeriod'

function row(caseId: number, date: string, unit: string, name: string, absent = false): AttendancePeriodRow {
  return {
    case_id: caseId, operational_date: date, employee_id: `G-${caseId}`, name_en: name, name_ar: null,
    duty_unit: unit, duty_post: 'Gate', shift_code: 'morning', presence_state: absent ? 'absent' : 'completed',
    scheduled_start_at: `${date}T01:00:00`, scheduled_end_at: `${date}T09:00:00`,
    first_punch_at: absent ? null : `${date}T01:47:00`, first_in_at: absent ? null : `${date}T01:47:00`,
    last_punch_at: absent ? null : `${date}T09:03:00`, final_out_at: absent ? null : `${date}T09:03:00`,
    punch_count: absent ? 0 : 2, late_minutes: absent ? null : 47, grace_minutes: 30,
    absence_due_at: `${date}T09:00:00`, absence_verifiable: true, judgment_due_at: `${date}T11:00:00`,
    on_leave: false, corrected: false, cover_outgoing: false,
  }
}

const ITEMS = [
  row(1, '2026-12-01', 'Alpha', 'Ahmed Ali'),
  row(2, '2026-12-03', 'Alpha', 'Salem Obaid', true),
  row(3, '2026-12-02', 'Bravo', 'Faisal Hamad', true),
]

function register(patch: Partial<AttendancePeriodRegister> = {}): AttendancePeriodRegister {
  return {
    period: { from_date: '2026-12-01', to_date: '2026-12-27', requested_to_date: '2026-12-27', days: 27, clamped: false },
    items: ITEMS, limited: false, matched: 3, people: 3, total: 40,
    counts: { verified: 37, late: 1, unpaired: 0, absent: 2, pending: 0, leave: 0, national_service: 0, corrected: 0 },
    shifts: { morning: { seen: 38, due: 40 } }, companies: ['Alpha', 'Bravo'],
    ...patch,
  }
}

let client: QueryClient

function open(search: string) {
  const router = createMemoryRouter([{ path: '/employees/attendance', element: <AttendancePage /> }, { path: '*', element: null }], {
    initialEntries: [`/employees/attendance${search}`],
  })
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
  return router
}

const DECEMBER = '?period=custom&from=2026-12-01&to=2026-12-27'
const button = (name: string | RegExp) => screen.getByRole('button', { name })

afterEach(() => { vi.useRealTimers() })

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-28T08:00:00Z') })
  vi.clearAllMocks()
  getAttendancePeriod.mockResolvedValue(register())
  listAttendanceDay.mockResolvedValue({ items: ITEMS, next_cursor: null })
  fetchAttendancePeriodExport.mockResolvedValue({ blob: new Blob(), filename: 'x.xlsx' })
  attendanceRegisterPdf.mockResolvedValue(new Blob())
})

it('prints every company of a period in one continuous list', async () => {
  open(`${DECEMBER}&state=late,absent`)
  await screen.findAllByTestId('attendance-register-unit')

  const paper = document.querySelector<HTMLElement>('.print-attendance')!
  expect(within(paper).getAllByRole('table', { hidden: true })).toHaveLength(1)
  expect(within(paper).getAllByTestId('attendance-print-unit').map((unit) => unit.textContent)).toEqual(['Alpha', 'Bravo'])
  const people = within(paper).getAllByTestId('attendance-print-person')
  expect(people.map((line) => line.textContent)).toEqual([
    expect.stringMatching(/^1Tue .*01\/12\/2026.*Ahmed Ali/),
    expect.stringMatching(/^2Thu .*03\/12\/2026.*Salem Obaid/),
    expect.stringMatching(/^3Wed .*02\/12\/2026.*Faisal Hamad/),
  ])
})

it('names the female staff unit in the language of the page, on screen and on paper', async () => {
  const items = [row(1, '2026-12-01', 'العنصر النسائي', 'Sample Name')]
  getAttendancePeriod.mockResolvedValue(register({ items, companies: ['العنصر النسائي'] }))
  open(DECEMBER)

  expect(await screen.findByRole('heading', { name: 'Female Staff' })).toBeInTheDocument()
  expect(document.querySelector('.print-attendance [data-testid="attendance-print-unit"]')).toHaveTextContent('Female Staff')
})

it('prints late before absent inside a company, whatever the dates', async () => {
  const items = [row(1, '2026-12-01', 'Alpha', 'Absent First', true), row(2, '2026-12-05', 'Alpha', 'Late Second'), row(3, '2026-12-02', 'Bravo', 'Other Company')]
  getAttendancePeriod.mockResolvedValue(register({ items }))
  open(`${DECEMBER}&state=late,absent`)
  await screen.findAllByTestId('attendance-register-unit')

  const people = within(document.querySelector<HTMLElement>('.print-attendance')!).getAllByTestId('attendance-print-person')
  expect(people.map((line) => line.textContent)).toEqual([
    expect.stringMatching(/^1.*Late Second/),
    expect.stringMatching(/^2.*Absent First/),
    expect.stringMatching(/^3.*Other Company/),
  ])
})

it('says how far the punches behind a period reach', async () => {
  getAttendancePeriod.mockResolvedValue(register({ punches_fresh_through: '2026-12-27T11:40:00Z' }))
  open(DECEMBER)
  expect(await screen.findByText(/15:40/)).toBeInTheDocument()
})

it('keeps both statuses when they are chosen in quick succession', async () => {
  const router = open(DECEMBER)
  await screen.findAllByTestId('attendance-register-unit')
  const [absent, late] = [button(/^Absent 2$/), button(/^Late 1$/)]
  absent.click()
  late.click()

  await waitFor(() => expect(new URLSearchParams(router.state.location.search).get('state')).toBe('late,absent'))
  await waitFor(() => expect(getAttendancePeriod).toHaveBeenLastCalledWith(
    expect.objectContaining({ from_date: '2026-12-01', to_date: '2026-12-27', state: 'late,absent' }),
  ))
  expect(listAttendanceDay).not.toHaveBeenCalled()
})

it('drops every row, on screen, on paper and in the cache, when access is refused', async () => {
  open(DECEMBER)
  await screen.findAllByTestId('attendance-register-unit')
  getAttendancePeriod.mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'no'))
  void client.refetchQueries({ queryKey: ['attendance-period'] })

  expect(await screen.findByRole('alert')).toBeInTheDocument()
  expect(document.querySelector('.print-attendance')).toBeNull()
  expect(document.body).not.toHaveTextContent('Ahmed Ali')
  expect(screen.queryByRole('option', { name: 'Alpha' })).toBeNull()
  expect(JSON.stringify(client.getQueryCache().getAll().map((query) => query.state.data ?? null))).not.toContain('Ahmed Ali')
  expect(button('Print register')).toBeDisabled()
})

it('has nothing to print while a new filter is still loading', async () => {
  open(DECEMBER)
  await screen.findAllByTestId('attendance-register-unit')
  expect(document.querySelector('.print-attendance')).not.toBeNull()
  getAttendancePeriod.mockReturnValue(new Promise(() => {}))
  await userEvent.click(button(/^Absent 2$/))

  await waitFor(() => expect(document.querySelector('.print-attendance')).toBeNull())
  expect(screen.getAllByTestId('attendance-register-unit')).not.toHaveLength(0)
})

it('keeps the verdicts of the rows on screen while a new filter is loading', async () => {
  const unjudged: AttendancePeriodRow = { ...row(4, '2026-12-04', 'Alpha', 'Never Came', true), presence_state: 'scheduled' }
  getAttendancePeriod.mockResolvedValue(register({ items: [unjudged] }))
  open(DECEMBER)
  const unit = await screen.findByTestId('attendance-register-unit')
  const verdict = unit.textContent
  expect(verdict).toContain('Absent')
  getAttendancePeriod.mockReturnValue(new Promise(() => {}))
  await userEvent.click(button(/^Absent 2$/))

  await waitFor(() => expect(getAttendancePeriod).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'absent' })))
  expect(screen.getByTestId('attendance-register-unit').textContent).toBe(verdict)
  expect(screen.getByRole('status', { name: 'Filter results' })).toHaveTextContent('still reflect the previous filters')
  expect(screen.getByTestId('attendance-register-unit').closest('[aria-busy="true"]')).not.toBeNull()
})

it('saves the rows the viewer may see now, not the ones read earlier', async () => {
  open(DECEMBER)
  await screen.findAllByTestId('attendance-register-unit')
  getAttendancePeriod.mockResolvedValue(register({ items: [ITEMS[2]!], companies: ['Bravo'] }))
  await userEvent.click(button('PDF'))

  await waitFor(() => expect(attendanceRegisterPdf).toHaveBeenCalled())
  const { html } = attendanceRegisterPdf.mock.calls[0]![0]
  expect(html).toContain('Faisal Hamad')
  expect(html).not.toContain('Ahmed Ali')
})

it('saves no PDF once access is refused', async () => {
  open(DECEMBER)
  await screen.findAllByTestId('attendance-register-unit')
  getAttendancePeriod.mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'no'))
  await userEvent.click(button('PDF'))

  expect(await screen.findByText('Attendance could not be loaded.')).toBeInTheDocument()
  expect(attendanceRegisterPdf).not.toHaveBeenCalled()
})

it('withholds the register when an Excel export is refused', async () => {
  open(DECEMBER)
  await screen.findAllByTestId('attendance-register-unit')
  fetchAttendancePeriodExport.mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'no'))
  getAttendancePeriod.mockReturnValue(new Promise(() => {}))
  await userEvent.click(button('Excel'))

  await waitFor(() => expect(document.querySelector('.print-attendance')).toBeNull())
  expect(document.body).not.toHaveTextContent('Ahmed Ali')
  expect(JSON.stringify(client.getQueryCache().getAll().map((query) => query.state.data ?? null))).not.toContain('Ahmed Ali')
})

it('shows no earlier rows when the page is opened again', async () => {
  const router = open(DECEMBER)
  await screen.findAllByTestId('attendance-register-unit')
  await act(() => router.navigate('/elsewhere'))
  await waitFor(() => expect(screen.queryByTestId('attendance-register-unit')).toBeNull())
  getAttendancePeriod.mockReturnValue(new Promise(() => {}))
  await act(() => router.navigate(`/employees/attendance${DECEMBER}`))

  expect(await screen.findByText('Loading…')).toBeInTheDocument()
  expect(document.body).not.toHaveTextContent('Ahmed Ali')
  expect(document.querySelector('.print-attendance')).toBeNull()
})

it('shows no earlier rows when the page is opened again during a refresh', async () => {
  const router = open(DECEMBER)
  await screen.findAllByTestId('attendance-register-unit')
  getAttendancePeriod.mockReturnValue(new Promise(() => {}))
  act(() => { void client.refetchQueries({ queryKey: ['attendance-period'] }) })
  await act(() => router.navigate('/elsewhere'))
  await act(() => router.navigate(`/employees/attendance${DECEMBER}`))

  expect(await screen.findByText('Loading…')).toBeInTheDocument()
  expect(document.body).not.toHaveTextContent('Ahmed Ali')
})

it('does not show the counts of a day beside a period that failed', async () => {
  const router = open('?date=2026-12-01')
  await screen.findAllByTestId('attendance-register-unit')
  expect(button(/^Absent [1-9]/)).toBeInTheDocument()
  getAttendancePeriod.mockRejectedValue(new ApiError(503, 'UNAVAILABLE', 'no'))
  await act(() => router.navigate(`/employees/attendance${DECEMBER}`))

  expect(await screen.findByRole('alert')).toHaveTextContent('Attendance could not be loaded.')
  expect(button(/^Absent 0$/)).toBeInTheDocument()
  expect(screen.queryByRole('option', { name: 'Alpha' })).toBeNull()
})

it('keeps the search and clear shortcuts, and leaves the day alone', async () => {
  const router = open(`${DECEMBER}&state=absent`)
  await screen.findAllByTestId('attendance-register-unit')
  await userEvent.keyboard('{ArrowLeft}')
  expect(router.state.location.search).toContain('period=custom')
  await userEvent.keyboard('{Escape}')
  await waitFor(() => expect(router.state.location.search).not.toContain('state='))
  await userEvent.keyboard('/')
  expect(screen.getByRole('searchbox')).toHaveFocus()
})

it.each(['Excel', 'PDF'])('does not save the %s of an account that has signed out', async (file) => {
  open(DECEMBER)
  client.setQueryData(AUTH_KEY, { id: 1 })
  await screen.findAllByTestId('attendance-register-unit')
  let finish!: () => void
  const slow = new Promise<void>((done) => { finish = done })
  fetchAttendancePeriodExport.mockReturnValue(slow.then(() => ({ blob: new Blob(), filename: 'x.xlsx' })))
  attendanceRegisterPdf.mockReturnValue(slow.then(() => new Blob()))
  await userEvent.click(button(file))
  await waitFor(() => expect(file === 'PDF' ? attendanceRegisterPdf : fetchAttendancePeriodExport).toHaveBeenCalled())
  client.setQueryData(AUTH_KEY, { id: 2 })
  finish()

  await waitFor(() => expect(dismissToast).toHaveBeenCalled())
  expect(saveOrShareBlob).not.toHaveBeenCalled()
})

it('saves no PDF when the search changes while the register is read again', async () => {
  open(DECEMBER)
  await screen.findAllByTestId('attendance-register-unit')
  let resolve!: (value: AttendancePeriodRegister) => void
  const promise = new Promise<AttendancePeriodRegister>((done) => { resolve = done })
  getAttendancePeriod.mockReturnValueOnce(promise)
  await userEvent.click(button('PDF'))
  await userEvent.type(screen.getByRole('searchbox'), 'salem')
  await waitFor(() => expect(getAttendancePeriod).toHaveBeenLastCalledWith(expect.objectContaining({ search: 'salem' })))
  resolve(register())

  await waitFor(() => expect(errorToast).toHaveBeenCalledWith('The register changed, so nothing was saved. Save the PDF again.', expect.anything()))
  expect(attendanceRegisterPdf).not.toHaveBeenCalled()
})

it('waits for the rows a holiday change brings before saving a PDF', async () => {
  open(DECEMBER)
  await screen.findAllByTestId('attendance-register-unit')
  getAttendancePeriod.mockReturnValueOnce(new Promise(() => {})).mockResolvedValue(register({ items: [ITEMS[2]!] }))
  await userEvent.click(button('PDF'))
  await waitFor(() => expect(getAttendancePeriod).toHaveBeenCalledTimes(2))
  act(() => { void client.invalidateQueries({ queryKey: ['attendance-period'] }) })

  await waitFor(() => expect(attendanceRegisterPdf).toHaveBeenCalled())
  expect(attendanceRegisterPdf.mock.calls[0]![0].html).not.toContain('Ahmed Ali')
})

it('saves no PDF from a read that was cancelled', async () => {
  open(DECEMBER)
  await screen.findAllByTestId('attendance-register-unit')
  getAttendancePeriod.mockReturnValue(new Promise(() => {}))
  await userEvent.click(button('PDF'))
  await waitFor(() => expect(getAttendancePeriod).toHaveBeenCalledTimes(2))
  act(() => { void client.cancelQueries({ queryKey: ['attendance-period'] }) })

  await waitFor(() => expect(errorToast).toHaveBeenCalledWith('The register changed, so nothing was saved. Save the PDF again.', expect.anything()))
  expect(attendanceRegisterPdf).not.toHaveBeenCalled()
})

it('lets the chosen shift be cleared when the period fails to load', async () => {
  getAttendancePeriod.mockRejectedValue(new ApiError(503, 'UNAVAILABLE', 'no'))
  const router = open(`${DECEMBER}&shift=morning`)
  await screen.findByRole('alert')
  await userEvent.click(button(/^Morning/))
  expect(new URLSearchParams(router.state.location.search).get('shift')).toBeNull()
})

it('drops an "on site now" filter that a period link carries', async () => {
  const router = open(`${DECEMBER}&who=notArrived`)
  await screen.findAllByTestId('attendance-register-unit')
  expect(document.querySelector('[data-testid="attendance-print-declaration"]')).not.toHaveTextContent(/not arrived/i)
  await waitFor(() => expect(router.state.location.search).not.toContain('who='))
})

it('stamps a saved PDF with the time it was saved', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true, now: new Date('2026-12-28T04:00:00Z') })
  try {
    open(DECEMBER)
    await screen.findAllByTestId('attendance-register-unit')
    const title = document.title
    vi.setSystemTime(new Date('2026-12-28T06:00:00Z'))
    fireEvent.click(button('PDF'))

    await waitFor(() => expect(attendanceRegisterPdf).toHaveBeenCalled())
    const html = String(attendanceRegisterPdf.mock.calls[0]![0].html)
    const stamp = new DOMParser().parseFromString(html, 'text/html').querySelector('[data-testid="attendance-print-stamp"]')
    expect(stamp?.textContent).toContain('10:00')
    expect(document.title).toBe(title)
  } finally {
    vi.useRealTimers()
  }
})

it('keeps the chosen shift clearable when the company has none', async () => {
  getAttendancePeriod.mockResolvedValue(register({ shifts: { night: { seen: 1, due: 1 } } }))
  const router = open(`${DECEMBER}&shift=morning&company=Alpha`)
  await screen.findAllByTestId('attendance-register-unit')

  await userEvent.click(button(/^Morning/))
  expect(new URLSearchParams(router.state.location.search).get('shift')).toBeNull()
})

it('reads the period again every minute', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    open(DECEMBER)
    await screen.findAllByTestId('attendance-register-unit')
    await vi.advanceTimersByTimeAsync(61_000)
    expect(getAttendancePeriod).toHaveBeenCalledTimes(2)
  } finally {
    vi.useRealTimers()
  }
})

it('never prints part of a register that is too long, but still offers Excel', async () => {
  getAttendancePeriod.mockResolvedValue(register({ items: [], limited: true, matched: 9000 }))
  open(DECEMBER)

  expect(await screen.findByText(/9000 rows match/)).toBeInTheDocument()
  expect(screen.getByRole('status', { name: 'Filter results' })).toBeEmptyDOMElement()
  expect(button('Print register')).toBeDisabled()
  expect(button('PDF')).toBeDisabled()
  expect(document.querySelector('.print-attendance')).toBeNull()
  await userEvent.click(button('Excel'))
  expect(fetchAttendancePeriodExport).toHaveBeenCalledTimes(1)
})

it('exports exactly the rows a search leaves on the day page', async () => {
  open('?date=2026-12-01')
  await screen.findAllByTestId('attendance-register-unit')
  await userEvent.type(screen.getByRole('searchbox'), 'salem')
  await userEvent.click(button('Excel'))

  await waitFor(() => expect(fetchAttendancePeriodExport).toHaveBeenCalledWith(
    expect.objectContaining({ from_date: '2026-12-01', to_date: '2026-12-01', case_ids: '2' }), expect.any(String),
  ))
  expect(fetchAttendancePeriodExport.mock.calls[0]![0].search).toBeUndefined()
})

it.each([
  ['1w', '2026-12-21'],
  ['2w', '2026-12-14'],
  ['3w', '2026-12-07'],
  ['1m', '2026-11-29'],
])('%s covers closed days ending yesterday', (preset, from) => {
  expect(parsePeriod(new URLSearchParams({ period: preset }), '2026-12-28'))
    .toEqual({ preset, range: { from, to: '2026-12-27' } })
})

it('accepts a custom range of 31 days and falls back to a week beyond that', () => {
  const custom = (from: string) =>
    parsePeriod(new URLSearchParams({ period: 'custom', from, to: '2026-12-27' }), '2026-12-28')
  expect(custom('2026-11-27')).toMatchObject({ preset: 'custom', range: { from: '2026-11-27' } })
  expect(custom('2026-11-26')).toMatchObject({ preset: '1w' })
})

it('explains the limit when custom dates are too far apart, and keeps the last valid period', async () => {
  const router = open(DECEMBER)
  await screen.findAllByTestId('attendance-register-unit')
  fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-10-01' } })

  expect(await screen.findByRole('alert')).toHaveTextContent('31 days or fewer')
  expect(new URLSearchParams(router.state.location.search).get('from')).toBe('2026-12-01')
})
