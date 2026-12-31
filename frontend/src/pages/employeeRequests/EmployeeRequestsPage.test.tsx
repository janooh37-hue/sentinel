import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Link, MemoryRouter, Route, Routes, useLocation, useParams } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { api, ApiError, type EmployeeRequest } from '@/lib/api'
import { forgetAccountData } from '@/lib/accountData'
import { createQueryCache } from '@/lib/deviceCache'
import i18n from '@/lib/i18n'
import { EmployeeRequestsPage } from './EmployeeRequestsPage'

const denied = vi.hoisted(() => new Set<string>())
const auth = vi.hoisted(() => ({ userId: 7 }))
vi.mock('@/lib/authContext', () => ({ useAuth: () => ({ user: { id: auth.userId } }) }))
vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ has: (cap: string) => !denied.has(cap) }) }))

const request: EmployeeRequest = {
  id: 5,
  kind: 'salary_transfer',
  details: { bank_name: 'New Bank', iban: 'AE070331234567890123456', lacks: ['old_bank_clearance'] },
  status: 'pending',
  created_at: '2026-12-31T08:00:00Z',
  employee_id: 'G9004',
  employee_name_en: 'Huda Kareem',
  files: [{ key: 'iban_letter', is_pdf: true }],
  needs_identity: true,
  call_mobile: '+971500000003',
}

const readiness: { staff: number; ready: number; cannot: string[]; id_only: string[]; code_only: string[] } = {
  staff: 1,
  ready: 1,
  cannot: [],
  id_only: [],
  code_only: [],
}

function OpenedForm() {
  const { pathname, search, state } = useLocation()
  return <output>{JSON.stringify({ to: pathname + search, state })}</output>
}

function EmployeeFile() {
  const { id } = useParams()
  return (
    <div>
      <p>Employee file {id}</p>
      <Link to="/">Back to requests</Link>
    </div>
  )
}

function show(
  row: EmployeeRequest,
  options: { client?: QueryClient; readiness?: typeof readiness } = {},
) {
  const client = options.client ?? new QueryClient({
    queryCache: createQueryCache(),
    defaultOptions: { queries: { retry: false } },
  })
  vi.spyOn(api, 'listEmployeeRequests').mockResolvedValue({ items: [row] })
  vi.spyOn(api, 'getEmployeePageLink').mockResolvedValue({ url: 'https://helpdesk.test/', can_send: true })
  vi.spyOn(api, 'getEmployeePageReadiness').mockResolvedValue(options.readiness ?? readiness)
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <Routes>
          <Route path="/" element={<EmployeeRequestsPage />} />
          <Route path="/services/:slug" element={<OpenedForm />} />
          <Route path="/employees/:id" element={<EmployeeFile />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return { client, view }
}

beforeEach(async () => {
  vi.restoreAllMocks()
  denied.clear()
  auth.userId = 7
  await i18n.changeLanguage('en')
})

afterEach(() => {
  vi.unstubAllGlobals()
})

it('opens the salary transfer with its papers, only after the office called the number on file', async () => {
  const user = userEvent.setup()
  const accept = vi.spyOn(api, 'acceptEmployeeRequest').mockResolvedValue({ ...request, status: 'accepted' })
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(new Blob(['%PDF-'], { type: 'application/pdf' }))))
  const staged = { token: 't1', filename: 'iban_letter.pdf', size: 5 }
  const stage = vi.spyOn(api, 'stageAttachment').mockResolvedValue(staged)
  show(request)
  const save = await screen.findByRole('button', { name: 'Accept and open the form' })
  expect(save).toBeDisabled()
  expect(screen.getByText(/do not have this: Old bank clearance/)).toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'Open IBAN certificate' })).toHaveAttribute(
    'href',
    expect.stringContaining('/employee-requests/5/files/iban_letter'),
  )
  await user.click(screen.getByRole('checkbox', { name: /I called this number/ }))
  await user.click(save)
  const opened = JSON.parse((await screen.findByRole('status')).textContent ?? '')
  expect(accept).toHaveBeenCalledWith(5, true)
  expect(stage.mock.calls[0]?.[0].name).toBe('iban_letter.pdf')
  // The account number travels with the form, never in the address.
  expect(opened.to).toBe('/services/salary_transfer_request?employee_id=G9004')
  expect(opened.state.fromRequest).toEqual({
    ownerId: 7,
    values: { bank_name: 'New Bank', iban: 'AE070331234567890123456', account_number: '1234567890123456' },
    papers: [{ slotKey: 'iban_letter', staged }],
  })
})

it('keeps decline but hides employee actions without edit and view access', async () => {
  denied.add('employees.edit')
  denied.add('employees.view')
  show(request)
  expect(await screen.findByText(request.employee_name_en)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /^Accept and/ })).toBeNull()
  expect(screen.queryByRole('link', { name: request.employee_name_en })).toBeNull()
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(screen.getByRole('button', { name: 'Decline' })).toBeEnabled()
})

it('does not offer a form the operator cannot open', async () => {
  denied.add('books.service.Salary Transfer Request')
  show({ ...request, status: 'accepted' })
  await screen.findByText(request.employee_name_en)
  expect(screen.queryByRole('button', { name: /form/i })).toBeNull()
})

it('accepts a saving request without starting a form the operator cannot open', async () => {
  const user = userEvent.setup()
  denied.add('documents.generate')
  const accept = vi.spyOn(api, 'acceptEmployeeRequest').mockResolvedValue({ ...request, status: 'accepted' })
  const stage = vi.spyOn(api, 'stageAttachment')
  const fetchSpy = vi.fn().mockResolvedValue(new Response(new Blob(['%PDF-'], { type: 'application/pdf' })))
  vi.stubGlobal('fetch', fetchSpy)
  show(request)
  await user.click(await screen.findByRole('checkbox', { name: /I called this number/ }))
  await user.click(screen.getByRole('button', { name: 'Accept and save' }))
  await waitFor(() => expect(accept).toHaveBeenCalledWith(5, true))
  expect(stage).not.toHaveBeenCalled()
  expect(fetchSpy).not.toHaveBeenCalled()
  expect(screen.queryByText(/"fromRequest"/)).not.toBeInTheDocument()
})

it('offers to fill in a non-saving form service the operator cannot open', async () => {
  denied.add('documents.generate')
  show({
    ...request,
    kind: 'leave',
    details: { leave_type: 'Annual Leave', start_date: '2026-01-15', end_date: '2026-01-16' },
    files: [],
    needs_identity: false,
  })
  expect(await screen.findByRole('button', { name: i18n.t('employeeRequests.accept') })).toBeEnabled()
})

it('carries a one-month loan to the paper in the singular', async () => {
  show({ ...request, kind: 'loan', status: 'accepted', files: [], details: { loan_duration: '1' } })
  await userEvent.click(await screen.findByRole('button', { name: /form/i }))
  const opened = JSON.parse((await screen.findByRole('status')).textContent ?? '')
  expect(opened.state.fromRequest.values.loan_duration).toBe('1 month')
})

it('reopens an older accepted form and starts each filter on the first page', async () => {
  const user = userEvent.setup()
  show(request)
  const accepted = { ...request, kind: 'loan', files: [], status: 'accepted' as const }
  vi.mocked(api.listEmployeeRequests).mockImplementation(async (status, page = 1) => {
    if (status !== 'accepted') return { items: page === 1 ? [request] : [] }
    return page === 1
      ? { items: [accepted], next_page: 2 }
      : { items: [{ ...accepted, id: 1, employee_name_en: 'Earlier Employee', employee_id: 'T0123' }] }
  })
  await user.click(await screen.findByRole('button', { name: 'Accepted' }))
  await user.click(await screen.findByRole('button', { name: 'Next' }))
  expect(await screen.findByText('Earlier Employee')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Waiting' }))
  expect(await screen.findByText('Huda Kareem')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Accepted' }))
  await user.click(await screen.findByRole('button', { name: 'Next' }))
  await user.click(await screen.findByRole('button', { name: 'Previous' }))
  await user.click(await screen.findByRole('button', { name: 'Next' }))
  await user.click(await screen.findByRole('button', { name: 'Open the form' }))
  expect(await screen.findByRole('status')).toHaveTextContent('employee_id=T0123')
})

it('approves one phone, by the number it shows', async () => {
  const user = userEvent.setup()
  const phone: EmployeeRequest = {
    ...request, kind: 'sign_in', details: { device: 'iPhone', match: '4821' }, files: [], needs_identity: false, call_mobile: null,
  }
  const accept = vi.spyOn(api, 'acceptEmployeeRequest').mockResolvedValue({ ...phone, status: 'accepted' })
  show(phone)
  expect(await screen.findByText('4821')).toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Approve this phone' }))
  expect(accept).toHaveBeenCalledWith(5, false)
})

it('shows a new profile photo beside the one it replaces', async () => {
  show({
    ...request, kind: 'profile', details: { field: 'photo' }, files: [{ key: 'photo', is_pdf: false }],
    needs_identity: false, current_photo_version: '12',
  })
  expect(await screen.findByText('Photo now')).toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'Open New photo' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Accept and save' })).toBeEnabled()
})

it('asks to see the person when there is no number to call', async () => {
  show({ ...request, call_mobile: null })
  expect(await screen.findByRole('checkbox', { name: /I saw the employee/ })).toBeInTheDocument()
  expect(screen.queryByRole('link', { name: /971/ })).not.toBeInTheDocument()
})

it('clears the identity check when the displayed phone changes, including to no number, keeping the decline draft', async () => {
  const user = userEvent.setup()
  const { client } = show(request)
  await screen.findByText('Huda Kareem')
  await user.click(screen.getByRole('checkbox', { name: /I called this number/ }))
  await user.click(screen.getByRole('button', { name: 'Decline' }))
  await user.type(screen.getByRole('textbox', { name: /Reason/ }), 'Please come to the office')

  vi.mocked(api.listEmployeeRequests).mockResolvedValue({ items: [{ ...request, call_mobile: '+971500000009' }] })
  await act(() => client.invalidateQueries({ queryKey: ['employee-requests'] }))
  expect(await screen.findByText('+971500000009')).toBeInTheDocument()
  expect(screen.queryByText('+971500000003')).not.toBeInTheDocument()
  expect(screen.getByRole('checkbox', { name: /I called this number/ })).not.toBeChecked()
  expect(screen.getByRole('textbox', { name: /Reason/ })).toHaveValue('Please come to the office')

  await user.click(screen.getByRole('checkbox', { name: /I called this number/ }))
  expect(screen.getByRole('checkbox', { name: /I called this number/ })).toBeChecked()
  vi.mocked(api.listEmployeeRequests).mockResolvedValue({ items: [{ ...request, call_mobile: null }] })
  await act(() => client.invalidateQueries({ queryKey: ['employee-requests'] }))
  const seen = await screen.findByRole('checkbox', { name: /I saw the employee/ })
  expect(seen).not.toBeChecked()
  expect(screen.getByRole('textbox', { name: /Reason/ })).toHaveValue('Please come to the office')

  // Returning to the earlier number does not revive its cleared confirmation.
  vi.mocked(api.listEmployeeRequests).mockResolvedValue({ items: [{ ...request, call_mobile: '+971500000009' }] })
  await act(() => client.invalidateQueries({ queryKey: ['employee-requests'] }))
  expect(await screen.findByRole('checkbox', { name: /I called this number/ })).not.toBeChecked()
  expect(screen.getByRole('textbox', { name: /Reason/ })).toHaveValue('Please come to the office')
  vi.mocked(api.listEmployeeRequests).mockResolvedValue({ items: [{ ...request, call_mobile: null }] })
  await act(() => client.invalidateQueries({ queryKey: ['employee-requests'] }))

  const seenAgain = await screen.findByRole('checkbox', { name: /I saw the employee/ })
  expect(seenAgain).not.toBeChecked()
  await user.click(seenAgain)
  expect(seenAgain).toBeChecked()
  vi.mocked(api.listEmployeeRequests).mockResolvedValue({ items: [{ ...request, call_mobile: null }] })
  await act(() => client.invalidateQueries({ queryKey: ['employee-requests'] }))
  expect(await screen.findByRole('checkbox', { name: /I saw the employee/ })).toBeChecked()
  await user.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(screen.getByRole('button', { name: 'Accept and open the form' })).toBeEnabled()
})

it('keeps an unsent decline reason across filters, pages and the employee file', async () => {
  const user = userEvent.setup()
  const second = { ...request, id: 6, employee_name_en: 'Second Person' }
  const { client } = show(request)
  await screen.findByText('Huda Kareem')
  vi.mocked(api.listEmployeeRequests).mockImplementation(async (status, page = 1) => {
    if (status !== 'pending') return { items: [] }
    return page === 1 ? { items: [request], next_page: 2 } : { items: [second] }
  })
  await act(() => client.invalidateQueries({ queryKey: ['employee-requests', 'pending', 1], exact: true }))
  await screen.findByRole('button', { name: 'Next' })

  await user.click(screen.getByRole('button', { name: 'Decline' }))
  await user.type(screen.getByRole('textbox', { name: /Reason/ }), 'Please call back')

  // Filter hides the row, then brings it back.
  await user.click(screen.getByRole('button', { name: 'Accepted' }))
  expect(await screen.findByText('No requests here.')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Waiting' }))
  expect(await screen.findByText('Huda Kareem')).toBeVisible()
  expect(screen.getByRole('textbox', { name: /Reason/ })).toHaveValue('Please call back')

  // Paging away to another request keeps this request's draft only.
  await user.click(screen.getByRole('button', { name: 'Next' }))
  expect(await screen.findByText('Second Person')).toBeVisible()
  expect(screen.queryByRole('textbox', { name: /Reason/ })).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Previous' }))
  expect(await screen.findByText('Huda Kareem')).toBeVisible()
  expect(screen.getByRole('textbox', { name: /Reason/ })).toHaveValue('Please call back')

  // Opening the employee file and returning restores the draft too.
  await user.click(screen.getByRole('link', { name: 'Huda Kareem' }))
  expect(await screen.findByText('Employee file G9004')).toBeVisible()
  await user.click(screen.getByRole('link', { name: 'Back to requests' }))
  await screen.findByText('Huda Kareem')
  expect(screen.getByRole('textbox', { name: /Reason/ })).toHaveValue('Please call back')
})

it.each([false, true])('keeps a draft during a long visit unless access ends (refused: %s)', async (refused) => {
  const user = userEvent.setup()
  const { client } = show(request)
  await screen.findByText('Huda Kareem')
  client.setQueryData(['my-capabilities'], ['portal.manage'])
  vi.useFakeTimers()
  try {
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }))
    fireEvent.change(screen.getByRole('textbox', { name: /Reason/ }), { target: { value: 'Keep until I return' } })
    fireEvent.click(screen.getByRole('link', { name: 'Huda Kareem' }))
    if (refused) client.setQueryData(['my-capabilities'], [])
    else await act(() => vi.advanceTimersByTimeAsync(360_000))
  } finally {
    vi.useRealTimers()
  }
  client.setQueryData(['my-capabilities'], ['portal.manage'])
  await user.click(screen.getByRole('link', { name: 'Back to requests' }))
  await screen.findByText('Huda Kareem')
  if (refused) expect(screen.queryByDisplayValue('Keep until I return')).toBeNull()
  else expect(screen.getByRole('textbox', { name: /Reason/ })).toHaveValue('Keep until I return')
})

it('keeps decline drafts per account, keeps them off disk and drops them on sign-out', async () => {
  const user = userEvent.setup()
  const { client, view } = show(request)
  await screen.findByText('Huda Kareem')
  await user.click(screen.getByRole('button', { name: 'Decline' }))
  await user.type(screen.getByRole('textbox', { name: /Reason/ }), 'Confidential note')
  const stored = () => Array.from({ length: localStorage.length }, (_, index) => {
    const key = localStorage.key(index) ?? ''
    return `${key}=${localStorage.getItem(key) ?? ''}`
  }).join('|')
  expect(stored()).not.toContain('Confidential note')

  // Another account never sees this account's draft.
  await user.click(screen.getByRole('link', { name: 'Huda Kareem' }))
  expect(await screen.findByText('Employee file G9004')).toBeVisible()
  auth.userId = 8
  await user.click(screen.getByRole('link', { name: 'Back to requests' }))
  await screen.findByText('Huda Kareem')
  expect(screen.queryByRole('textbox', { name: /Reason/ })).not.toBeInTheDocument()

  // Sign-out removes the draft from the in-memory cache as well.
  view.unmount()
  forgetAccountData(client)
  auth.userId = 7
  show(request, { client })
  await screen.findByText('Huda Kareem')
  expect(screen.queryByRole('textbox', { name: /Reason/ })).not.toBeInTheDocument()
})

it('drops a decline draft after the request is declined', async () => {
  const user = userEvent.setup()
  vi.spyOn(api, 'declineEmployeeRequest').mockResolvedValue({ ...request, status: 'declined' })
  const { client } = show(request)
  await screen.findByText('Huda Kareem')
  await user.click(screen.getByRole('button', { name: 'Decline' }))
  await user.type(screen.getByRole('textbox', { name: /Reason/ }), 'Please call back')
  vi.mocked(api.listEmployeeRequests).mockResolvedValue({ items: [] })
  await user.click(screen.getByRole('button', { name: 'Decline' }))
  expect(await screen.findByText('No requests here.')).toBeVisible()
  vi.mocked(api.listEmployeeRequests).mockResolvedValue({ items: [request] })
  await act(() => client.invalidateQueries({ queryKey: ['employee-requests', 'pending', 1], exact: true }))
  await screen.findByText('Huda Kareem')
  expect(screen.queryByRole('textbox', { name: /Reason/ })).not.toBeInTheDocument()
})

it('keeps the next employee number when an earlier link send succeeds', async () => {
  const user = userEvent.setup()
  let resolveFirst!: () => void
  const first = new Promise<void>((resolve) => { resolveFirst = resolve })
  const send = vi.spyOn(api, 'sendEmployeePageLink').mockReturnValueOnce(first)
  show(request)
  const input = await screen.findByRole('textbox', { name: 'Employee number' })
  await user.type(input, 'G9004')
  await user.click(screen.getByRole('button', { name: 'Send the link by WhatsApp' }))
  await user.clear(input)
  await user.type(input, 'G9005')
  await act(async () => {
    resolveFirst()
  })
  expect(input).toHaveValue('G9005')
  expect(send).toHaveBeenCalledWith('G9004')

  send.mockResolvedValue(undefined)
  await user.click(screen.getByRole('button', { name: 'Send the link by WhatsApp' }))
  await waitFor(() => expect(input).toHaveValue(''))
  expect(send).toHaveBeenLastCalledWith('G9005')
})

it('shows request timestamps in the organization time zone, not the device zone', async () => {
  const previous = process.env.TZ
  process.env.TZ = 'UTC'
  try {
    show(request)
    const row = (await screen.findByText('Huda Kareem')).closest('li')
    const expected = new Intl.DateTimeFormat('en', {
      dateStyle: 'medium',
      timeStyle: 'short',
      numberingSystem: 'latn',
      timeZone: 'Asia/Dubai',
    }).format(new Date(request.created_at!))
    expect(row?.textContent).toContain(expected)
    expect(row?.textContent).not.toContain('8:00')
  } finally {
    if (previous === undefined) delete process.env.TZ
    else process.env.TZ = previous
  }
})

it('keeps date-only request days on their calendar date in any device zone', async () => {
  const previous = process.env.TZ
  process.env.TZ = 'Pacific/Pago_Pago'
  try {
    show({
      ...request,
      kind: 'leave',
      details: { leave_type: 'Annual Leave', start_date: '2026-01-15', end_date: '2026-01-16' },
      files: [],
      needs_identity: false,
    })
    const row = (await screen.findByText('Huda Kareem')).closest('li')
    expect(row?.textContent).toContain('Jan 15, 2026')
    expect(row?.textContent).toContain('Jan 16, 2026')
    expect(row?.textContent).not.toContain('Jan 17, 2026')
  } finally {
    if (previous === undefined) delete process.env.TZ
    else process.env.TZ = previous
  }
})

it('invalidates the employee list, detail and readiness after accepting changed details', async () => {
  const user = userEvent.setup()
  const client = new QueryClient({ queryCache: createQueryCache(), defaultOptions: { queries: { retry: false } } })
  const keys = [['employees', 'lookup'], ['employee', 'G9004'], ['employee-detail', 'G9004']]
  for (const key of keys) client.setQueryData(key, { has_photo: false })
  vi.spyOn(api, 'acceptEmployeeRequest').mockResolvedValue({ ...request, kind: 'profile', status: 'accepted' })
  show({
    ...request,
    kind: 'profile',
    details: { field: 'mobile', value: '+971500000004' },
    files: [],
    needs_identity: false,
  }, { client })
  await user.click(await screen.findByRole('button', { name: 'Accept and save' }))
  await waitFor(() => expect(api.getEmployeePageReadiness).toHaveBeenCalledTimes(2))
  for (const key of keys) expect(client.getQueryState(key)?.isInvalidated, key.join('/')).toBe(true)
})

it('drops page data, cached filters and drafts when the list poll alone is refused, and recovers all reads on retry', async () => {
  const user = userEvent.setup()
  const { client } = show(request, { readiness: { ...readiness, ready: 0, cannot: ['G9001'] } })
  const list = vi.mocked(api.listEmployeeRequests)
  const linkRead = vi.mocked(api.getEmployeePageLink)
  list.mockImplementation(async (status) => ({
    items: status === 'accepted'
      ? [{ ...request, id: 6, employee_name_en: 'Accepted Person', details: { bank_name: 'Old Bank' } }]
      : [request],
  }))
  await screen.findByText('Huda Kareem')
  // Cache another status filter behind the active one.
  await user.click(screen.getByRole('button', { name: 'Accepted' }))
  expect(await screen.findByText('Accepted Person')).toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Waiting' }))
  await screen.findByText('Huda Kareem')
  expect(client.getQueryState(['employee-requests', 'accepted', 1])?.data).toBeDefined()
  expect(screen.getByText('https://helpdesk.test/')).toBeInTheDocument()
  expect(screen.getByText('G9001')).toBeInTheDocument()

  await user.click(screen.getByRole('button', { name: 'Decline' }))
  await user.type(screen.getByRole('textbox', { name: /Reason/ }), 'Please call back')
  await user.click(screen.getByRole('checkbox', { name: /I called this number/ }))
  await user.type(screen.getByRole('textbox', { name: 'Employee number' }), 'G9009')

  // The 30-second poll refetches only the active list query.
  list.mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'Forbidden'))
  await act(async () => {
    await client.refetchQueries({ queryKey: ['employee-requests', 'pending', 1], exact: true })
  })

  expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load the requests.')
  expect(screen.queryByText('Huda Kareem')).not.toBeInTheDocument()
  expect(screen.queryByText('New Bank')).not.toBeInTheDocument()
  expect(screen.queryByText(/AE070331234567890123456/)).not.toBeInTheDocument()
  expect(screen.queryByRole('textbox', { name: /Reason/ })).not.toBeInTheDocument()
  expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  // The sidebars did not poll, but the shared refusal hides their data and drops their drafts.
  expect(screen.queryByText('https://helpdesk.test/')).not.toBeInTheDocument()
  expect(screen.queryByRole('textbox', { name: 'Employee number' })).not.toBeInTheDocument()
  expect(screen.queryByText('G9001')).not.toBeInTheDocument()
  expect(linkRead).toHaveBeenCalledTimes(1)
  expect(client.getQueryState(['employee-requests', 'pending', 1])?.data).toBeUndefined()
  expect(client.getQueryState(['employee-requests', 'accepted', 1])).toBeUndefined()
  expect(client.getQueryState(['employee-page-link'])).toBeUndefined()
  expect(client.getQueryState(['employee-page-readiness'])).toBeUndefined()

  // Switching filters after the refusal never shows the cached list.
  await user.click(screen.getByRole('button', { name: 'Accepted' }))
  expect(await screen.findByRole('alert')).toBeInTheDocument()
  expect(screen.queryByText('Accepted Person')).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Waiting' }))
  expect(await screen.findByRole('alert')).toBeInTheDocument()
  expect(screen.queryByText('Huda Kareem')).not.toBeInTheDocument()

  // An outage after the refusal does not bring the protected data back.
  list.mockRejectedValue(new ApiError(503, 'UNAVAILABLE', 'Down'))
  await act(async () => {
    await client.refetchQueries({ queryKey: ['employee-requests', 'pending', 1], exact: true })
  })
  expect(screen.queryByText('Huda Kareem')).not.toBeInTheDocument()
  expect(screen.queryByText('https://helpdesk.test/')).not.toBeInTheDocument()

  // Access returns: retry reloads rows and remounts the sidebars, which read again fresh.
  list.mockResolvedValue({ items: [request] })
  await user.click(screen.getByRole('button', { name: 'Retry' }))
  await screen.findByText('Huda Kareem')
  expect(screen.getByRole('checkbox', { name: /I called this number/ })).not.toBeChecked()
  expect(screen.queryByRole('textbox', { name: /Reason/ })).not.toBeInTheDocument()
  expect(await screen.findByText('https://helpdesk.test/')).toBeInTheDocument()
  expect(screen.getByRole('textbox', { name: 'Employee number' })).toHaveValue('')
  expect(await screen.findByText('G9001')).toBeInTheDocument()
  expect(linkRead).toHaveBeenCalledTimes(2)
  expect(vi.mocked(api.getEmployeePageReadiness)).toHaveBeenCalledTimes(2)
})

it('keeps requests, sidebars and drafts through a transient refresh error', async () => {
  const user = userEvent.setup()
  const { client } = show(request, { readiness: { ...readiness, ready: 0, cannot: ['G9001'] } })
  await screen.findByText('Huda Kareem')
  await user.click(screen.getByRole('button', { name: 'Decline' }))
  await user.type(screen.getByRole('textbox', { name: /Reason/ }), 'Please call back')
  await user.click(screen.getByRole('checkbox', { name: /I called this number/ }))
  await user.type(screen.getByRole('textbox', { name: 'Employee number' }), 'G9009')

  vi.mocked(api.listEmployeeRequests).mockRejectedValue(new ApiError(503, 'UNAVAILABLE', 'Down'))
  await act(async () => {
    await client.refetchQueries({ queryKey: ['employee-requests', 'pending', 1], exact: true })
  })

  expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load the requests.')
  expect(screen.getByText('Huda Kareem')).toBeInTheDocument()
  expect(screen.getByText('https://helpdesk.test/')).toBeInTheDocument()
  expect(screen.getByText('G9001')).toBeInTheDocument()
  expect(screen.getByRole('checkbox', { name: /I called this number/ })).toBeChecked()
  expect(screen.getByRole('textbox', { name: /Reason/ })).toHaveValue('Please call back')
  expect(screen.getByRole('textbox', { name: 'Employee number' })).toHaveValue('G9009')
  expect(client.getQueryState(['employee-requests', 'pending', 1])?.data).toBeDefined()
})

it.each(['employees.edit', 'employees.view'])('does not link readiness ids with only %s', async (only) => {
  denied.add(only === 'employees.edit' ? 'employees.view' : 'employees.edit')
  show(request, { readiness: { ...readiness, ready: 0, cannot: ['G9001'] } })
  expect(await screen.findByText('G9001')).toBeInTheDocument()
  expect(screen.queryByRole('link', { name: 'G9001' })).toBeNull()
})
