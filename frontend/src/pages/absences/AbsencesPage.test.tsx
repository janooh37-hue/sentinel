/**
 * AbsencesPage — the formless absence service behind the Services tile.
 *
 * Behaviours pinned here:
 *   1. The global register loads, searches, and copies without picking an employee.
 *   2. The form posts one ISO date range and announces skipped days.
 *   3. Register rows can be edited, extended through today, or removed with confirmation.
 *   4. Selected rows preview the Arabic absence letter and open Ledger prefilled.
 *   5. View-only users keep read affordances but see no absence write actions.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { ApiError } from '@/lib/api'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  listAbsenceRegister,
  createEmployeeAbsences,
  updateEmployeeAbsenceEpisode,
  deleteEmployeeAbsenceRange,
  copyTable,
  hasCapability,
  toastSuccess,
  toastWarning,
  toastInfo,
  toastError,
} = vi.hoisted(() => ({
  listAbsenceRegister: vi.fn(),
  createEmployeeAbsences: vi.fn(),
  updateEmployeeAbsenceEpisode: vi.fn(),
  deleteEmployeeAbsenceRange: vi.fn(),
  copyTable: vi.fn(),
  hasCapability: vi.fn<(cap: string) => boolean>(),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
  toastInfo: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('@/lib/api', async (orig) => {
  const real = await orig<typeof import('@/lib/api')>()
  return {
    ...real,
    api: {
      ...real.api,
      listAbsenceRegister,
      createEmployeeAbsences,
      updateEmployeeAbsenceEpisode,
      deleteEmployeeAbsenceRange,
    },
  }
})

vi.mock('@/lib/copyTable', () => ({ copyTable }))

vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ capabilities: new Set<string>(), isLoading: false, has: hasCapability }),
}))

vi.mock('@/lib/toast', () => ({
  toast: { success: toastSuccess, warning: toastWarning, info: toastInfo, error: toastError },
}))

// The picker is its own query-driven combobox; here it is a plain button that
// picks the fixture employee.
vi.mock('@/pages/leaves/LeaveEmployeePicker', () => ({
  LeaveEmployeePicker: ({ onSelect }: { onSelect: (id: string | null) => void }) => (
    <button type="button" data-testid="pick-employee" onClick={() => onSelect('G1001')}>
      pick
    </button>
  ),
}))

vi.mock('@/components/templates/ServiceDraftTab', () => ({
  ServiceDraftTab: ({ service }: { service: string }) => <div data-testid="draft-templates" data-service={service} />,
}))

import { AbsencesPage } from './AbsencesPage'

const ROW = (id: number, date: string, note: string | null = null) => ({
  id,
  employee_id: 'G1001',
  date,
  note,
  created_at: '2026-07-09T08:00:00',
})

const REGISTER = {
  rows: [
    {
      employee_id: 'G1001',
      employee_name_en: 'John Doe',
      employee_name_ar: 'جون دو',
      duty_post: 'Guard',
      duty_unit: 'السرية الثالثة',
      start_date: '2026-07-09',
      end_date: '2026-07-10',
      days: 2,
      notes: 'no call',
    },
    {
      employee_id: 'G1001',
      employee_name_en: 'John Doe',
      employee_name_ar: 'جون دو',
      duty_post: 'Guard',
      duty_unit: 'السرية الثالثة',
      start_date: '2026-07-12',
      end_date: '2026-07-12',
      days: 1,
      notes: null,
    },
  ],
}

function makeClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } })
}

function renderPage(initialEntries = ['/absences'], client = makeClient()) {
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={initialEntries}>
        <AbsencesPage />
        <NavigationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

function NavigationProbe(): React.JSX.Element {
  const location = useLocation()
  const navigate = useNavigate()
  return (
    <>
      <output data-testid="location">{location.pathname + location.search}</output>
      <button data-testid="back" type="button" onClick={() => navigate(-1)}>Back</button>
    </>
  )
}

function LedgerProbe(): React.JSX.Element {
  const location = useLocation()
  return <pre data-testid="ledger-probe">{JSON.stringify(location.state)}</pre>
}

function renderPageWithLedgerProbe() {
  return render(
    <QueryClientProvider client={makeClient()}>
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<AbsencesPage />} />
          <Route path="/ledger/email" element={<LedgerProbe />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  hasCapability.mockReturnValue(true)
  listAbsenceRegister.mockReset().mockResolvedValue({ rows: [] })
  copyTable.mockResolvedValue(undefined)
  createEmployeeAbsences.mockResolvedValue({
    created: [ROW(1, '2026-07-09', 'no call'), ROW(2, '2026-07-10', 'no call')],
    skipped_off_roster: [],
    skipped_on_leave: [],
  })
  updateEmployeeAbsenceEpisode.mockResolvedValue({
    created: [
      ROW(1, '2026-07-09', 'late'),
      ROW(2, '2026-07-10', 'late'),
      ROW(3, '2026-07-11', 'late'),
    ],
    skipped_off_roster: [],
    skipped_on_leave: [],
  })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('AbsencesPage', () => {
  it.each(['settled', 'pending'])('does not expose a previous visit’s %s register or copy action', async (state) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } })
    let finish!: (value: typeof REGISTER) => void
    const old = new Promise<typeof REGISTER>((resolve) => { finish = resolve })
    listAbsenceRegister.mockReturnValueOnce(old).mockResolvedValueOnce({ rows: [], limited: true })
    const first = renderPage(undefined, client)
    if (state === 'settled') {
      finish(REGISTER)
      await screen.findByText('no call')
    }
    first.unmount()
    renderPage(undefined, client)
    expect(screen.queryByRole('button', { name: 'Copy table' })).not.toBeInTheDocument()
    await act(async () => finish(REGISTER))
    expect(listAbsenceRegister).toHaveBeenCalledTimes(2)
    expect(await screen.findByText('No absences recorded yet.')).toBeVisible()
    expect(screen.queryByText('no call')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument()
  })

  it('does not copy a reverted snapshot after leaving during authorization', async () => {
    let finish!: (value: typeof REGISTER) => void
    listAbsenceRegister.mockResolvedValueOnce(REGISTER)
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    const page = renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Copy table' }))
    page.unmount()
    await act(async () => finish(REGISTER))
    expect(copyTable).not.toHaveBeenCalled()
  })

  it('stays on the register after Back cancels a pending email handoff', async () => {
    let finish!: (value: typeof REGISTER) => void
    listAbsenceRegister.mockResolvedValueOnce(REGISTER)
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    renderPage()
    fireEvent.click((await screen.findAllByRole('checkbox', { name: /Select John Doe/ }))[0])
    fireEvent.click(screen.getByRole('button', { name: 'Send by email (1)' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Open in email' }))
    await waitFor(() => expect(listAbsenceRegister).toHaveBeenCalledTimes(2))
    fireEvent.click(screen.getByTestId('back'))
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/absences'))
    await act(async () => finish(REGISTER))
    expect(await screen.findByText('no call')).toBeVisible()
    expect(screen.getByTestId('location').textContent).toBe('/absences')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('stops an email handoff when access changes after preview', async () => {
    listAbsenceRegister.mockResolvedValueOnce(REGISTER).mockResolvedValue({ rows: [], limited: true })
    renderPageWithLedgerProbe()
    fireEvent.click((await screen.findAllByRole('checkbox', { name: /Select John Doe/ }))[0])
    fireEvent.click(screen.getByRole('button', { name: 'Send by email (1)' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Open in email' }))
    expect(await screen.findByText('No absences recorded yet.')).toBeVisible()
    expect(screen.queryByTestId('ledger-probe')).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it.each([401, 403, 404, 503])('keeps the email selection only across transient failures (%s)', async (status) => {
    const client = makeClient()
    listAbsenceRegister.mockResolvedValueOnce(REGISTER)
      .mockRejectedValueOnce(new ApiError(status, 'FAILED', 'Failed'))
      .mockResolvedValue(REGISTER)
    renderPage(undefined, client)
    fireEvent.click((await screen.findAllByRole('checkbox', { name: /Select John Doe/ }))[0])
    await act(async () => { await client.refetchQueries({ queryKey: ['absence-register'] }) })
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    const [row] = await screen.findAllByRole('checkbox', { name: /Select John Doe/ })
    const email = screen.queryByRole('button', { name: 'Send by email (1)' })
    if (status === 503) {
      expect(row).toBeChecked()
      expect(email).toBeVisible()
    } else {
      expect(row).not.toBeChecked()
      expect(email).toBeNull()
    }
  })

  it('forgets an episode omitted by a narrower scope even if it later returns', async () => {
    const client = makeClient()
    listAbsenceRegister.mockResolvedValueOnce(REGISTER)
      .mockResolvedValueOnce({ rows: REGISTER.rows.slice(1), limited: true })
      .mockResolvedValue(REGISTER)
    renderPage(undefined, client)
    fireEvent.click((await screen.findAllByRole('checkbox', { name: /Select John Doe/ }))[0])
    await act(async () => { await client.refetchQueries({ queryKey: ['absence-register'] }) })
    await waitFor(() => expect(screen.queryByText('no call')).toBeNull())
    await act(async () => { await client.refetchQueries({ queryKey: ['absence-register'] }) })
    await screen.findByText('no call')
    expect(screen.queryByRole('button', { name: 'Send by email (1)' })).toBeNull()
  })

  it('rechecks selected rows before copying and never substitutes a different row', async () => {
    listAbsenceRegister.mockResolvedValueOnce(REGISTER).mockResolvedValue({ rows: REGISTER.rows.slice(1), limited: true })
    renderPage()
    fireEvent.click((await screen.findAllByRole('checkbox', { name: /Select John Doe/ }))[0])
    await userEvent.click(screen.getByRole('button', { name: 'Copy table' }))
    expect(copyTable).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByText('no call')).not.toBeInTheDocument())
    expect(copyTable).not.toHaveBeenCalled()
  })

  it.each(['Delete', 'Edit absence', 'Send by email (1)'])('drops %s and its cached rows on denial', async (action) => {
    const client = makeClient()
    listAbsenceRegister.mockResolvedValueOnce(REGISTER).mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'Denied'))
    renderPage(undefined, client)
    fireEvent.click((await screen.findAllByRole('checkbox', { name: /Select John Doe/ }))[0])
    fireEvent.click(screen.getAllByRole('button', { name: action })[0])
    await screen.findByRole('dialog')
    await act(async () => { await client.refetchQueries({ queryKey: ['absence-register'] }) })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.queryByRole('button', { name: 'Copy table' })).toBeNull()
    expect(JSON.stringify(client.getQueriesData({ queryKey: ['absence-register'] }))).not.toContain('no call')
  })

  it('withdraws the register during refresh but preserves a draft through a transient failure', async () => {
    const client = makeClient()
    let fail!: (reason: unknown) => void
    listAbsenceRegister.mockResolvedValueOnce(REGISTER)
      .mockReturnValueOnce(new Promise((_, reject) => { fail = reject }))
      .mockResolvedValue(REGISTER)
    renderPage(undefined, client)
    fireEvent.click((await screen.findAllByRole('button', { name: 'Edit absence' }))[0])
    await userEvent.clear(await screen.findByLabelText('Note (optional)'))
    await userEvent.keyboard('Unsaved')
    const refresh = client.refetchQueries({ queryKey: ['absence-register'] })
    await waitFor(() => expect(screen.queryByText('no call')).toBeNull())
    await act(async () => {
      fail(new ApiError(503, 'UNAVAILABLE', 'Unavailable'))
      await refresh
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByDisplayValue('Unsaved')).toHaveFocus()
  })

  it('discards a refused editor and register even when the recovery read fails', async () => {
    const client = makeClient()
    listAbsenceRegister.mockResolvedValueOnce(REGISTER)
      .mockRejectedValueOnce(new ApiError(503, 'UNAVAILABLE', 'Unavailable'))
      .mockResolvedValue(REGISTER)
    updateEmployeeAbsenceEpisode.mockRejectedValueOnce(new ApiError(403, 'ABSENCE_OUTSIDE_SCOPE', 'Denied'))
    renderPage(undefined, client)
    fireEvent.click((await screen.findAllByRole('button', { name: 'Edit absence' }))[0])
    fireEvent.change(await screen.findByLabelText('Note (optional)'), { target: { value: 'Private draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    const retry = await screen.findByRole('button', { name: 'Retry' })
    expect(JSON.stringify(client.getQueriesData({ queryKey: ['absence-register'] }))).not.toContain('no call')
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(retry)
    await screen.findByText('no call')
    // The router renders a navigation as a transition, which may follow the register.
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/absences'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByDisplayValue('Private draft')).toBeNull()
  })

  it.each(['saved', 'denied'])('does not go back twice when a pending edit is %s', async (outcome) => {
    let finish!: () => void
    const pending = new Promise<void>((resolve) => { finish = resolve })
    listAbsenceRegister.mockResolvedValue(REGISTER)
    updateEmployeeAbsenceEpisode.mockImplementationOnce(async () => {
      await pending
      if (outcome === 'denied') throw new ApiError(403, 'ABSENCE_OUTSIDE_SCOPE', 'Denied')
      return { created: [], skipped_off_roster: [] }
    })
    renderPage(['/before', '/absences'])
    fireEvent.click((await screen.findAllByRole('button', { name: 'Edit absence' }))[0])
    fireEvent.click(await screen.findByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(updateEmployeeAbsenceEpisode).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByTestId('back'))
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/absences'))
    await act(async () => finish())
    await waitFor(() => expect(listAbsenceRegister).toHaveBeenCalledTimes(2))
    expect(screen.getByTestId('location').textContent).toBe('/absences')
  })

  it('opens the requested editor after a failed initial read is retried', async () => {
    listAbsenceRegister.mockRejectedValueOnce(new ApiError(503, 'UNAVAILABLE', 'Unavailable'))
      .mockResolvedValue(REGISTER)
    renderPage(['/absences?action=edit&open=G1001%7C2026-07-09%7C2026-07-10'])
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByLabelText('Note (optional)')).toHaveValue('no call')
  })

  it('retries the register in place without treating a failed request as empty', async () => {
    listAbsenceRegister.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(REGISTER)
    renderPage(['/absences?q=John'])
    expect(screen.queryByText('No absences recorded yet.')).not.toBeInTheDocument()
    const retry = await screen.findByRole('button', { name: 'Retry' })
    expect(screen.queryByText('No absences recorded yet.')).not.toBeInTheDocument()
    fireEvent.click(retry)
    expect((await screen.findAllByText('John Doe')).length).toBeGreaterThan(0)
    expect(screen.getByRole('searchbox')).toHaveValue('John')
  })

  it('opens the email draft tab from its URL for a template editor', async () => {
    renderPage(['/absences?tab=email-draft&q=John'])
    expect(screen.getByRole('tab', { name: 'Email draft' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByTestId('draft-templates')).toHaveAttribute('data-service', 'absences')
    await userEvent.setup().click(screen.getByRole('tab', { name: 'Records' }))
    expect(screen.getByRole('searchbox', { name: 'Search by ID or name' })).toHaveValue('John')
    expect(screen.getByTestId('location')).toHaveTextContent('/absences?q=John')
  })

  it('has no email draft tab without messages.templates, even from its URL', () => {
    hasCapability.mockImplementation((cap) => cap !== 'messages.templates')
    renderPage(['/absences?tab=email-draft&q=John'])
    expect(screen.queryByRole('tab', { name: 'Email draft' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('draft-templates')).not.toBeInTheDocument()
    expect(screen.getByRole('searchbox', { name: 'Search by ID or name' })).toHaveValue('John')
  })

  it('keeps the form hidden until an employee is picked', () => {
    renderPage()
    expect(screen.queryByLabelText('First day')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Record absence' })).not.toBeInTheDocument()
  })

  it('renders calibrated Employee Absence artwork in the service header', () => {
    const { container } = renderPage()

    expect(
      container.querySelector(
        'header [data-service-artwork="employee-absence"][data-service-size="gallery"] img',
      ),
    ).toHaveAttribute('src', expect.stringContaining('employee-absence.webp'))
    expect(screen.queryByText('🚫')).not.toBeInTheDocument()
  })

  it('lists every recorded absence without picking an employee', async () => {
    listAbsenceRegister.mockResolvedValue(REGISTER)
    renderPage()

    expect(await screen.findAllByText('John Doe')).toHaveLength(2)
    expect(screen.getAllByText('السرية الثالثة')).toHaveLength(2)
    expect(screen.getAllByText('Jul 9, 2026')).toHaveLength(1)
    expect(screen.getAllByText('Jul 12, 2026')).toHaveLength(2)
    expect(screen.queryByLabelText('First day')).not.toBeInTheDocument()
  })

  it('says when the register leaves people out, also when it is empty', async () => {
    const note = 'You see only your own absences and those of people in your assigned scope.'
    listAbsenceRegister.mockResolvedValueOnce({ ...REGISTER, limited: false })
    const everyone = renderPage()
    await screen.findAllByText('John Doe')
    expect(screen.queryByText(note)).toBeNull()
    everyone.unmount()

    listAbsenceRegister.mockResolvedValueOnce({ rows: [], limited: true })
    renderPage()
    expect(await screen.findByText(note)).toBeVisible()
    expect(screen.getByText('No absences recorded yet.')).toBeVisible()
  })

  it('gives repeated employee episodes distinct checkbox names with ID and dates', async () => {
    listAbsenceRegister.mockResolvedValue(REGISTER)
    renderPage()

    const rowCheckboxes = (await screen.findAllByRole('checkbox')).filter((checkbox) =>
      checkbox.getAttribute('aria-label')?.startsWith('Select John Doe'),
    )
    expect(rowCheckboxes).toHaveLength(2)
    expect(rowCheckboxes[0]).toHaveAccessibleName(
      /Select John Doe.*G1001.*Jul 9, 2026.*Jul 10, 2026/,
    )
    expect(rowCheckboxes[1]).toHaveAccessibleName(
      /Select John Doe.*G1001.*Jul 12, 2026.*Jul 12, 2026/,
    )
    expect(rowCheckboxes[0]).not.toHaveAccessibleName(rowCheckboxes[1].getAttribute('aria-label')!)
  })

  it('filters the register by ID or name', async () => {
    listAbsenceRegister.mockResolvedValue(REGISTER)
    renderPage()
    const user = userEvent.setup()

    await screen.findAllByText('John Doe')
    const search = screen.getByRole('searchbox', { name: 'Search by ID or name' })
    await user.type(search, 'G1001')
    expect(screen.getAllByText('G1001')).toHaveLength(2)

    await user.clear(search)
    await user.type(search, 'John Doe')
    expect(screen.getAllByText('John Doe')).toHaveLength(2)

    await user.clear(search)
    await user.type(search, 'zzz')
    expect(screen.getByText('No absences match the search.')).toBeInTheDocument()
  })

  it('saves the picked absence range', async () => {
    renderPage()
    const user = userEvent.setup()

    await user.click(screen.getByTestId('pick-employee'))
    fireEvent.change(screen.getByLabelText('First day'), { target: { value: '2026-07-09' } })
    fireEvent.change(screen.getByLabelText('Last day'), { target: { value: '2026-07-10' } })
    fireEvent.change(screen.getByLabelText('Note (optional)'), { target: { value: '  no call  ' } })
    await user.click(screen.getByRole('button', { name: 'Record absence' }))

    await waitFor(() =>
      expect(createEmployeeAbsences).toHaveBeenCalledWith('G1001', {
        start_date: '2026-07-09',
        end_date: '2026-07-10',
        note: 'no call',
      }),
    )
    expect(toastSuccess).toHaveBeenCalledWith('Recorded 2 absence day(s).')
  })

  it('sends a null note when the field is left blank', async () => {
    renderPage()
    const user = userEvent.setup()

    await user.click(screen.getByTestId('pick-employee'))
    await user.click(screen.getByRole('button', { name: 'Record absence' }))

    await waitFor(() => expect(createEmployeeAbsences).toHaveBeenCalled())
    expect(createEmployeeAbsences.mock.calls[0][1].note).toBeNull()
  })

  it('announces days skipped as off-roster', async () => {
    createEmployeeAbsences.mockResolvedValue({
      created: [ROW(3, '2026-07-11')],
      skipped_off_roster: ['2026-07-09', '2026-07-10'],
      skipped_on_leave: [],
    })
    renderPage()
    const user = userEvent.setup()

    await user.click(screen.getByTestId('pick-employee'))
    fireEvent.change(screen.getByLabelText('First day'), { target: { value: '2026-07-09' } })
    fireEvent.change(screen.getByLabelText('Last day'), { target: { value: '2026-07-11' } })
    await user.click(screen.getByRole('button', { name: 'Record absence' }))

    await waitFor(() => expect(toastSuccess).toHaveBeenCalled())
    expect(toastSuccess.mock.calls[0][0]).toContain('skipped 2 day(s)')
  })

  it('copies the register in the office table layout', async () => {
    listAbsenceRegister.mockResolvedValue(REGISTER)
    renderPage()
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: 'Copy table' }))

    await waitFor(() => expect(copyTable).toHaveBeenCalledTimes(1))
    const { html, text } = copyTable.mock.calls[0][0] as { html: string; text: string }
    expect(html).toContain('<table')
    expect(html).toContain('background:#C00000')
    expect(html).toContain('الثالثة')
    expect(text.split('\n')[0]).toBe(
      '*\tID\tالإسم\tالسرية\tتاريخ التغيب\tالى\tعدد الايام\tالملاحظات',
    )
    expect(text.split('\n')[1]).toBe(
      '1\tG1001\tجون دو\tالثالثة\t09/07/2026\t10/07/2026\t2\tno call',
    )
    expect(toastSuccess).toHaveBeenCalledWith('Table copied to the clipboard.')
  })

  it('reports a clipboard failure without announcing success', async () => {
    listAbsenceRegister.mockResolvedValue(REGISTER)
    copyTable.mockRejectedValueOnce(new Error('COPY_FAILED'))
    renderPage()
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: 'Copy table' }))

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith('Could not copy to clipboard. Try again.'),
    )
    expect(toastSuccess).not.toHaveBeenCalled()
  })

  it('extends a row to today with one click', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-07-15T09:00:00'))
    listAbsenceRegister.mockResolvedValue(REGISTER)
    createEmployeeAbsences.mockResolvedValue({
      created: [ROW(3, '2026-07-11'), ROW(4, '2026-07-15')],
      skipped_off_roster: [],
      skipped_on_leave: [],
    })
    renderPage()
    const user = userEvent.setup()

    const buttons = await screen.findAllByRole('button', {
      name: 'Still absent — extend to today',
    })
    await user.click(buttons[0])

    await waitFor(() =>
      expect(createEmployeeAbsences).toHaveBeenCalledWith('G1001', {
        start_date: '2026-07-11',
        end_date: '2026-07-15',
        note: null,
      }),
    )
    expect(toastSuccess).toHaveBeenCalledWith('Absence extended to today (2 day(s) added).')
  })

  it('disables Still absent when the row already reaches today', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-07-10T09:00:00'))
    listAbsenceRegister.mockResolvedValue(REGISTER)
    renderPage()

    const buttons = await screen.findAllByRole('button', {
      name: 'Still absent — extend to today',
    })
    expect(buttons[0]).toBeDisabled()
  })

  it('edits a row and PUTs the redrawn span', async () => {
    listAbsenceRegister.mockResolvedValue(REGISTER)
    renderPage()
    const user = userEvent.setup()

    const editButtons = await screen.findAllByRole('button', { name: 'Edit absence' })
    await user.click(editButtons[0])
    const dialog = screen.getByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Last day'), {
      target: { value: '2026-07-11' },
    })
    fireEvent.change(within(dialog).getByLabelText('Note (optional)'), {
      target: { value: 'late' },
    })
    await user.click(within(dialog).getByRole('button', { name: 'Save changes' }))

    await waitFor(() =>
      expect(updateEmployeeAbsenceEpisode).toHaveBeenCalledWith('G1001', {
        start_date: '2026-07-09',
        end_date: '2026-07-10',
        new_start_date: '2026-07-09',
        new_end_date: '2026-07-11',
        note: 'late',
      }),
    )
  })

  it('selects rows, previews the letter, and opens the composer prefilled', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-07-10T09:00:00'))
    listAbsenceRegister.mockResolvedValue(REGISTER)
    renderPageWithLedgerProbe()
    const user = userEvent.setup()

    const rowCheckboxes = await screen.findAllByRole('checkbox', { name: /Select John Doe/ })
    await user.click(rowCheckboxes[0])
    await user.click(screen.getByRole('button', { name: 'Send by email (1)' }))

    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveTextContent('متغيب عن مقر عمله')
    await user.click(within(dialog).getByRole('button', { name: 'Open in email' }))

    const probe = await screen.findByTestId('ledger-probe')
    expect(probe).toHaveTextContent('"subject":"التغيب عن العمل"')
    expect(probe).toHaveTextContent('"basketKey":"absence"')
    expect(probe.textContent).toMatch(/"bodyHtml":"[^"]+/)
    expect(probe).toHaveTextContent('جون دو')
    expect(probe).toHaveTextContent('09/07/2026')
  })

  it('restores a pending delete only when the refreshed register still contains that episode', async () => {
    const client = makeClient()
    let finish!: (value: typeof REGISTER) => void
    listAbsenceRegister.mockResolvedValueOnce(REGISTER)
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
      .mockResolvedValueOnce({ rows: REGISTER.rows.slice(1) })
      .mockResolvedValue(REGISTER)
    renderPage(undefined, client)
    fireEvent.click((await screen.findAllByRole('button', { name: 'Delete' }))[0])
    const title = (await screen.findByRole('dialog')).textContent
    const refresh = client.refetchQueries({ queryKey: ['absence-register'] })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await act(async () => { finish(REGISTER); await refresh })
    expect((await screen.findByRole('dialog')).textContent).toBe(title)
    await act(async () => { await client.refetchQueries({ queryKey: ['absence-register'] }) })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await act(async () => { await client.refetchQueries({ queryKey: ['absence-register'] }) })
    await screen.findByText('no call')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(deleteEmployeeAbsenceRange).not.toHaveBeenCalled()
  })

  it('asks before removing an episode, then deletes its day range', async () => {
    listAbsenceRegister.mockResolvedValue(REGISTER)
    deleteEmployeeAbsenceRange.mockResolvedValue(undefined)
    renderPage()
    const user = userEvent.setup()

    const trash = await screen.findAllByRole('button', { name: 'Delete' })
    await user.click(trash[0])
    const dialog = screen.getByRole('dialog')
    expect(
      within(dialog).getByText(/Remove the absence from Jul 9, 2026 to Jul 10, 2026/),
    ).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }))

    await waitFor(() =>
      expect(deleteEmployeeAbsenceRange).toHaveBeenCalledWith('G1001', '2026-07-09', '2026-07-10'),
    )
  })

  it('keeps selection and copy available without ledger.send', async () => {
    hasCapability.mockImplementation((cap) => cap !== 'ledger.send')
    listAbsenceRegister.mockResolvedValue(REGISTER)
    renderPage()
    const user = userEvent.setup()

    const rowCheckboxes = await screen.findAllByRole('checkbox', { name: /Select John Doe/ })
    await user.click(rowCheckboxes[0])

    expect(rowCheckboxes[0]).toBeChecked()
    expect(screen.queryByRole('button', { name: 'Send by email (1)' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Copy table' }))
    await waitFor(() => expect(copyTable).toHaveBeenCalledTimes(1))
    const copyPayload = copyTable.mock.calls[0][0] as { text: string }
    const copiedText = copyPayload.text
    expect(copiedText.split('\n')).toHaveLength(2)
    expect(copiedText).toContain(
      '1\tG1001\tجون دو\tالثالثة\t09/07/2026\t10/07/2026\t2\tno call',
    )
  })

  it('keeps the email handoff hidden without ledger.view', async () => {
    hasCapability.mockImplementation((cap) => cap !== 'ledger.view')
    listAbsenceRegister.mockResolvedValue(REGISTER)
    renderPage()
    const user = userEvent.setup()

    const rowCheckboxes = await screen.findAllByRole('checkbox', { name: /Select John Doe/ })
    await user.click(rowCheckboxes[0])

    expect(rowCheckboxes[0]).toBeChecked()
    expect(screen.queryByRole('button', { name: 'Send by email (1)' })).not.toBeInTheDocument()
  })

  it('offers no write affordances without leaves.edit', async () => {
    hasCapability.mockImplementation((cap) => cap !== 'leaves.edit')
    listAbsenceRegister.mockResolvedValue(REGISTER)
    renderPage()

    await screen.findAllByText('John Doe')

    expect(screen.queryByTestId('pick-employee')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Record absence' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy table' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Edit absence' })).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Still absent — extend to today' }),
    ).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument()
  })
})
  it('reads absence date and search filters from the URL', async () => {
    renderPage(['/absences?from=2026-09-01&to=2026-09-30&q=x'])
    await userEvent.setup().click(screen.getByTestId('pick-employee'))
    expect(screen.getByLabelText('First day')).toHaveValue('2026-09-01')
    expect(screen.getByLabelText('Last day')).toHaveValue('2026-09-30')
    expect(screen.getByRole('searchbox', { name: 'Search by ID or name' })).toHaveValue('x')
  })

  it('Back closes an edited absence and preserves its date and search filters', async () => {
    listAbsenceRegister.mockResolvedValue(REGISTER)
    renderPage(['/absences', '/absences?from=2026-09-01&to=2026-09-30&q=John'])
    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: 'Edit absence' }))[0])
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('back'))
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(
      '/absences?from=2026-09-01&to=2026-09-30&q=John',
    ))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('on mobile renders absence cards and moves creation behind a DialogShell sheet', async () => {
    const matchMedia = vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      matches: query === '(max-width: 767px)',
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: () => false,
    }))
    try {
      listAbsenceRegister.mockResolvedValue(REGISTER)
      renderPage()
      const user = userEvent.setup()

      const mobileList = await screen.findByTestId('absences-mobile-list')
      expect(screen.queryByRole('table')).not.toBeInTheDocument()
      expect(screen.queryByTestId('pick-employee')).not.toBeInTheDocument()

      const checkboxes = within(mobileList).getAllByRole('checkbox', { name: /Select John Doe/ })
      expect(checkboxes).toHaveLength(2)
      await user.click(checkboxes[0])
      expect(screen.getByRole('button', { name: 'Send by email (1)' })).toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: 'Record absence' }))
      const dialog = await screen.findByRole('dialog')
      expect(within(dialog).getByTestId('pick-employee')).toBeInTheDocument()
    } finally {
      matchMedia.mockRestore()
    }
  })
