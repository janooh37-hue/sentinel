import { QueryClient, QueryClientProvider, skipToken, useQuery } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { lazy, Suspense } from 'react'
import { createMemoryRouter, MemoryRouter, Route, RouterProvider, Routes, useLocation, useNavigate, useParams } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { RequireCapability } from '@/components/shell/RequireCapability'
import { api, ApiError, type EmployeeRequest } from '@/lib/api'
import { forgetAccountData } from '@/lib/accountData'
import { createQueryCache } from '@/lib/deviceCache'
import i18n from '@/lib/i18n'
import { toast } from '@/lib/toast'
import { EmployeeRequestsPage } from './EmployeeRequestsPage'

const denied = vi.hoisted(() => new Set<string>())
const auth = vi.hoisted(() => ({ userId: 7 }))
vi.mock('@/lib/authContext', async (load) => ({
  ...await load<object>(),
  useAuth: () => ({ user: { id: auth.userId } }),
}))
vi.mock('@/lib/useCapabilityCatalog', () => ({ useCapabilityCatalog: () => ({
  requestState: () => ({ kind: 'not_requestable' }),
}) }))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities() {
    const { data } = useQuery<string[]>({ queryKey: ['my-capabilities'], queryFn: skipToken })
    const session = useQuery({ queryKey: ['auth-me'], queryFn: skipToken })
    return { has: (cap: string) => session.data != null && (cap === 'portal.manage' ? data?.includes(cap) : !denied.has(cap)) }
  },
}))

const numberInput = () =>
  within(screen.getByRole('heading', { name: 'The employee page' }).closest('section') as HTMLElement)
    .getByRole('textbox', { name: 'Employee number' })
const findNumberInput = () => waitFor(numberInput)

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
  const navigate = useNavigate()
  return (
    <div>
      <p>Employee file {id}</p>
      <a
        href="/"
        onClick={(event) => {
          event.preventDefault()
          navigate(-1)
        }}
      >
        Back to requests
      </a>
    </div>
  )
}

function show(
  row: EmployeeRequest,
  options: { client?: QueryClient; readiness?: typeof readiness; entry?: string; link?: { url: string | null; can_send: boolean }; emptyFirstPageRead?: boolean } = {},
) {
  const client = options.client ?? new QueryClient({
    queryCache: createQueryCache(),
    defaultOptions: { queries: { retry: false } },
  })
  // The real AuthProvider remains mounted when the operator visits another page.
  client.setQueryDefaults(['auth-me'], { gcTime: Infinity })
  client.setQueryData(['auth-me'], { id: auth.userId })
  client.setQueryData(['my-capabilities'], ['portal.manage'])
  vi.spyOn(api, 'listEmployeeRequests').mockResolvedValue({ items: [row] })
  if (options.emptyFirstPageRead) vi.mocked(api.listEmployeeRequests).mockResolvedValueOnce({ items: [] })
  vi.spyOn(api, 'getEmployeePageLink').mockResolvedValue(options.link ?? { url: 'https://helpdesk.test/', can_send: true })
  vi.spyOn(api, 'getEmployeePageReadiness').mockResolvedValue(options.readiness ?? readiness)
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[options.entry ?? '/']}>
        <Routes>
          <Route path="/" element={<RequireCapability cap="portal.manage"><EmployeeRequestsPage /></RequireCapability>} />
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

it('approves one phone by the number the employee reads out, never showing it', async () => {
  const user = userEvent.setup()
  const phone: EmployeeRequest = {
    ...request, kind: 'sign_in', details: { device: 'iPhone', match: '4821' }, files: [], needs_identity: false, call_mobile: null,
  }
  const accept = vi.spyOn(api, 'acceptEmployeeRequest').mockResolvedValue({ ...phone, status: 'accepted' })
  show(phone)
  expect(await screen.findByText('4 digits from the employee’s phone')).toBeInTheDocument()
  expect(screen.queryByText('4821')).toBeNull()
  const approve = screen.getByRole('button', { name: 'Approve this phone' })
  expect(approve).toBeDisabled()
  await user.type(screen.getByRole('textbox', { name: '4 digits from the employee’s phone' }), '4821')
  await user.click(approve)
  expect(accept).toHaveBeenCalledWith(5, false, '4821')
})

it('keeps typed approval digits across Back and filters, then clears them on approval', async () => {
  const user = userEvent.setup()
  const phone: EmployeeRequest = { ...request, kind: 'sign_in', details: {}, files: [], needs_identity: false }
  vi.spyOn(api, 'acceptEmployeeRequest').mockResolvedValue({ ...phone, status: 'accepted' })
  show(phone)
  const label = '4 digits from the employee’s phone'
  await user.type(await screen.findByLabelText(label), '٤٨٢١')
  await user.click(screen.getByRole('link', { name: 'Huda Kareem' }))
  await user.click(await screen.findByRole('link', { name: 'Back to requests' }))
  expect(await screen.findByLabelText(label)).toHaveValue('4821')
  vi.mocked(api.listEmployeeRequests).mockImplementation(async status => ({ items: status === 'pending' ? [phone] : [] }))
  await user.click(screen.getByRole('button', { name: 'Accepted' }))
  await screen.findByText('No requests here.')
  await user.click(screen.getByRole('button', { name: 'Waiting' }))
  expect(await screen.findByLabelText(label)).toHaveValue('4821')
  await user.click(screen.getByRole('button', { name: 'Approve this phone' }))
  await waitFor(() => expect(screen.getByLabelText(label)).toHaveValue(''))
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
    fireEvent.change(numberInput(), { target: { value: 'G9009' } })
    fireEvent.click(screen.getByRole('link', { name: 'Huda Kareem' }))
    if (refused) client.setQueryData(['my-capabilities'], [])
    else await act(() => vi.advanceTimersByTimeAsync(360_000))
  } finally {
    vi.useRealTimers()
  }
  client.setQueryData(['my-capabilities'], ['portal.manage'])
  await user.click(screen.getByRole('link', { name: 'Back to requests' }))
  await screen.findByText('Huda Kareem')
  if (refused) {
    expect(screen.queryByDisplayValue('Keep until I return')).toBeNull()
    expect(numberInput()).toHaveValue('')
  } else {
    expect(screen.getByRole('textbox', { name: /Reason/ })).toHaveValue('Keep until I return')
    expect(numberInput()).toHaveValue('G9009')
  }
})

it('keeps decline drafts per account, keeps them off disk and drops them on sign-out', async () => {
  const user = userEvent.setup()
  const { client, view } = show(request)
  await screen.findByText('Huda Kareem')
  await user.click(screen.getByRole('button', { name: 'Decline' }))
  await user.type(screen.getByRole('textbox', { name: /Reason/ }), 'Confidential note')
  await user.type(numberInput(), 'G9009')
  const stored = () => Array.from({ length: localStorage.length }, (_, index) => {
    const key = localStorage.key(index) ?? ''
    return `${key}=${localStorage.getItem(key) ?? ''}`
  }).join('|')
  expect(stored()).not.toContain('Confidential note')
  expect(stored()).not.toContain('G9009')

  // Another account never sees this account's draft.
  await user.click(screen.getByRole('link', { name: 'Huda Kareem' }))
  expect(await screen.findByText('Employee file G9004')).toBeVisible()
  auth.userId = 8
  await user.click(screen.getByRole('link', { name: 'Back to requests' }))
  await screen.findByText('Huda Kareem')
  expect(screen.queryByRole('textbox', { name: /Reason/ })).not.toBeInTheDocument()
  expect(numberInput()).toHaveValue('')

  // Sign-out removes the draft from the in-memory cache as well.
  view.unmount()
  forgetAccountData(client)
  auth.userId = 7
  show(request, { client })
  await screen.findByText('Huda Kareem')
  expect(screen.queryByRole('textbox', { name: /Reason/ })).not.toBeInTheDocument()
  expect(numberInput()).toHaveValue('')
})

it('keeps an unsent link recipient through the employee file and clears it after sending', async () => {
  const user = userEvent.setup()
  const send = vi.spyOn(api, 'sendEmployeePageLink').mockResolvedValue(undefined)
  show(request)
  const input = await findNumberInput()
  await user.type(input, 'G9004')
  await user.click(screen.getByRole('link', { name: 'Huda Kareem' }))
  expect(await screen.findByText('Employee file G9004')).toBeVisible()
  await user.click(screen.getByRole('link', { name: 'Back to requests' }))
  expect(await findNumberInput()).toHaveValue('G9004')
  await user.click(screen.getByRole('button', { name: 'Send the link by WhatsApp' }))
  await waitFor(() => expect(numberInput()).toHaveValue(''))
  await user.click(screen.getByRole('link', { name: 'Huda Kareem' }))
  await screen.findByText('Employee file G9004')
  await user.click(screen.getByRole('link', { name: 'Back to requests' }))
  expect(await findNumberInput()).toHaveValue('')
  expect(send).toHaveBeenCalledWith('G9004')
})

it('keeps the filter and page in the URL across the employee file and Back', async () => {
  const user = userEvent.setup()
  const accepted = {
    ...request, kind: 'loan', status: 'accepted' as const, files: [],
    id: 7, employee_id: 'T0123', employee_name_en: 'Earlier Employee',
  }
  show(request)
  vi.mocked(api.listEmployeeRequests).mockImplementation(async (status, page = 1) => {
    if (status !== 'accepted') return { items: [request] }
    return page === 1
      ? { items: [{ ...accepted, id: 8, employee_name_en: 'Accepted Person', employee_id: 'G9005' }], next_page: 2 }
      : { items: [accepted] }
  })
  await screen.findByText('Huda Kareem')
  await user.click(screen.getByRole('button', { name: 'Accepted' }))
  expect(await screen.findByText('Accepted Person')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Next' }))
  expect(await screen.findByText('Earlier Employee')).toBeVisible()
  await user.click(screen.getByRole('link', { name: 'Earlier Employee' }))
  expect(await screen.findByText('Employee file T0123')).toBeVisible()
  await user.click(screen.getByRole('link', { name: 'Back to requests' }))
  expect(await screen.findByText('Earlier Employee')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Accepted' })).toHaveAttribute('aria-pressed', 'true')
  expect(screen.queryByText('Huda Kareem')).not.toBeInTheDocument()
})

it.each(['0', '-3', 'abc', '2.5', '2147483648', '99999999999999999999'])('reads an invalid page %s from the URL as page 1', async (bad) => {
  show(request, { entry: `/?status=accepted&page=${bad}` })
  await screen.findByText('Huda Kareem')
  expect(vi.mocked(api.listEmployeeRequests)).toHaveBeenCalledWith('accepted', 1, expect.anything())
})

it('restores a valid filter and page from the URL', async () => {
  show(request, { entry: '/?status=accepted&page=2' })
  await screen.findByText('Huda Kareem')
  expect(vi.mocked(api.listEmployeeRequests)).toHaveBeenCalledWith('accepted', 2, expect.anything())
  expect(screen.getByRole('button', { name: 'Accepted' })).toHaveAttribute('aria-pressed', 'true')
})

it('accepts the largest page number the server allows', async () => {
  show(request, { entry: '/?page=2147483647' })
  await screen.findByText('Huda Kareem')
  expect(vi.mocked(api.listEmployeeRequests)).toHaveBeenCalledWith('pending', 2147483647, expect.anything())
})

it('returns from an empty deep link to page one without walking the entire queue', async () => {
  show(request, { entry: '/?status=accepted&page=2147483647', emptyFirstPageRead: true })
  await screen.findByText('Huda Kareem')
  expect(vi.mocked(api.listEmployeeRequests).mock.calls.map(([filter, page]) => [filter, page]))
    .toEqual([['accepted', 2147483647], ['accepted', 1]])
  expect(screen.getByRole('button', { name: 'Accepted' })).toHaveAttribute('aria-pressed', 'true')
})

it('refreshes a cached empty page immediately when following Next', async () => {
  const user = userEvent.setup()
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, retry: false } } })
  client.setQueryData(['employee-requests', 'pending', 2], { items: [], next_page: null })
  show(request, { client })
  await screen.findByText('Huda Kareem')
  const second = { ...request, id: 8, employee_name_en: 'New arrival' }
  vi.mocked(api.listEmployeeRequests).mockImplementation(async (_status, page) =>
    page === 2 ? { items: [second] } : { items: [request], next_page: 2 })
  await act(() => client.invalidateQueries({ queryKey: ['employee-requests', 'pending', 1], exact: true }))
  await user.click(await screen.findByRole('button', { name: 'Next' }))
  expect(await screen.findByText('New arrival')).toBeVisible()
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

it('keeps the invite recipient when the employee number is unknown', async () => {
  const user = userEvent.setup()
  const send = vi.spyOn(api, 'sendEmployeePageLink').mockRejectedValue(new ApiError(404, 'EMPLOYEE_NOT_FOUND', 'Employee not found'))
  show(request)
  const input = await findNumberInput()
  await user.type(input, 'G9999')
  await user.click(screen.getByRole('button', { name: 'Send the link by WhatsApp' }))
  await waitFor(() => expect(send).toHaveBeenCalledWith('G9999'))
  expect(input).toHaveValue('G9999')
  await user.click(screen.getByRole('link', { name: 'Huda Kareem' }))
  await screen.findByText('Employee file G9004')
  await user.click(screen.getByRole('link', { name: 'Back to requests' }))
  expect(await findNumberInput()).toHaveValue('G9999')
})

it('keeps an invitation pending after Back and clears the restored number on success', async () => {
  const user = userEvent.setup()
  let finish!: () => void
  vi.spyOn(api, 'sendEmployeePageLink').mockReturnValue(new Promise<void>((resolve) => { finish = resolve }))
  show(request)
  await user.type(await findNumberInput(), 'G9004')
  await user.click(screen.getByRole('button', { name: 'Send the link by WhatsApp' }))
  await user.click(screen.getByRole('link', { name: 'Huda Kareem' }))
  await user.click(await screen.findByRole('link', { name: 'Back to requests' }))
  const recipient = await findNumberInput()
  expect(recipient).toHaveValue('G9004')
  expect(screen.getByRole('button', { name: 'Send the link by WhatsApp' })).toBeDisabled()
  await act(async () => { finish() })
  await waitFor(() => expect(recipient).toHaveValue(''))
})

it('does not let an older send clear a recipient typed after returning', async () => {
  const user = userEvent.setup()
  let resolveFirst!: () => void
  const first = new Promise<void>((resolve) => { resolveFirst = resolve })
  const send = vi.spyOn(api, 'sendEmployeePageLink').mockReturnValueOnce(first)
  show(request)
  const input = await findNumberInput()
  await user.type(input, 'G9004')
  await user.click(screen.getByRole('button', { name: 'Send the link by WhatsApp' }))
  await user.click(screen.getByRole('link', { name: 'Huda Kareem' }))
  await screen.findByText('Employee file G9004')
  await user.click(screen.getByRole('link', { name: 'Back to requests' }))
  const restored = await findNumberInput()
  await user.clear(restored)
  await user.type(restored, 'G9005')
  await act(async () => {
    resolveFirst()
  })
  expect(restored).toHaveValue('G9005')
  expect(send).toHaveBeenCalledWith('G9004')
  await user.click(screen.getByRole('link', { name: 'Huda Kareem' }))
  await screen.findByText('Employee file G9004')
  await user.click(screen.getByRole('link', { name: 'Back to requests' }))
  expect(await findNumberInput()).toHaveValue('G9005')
})

it('keeps the next employee number when an earlier link send succeeds', async () => {
  const user = userEvent.setup()
  let resolveFirst!: () => void
  const first = new Promise<void>((resolve) => { resolveFirst = resolve })
  const send = vi.spyOn(api, 'sendEmployeePageLink').mockReturnValueOnce(first)
  show(request)
  const input = await findNumberInput()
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

it('closes the page and drops in-flight sidebar answers once access is refused', async () => {
  const { client } = show(request, { readiness: { ...readiness, ready: 0, cannot: ['G9001'] } })
  const readinessRead = vi.mocked(api.getEmployeePageReadiness)
  const linkRead = vi.mocked(api.getEmployeePageLink)
  await screen.findByText('Huda Kareem')
  let resolveLink!: (value: { url: string; can_send: boolean }) => void
  const pendingLink = new Promise<{ url: string; can_send: boolean }>((resolve) => { resolveLink = resolve })
  linkRead.mockReturnValue(pendingLink)
  readinessRead.mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'Forbidden'))
  await act(async () => {
    void client.refetchQueries({ queryKey: ['employee-page-link'], exact: true })
    await client.refetchQueries({ queryKey: ['employee-page-readiness'], exact: true })
  })
  await waitFor(() => expect(screen.queryByText('Huda Kareem')).not.toBeInTheDocument())
  expect(client.getQueryData(['my-capabilities'])).toEqual([])
  expect(client.getQueryState(['employee-page-link'])?.data).toBeUndefined()
  await act(async () => {
    resolveLink({ url: 'https://late.test/', can_send: true })
  })
  expect(screen.queryByText('https://late.test/')).not.toBeInTheDocument()
  expect(client.getQueryState(['employee-page-link'])?.data).toBeUndefined()
  linkRead.mockResolvedValue({ url: 'https://fresh.test/', can_send: true })
  readinessRead.mockResolvedValue({ ...readiness, ready: 0, cannot: ['G9001'] })
  await act(async () => {
    client.setQueryData(['my-capabilities'], ['portal.manage'])
  })
  expect(await screen.findByText('https://fresh.test/')).toBeInTheDocument()
  expect(screen.queryByText('https://late.test/')).not.toBeInTheDocument()
  expect(await screen.findByText('Huda Kareem')).toBeInTheDocument()
})

it('closes the page and drops protected data and drafts when a sidebar read is refused', async () => {
  const user = userEvent.setup()
  const { client } = show(request, { readiness: { ...readiness, ready: 0, cannot: ['G9001'] } })
  const list = vi.mocked(api.listEmployeeRequests)
  const linkRead = vi.mocked(api.getEmployeePageLink)
  const readinessRead = vi.mocked(api.getEmployeePageReadiness)
  await screen.findByText('Huda Kareem')
  expect(screen.getByText('https://helpdesk.test/')).toBeInTheDocument()
  expect(screen.getByText('G9001')).toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Decline' }))
  await user.type(screen.getByRole('textbox', { name: /Reason/ }), 'Private reason')
  await user.type(numberInput(), 'G9009')

  // Readiness refuses while the list refresh returns a transient error.
  readinessRead.mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'Forbidden'))
  list.mockRejectedValue(new ApiError(503, 'UNAVAILABLE', 'Down'))
  await act(async () => {
    await Promise.all([
      client.refetchQueries({ queryKey: ['employee-requests', 'pending', 1], exact: true }),
      client.refetchQueries({ queryKey: ['employee-page-readiness'], exact: true }),
    ])
  })

  await waitFor(() => expect(screen.queryByText('Huda Kareem')).not.toBeInTheDocument())
  expect(screen.queryByText('New Bank')).not.toBeInTheDocument()
  expect(screen.queryByText(/AE070331234567890123456/)).not.toBeInTheDocument()
  expect(screen.queryByRole('textbox', { name: /Reason/ })).not.toBeInTheDocument()
  expect(screen.queryByRole('textbox', { name: 'Employee number' })).not.toBeInTheDocument()
  expect(screen.queryByText('https://helpdesk.test/')).not.toBeInTheDocument()
  expect(screen.queryByText('G9001')).not.toBeInTheDocument()
  expect(client.getQueryData(['my-capabilities'])).toEqual([])
  expect(client.getQueryState(['employee-requests', 'pending', 1])?.data).toBeUndefined()
  expect(client.getQueryState(['employee-page-link'])?.data).toBeUndefined()
  expect(client.getQueryState(['employee-page-readiness'])?.data).toBeUndefined()
  expect(linkRead).toHaveBeenCalledTimes(1)

  // The route stays closed while the right is gone, whatever the next outage says.
  list.mockRejectedValue(new ApiError(503, 'UNAVAILABLE', 'Down'))
  await act(async () => {
    await client.refetchQueries({ queryKey: ['employee-requests', 'pending', 1], exact: true })
  })
  expect(screen.queryByText('Huda Kareem')).not.toBeInTheDocument()

  // Access returns: the page remounts and reads fresh; drafts start empty again.
  list.mockResolvedValue({ items: [request] })
  readinessRead.mockResolvedValue({ ...readiness, ready: 0, cannot: ['G9001'] })
  await act(async () => {
    client.setQueryData(['my-capabilities'], ['portal.manage'])
  })
  expect(await screen.findByText('Huda Kareem')).toBeInTheDocument()
  expect(await screen.findByText('G9001')).toBeInTheDocument()
  expect(await screen.findByText('https://helpdesk.test/')).toBeInTheDocument()
  expect(numberInput()).toHaveValue('')
  expect(screen.queryByRole('textbox', { name: /Reason/ })).not.toBeInTheDocument()
  expect(screen.getByRole('checkbox', { name: /I called this number/ })).not.toBeChecked()
  expect(linkRead).toHaveBeenCalledTimes(2)
  expect(readinessRead).toHaveBeenCalledTimes(3)
})

it('drops page data, cached filters and drafts when the list poll alone is refused', async () => {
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
  await user.type(numberInput(), 'G9009')

  // The 30-second poll refetches only the active list query.
  list.mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'Forbidden'))
  await act(async () => {
    await client.refetchQueries({ queryKey: ['employee-requests', 'pending', 1], exact: true })
  })

  await waitFor(() => expect(screen.queryByText('Huda Kareem')).not.toBeInTheDocument())
  expect(screen.queryByText('New Bank')).not.toBeInTheDocument()
  expect(screen.queryByText(/AE070331234567890123456/)).not.toBeInTheDocument()
  expect(screen.queryByRole('textbox', { name: /Reason/ })).not.toBeInTheDocument()
  expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  // The sidebars did not poll, but the shared refusal drops their data and drafts.
  expect(screen.queryByText('https://helpdesk.test/')).not.toBeInTheDocument()
  expect(screen.queryByRole('textbox', { name: 'Employee number' })).not.toBeInTheDocument()
  expect(screen.queryByText('G9001')).not.toBeInTheDocument()
  expect(linkRead).toHaveBeenCalledTimes(1)
  expect(client.getQueryData(['my-capabilities'])).toEqual([])
  expect(client.getQueryState(['employee-requests', 'pending', 1])?.data).toBeUndefined()
  expect(client.getQueryState(['employee-requests', 'accepted', 1])).toBeUndefined()
  expect(client.getQueryState(['employee-page-link'])?.data).toBeUndefined()
  expect(client.getQueryState(['employee-page-readiness'])?.data).toBeUndefined()

  // An outage after the refusal does not bring the protected data back.
  list.mockRejectedValue(new ApiError(503, 'UNAVAILABLE', 'Down'))
  await act(async () => {
    await client.refetchQueries({ queryKey: ['employee-requests', 'pending', 1], exact: true })
  })
  expect(screen.queryByText('Huda Kareem')).not.toBeInTheDocument()
  expect(screen.queryByText('https://helpdesk.test/')).not.toBeInTheDocument()

  // Access returns: the page remounts fresh; drafts and cached filters start empty.
  list.mockResolvedValue({ items: [request] })
  await act(async () => {
    client.setQueryData(['my-capabilities'], ['portal.manage'])
  })
  await screen.findByText('Huda Kareem')
  expect(screen.getByRole('checkbox', { name: /I called this number/ })).not.toBeChecked()
  expect(screen.queryByRole('textbox', { name: /Reason/ })).not.toBeInTheDocument()
  expect(await screen.findByText('https://helpdesk.test/')).toBeInTheDocument()
  expect(numberInput()).toHaveValue('')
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
  await user.type(numberInput(), 'G9009')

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
  expect(numberInput()).toHaveValue('G9009')
  expect(client.getQueryState(['employee-requests', 'pending', 1])?.data).toBeDefined()
})

it.each(['employees.edit', 'employees.view'])('does not link readiness ids with only %s', async (only) => {
  denied.add(only === 'employees.edit' ? 'employees.view' : 'employees.edit')
  show(request, { readiness: { ...readiness, ready: 0, cannot: ['G9001'] } })
  expect(await screen.findByText('G9001')).toBeInTheDocument()
  expect(screen.queryByRole('link', { name: 'G9001' })).toBeNull()
})

it('drops protected requests and readiness on capability loss even away from the page', async () => {
  const { client, view } = show(request)
  client.setQueryData(['my-capabilities'], ['portal.manage'])
  await screen.findByText('Huda Kareem')
  await screen.findByText('https://helpdesk.test/')
  view.unmount()
  client.setQueryData(['my-capabilities'], [])
  for (const key of [['employee-requests', 'pending', 1], ['employee-page-link'], ['employee-page-readiness']]) {
    expect(client.getQueryData(key)).toBeUndefined()
  }
})

it.each(['invitation', 'file', 'decline'])('hides the whole queue and drafts after a refused %s', async (action) => {
  const user = userEvent.setup()
  const forbidden = new ApiError(401, 'NOT_AUTHENTICATED', 'Session ended')
  vi.spyOn(api, 'sendEmployeePageLink').mockRejectedValue(forbidden)
  vi.spyOn(api, 'declineEmployeeRequest').mockRejectedValue(forbidden)
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 403 })))
  const { client } = show(action === 'file' ? { ...request, status: 'accepted' } : request)
  await screen.findByText('Huda Kareem')
  if (action === 'file') {
    await user.click(screen.getByRole('button', { name: 'Open the form' }))
  } else {
    await user.click(screen.getByRole('button', { name: 'Decline' }))
    await user.type(screen.getByRole('textbox', { name: /Reason/ }), 'Private draft')
    await user.type(numberInput(), 'G9004')
    await user.click(screen.getByRole('button', { name: action === 'decline' ? 'Decline' : 'Send the link by WhatsApp' }))
  }
  await waitFor(() => expect(screen.queryByText('Huda Kareem')).toBeNull())
  expect(screen.queryByText('https://helpdesk.test/')).toBeNull()
  expect(screen.queryByDisplayValue('Private draft')).toBeNull()
  expect(client.getQueryData(['employee-requests', 'pending', 1])).toBeUndefined()
})

it('opens the accepted form after the last row on page two disappears', async () => {
  const user = userEvent.setup()
  let finish!: (response: Response) => void
  vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise<Response>((resolve) => { finish = resolve })))
  vi.spyOn(api, 'stageAttachment').mockResolvedValue({ token: 't1', filename: 'file.pdf', size: 3 })
  vi.spyOn(api, 'acceptEmployeeRequest').mockResolvedValue({ ...request, status: 'accepted' })
  const { client } = show(request, { entry: '/?status=pending&page=2' })
  await user.click(await screen.findByRole('checkbox', { name: /I called this number/ }))
  vi.mocked(api.listEmployeeRequests).mockResolvedValue({ items: [] })
  await user.click(screen.getByRole('button', { name: 'Accept and open the form' }))
  await waitFor(() => expect(client.getQueryData(['employee-requests', 'pending', 2])).toEqual({ items: [] }))
  await act(async () => { finish(new Response(new Blob(['PDF']))) })
  expect(await screen.findByRole('status')).toHaveTextContent('salary_transfer_request')
})

it('does not replace the accepted form while the first visit loads its code', async () => {
  const user = userEvent.setup()
  const client = new QueryClient()
  client.setQueryData(['auth-me'], { id: auth.userId })
  client.setQueryData(['my-capabilities'], ['portal.manage'])
  vi.spyOn(api, 'listEmployeeRequests').mockResolvedValueOnce({ items: [request] }).mockResolvedValue({ items: [] })
  vi.spyOn(api, 'getEmployeePageLink').mockResolvedValue({ can_send: false })
  vi.spyOn(api, 'getEmployeePageReadiness').mockResolvedValue(readiness)
  vi.spyOn(api, 'acceptEmployeeRequest').mockResolvedValue({ ...request, status: 'accepted' })
  let finish!: (response: Response) => void
  vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise<Response>((resolve) => { finish = resolve })))
  vi.spyOn(api, 'stageAttachment').mockResolvedValue({ token: 't1', filename: 'file.pdf', size: 3 })
  let load!: () => void
  const Form = lazy(() => new Promise<{ default: typeof OpenedForm }>(resolve => {
    load = () => resolve({ default: OpenedForm })
  }))
  const router = createMemoryRouter([{
    path: '*',
    element: <Suspense fallback="Loading">
      <Routes>
        <Route path="/employee-requests" element={<EmployeeRequestsPage />} />
        <Route path="/services/:slug" element={<Form />} />
      </Routes>
    </Suspense>,
  }], { initialEntries: ['/employee-requests?status=pending&page=2'] })
  render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>)
  await user.click(await screen.findByRole('checkbox', { name: /I called this number/ }))
  await user.click(screen.getByRole('button', { name: 'Accept and open the form' }))
  await waitFor(() => expect(client.getQueryData(['employee-requests', 'pending', 2])).toEqual({ items: [] }))
  await act(async () => { finish(new Response(new Blob(['PDF']))) })
  await waitFor(() => expect(load).toBeDefined())
  await act(async () => { load() })
  expect(await screen.findByRole('status')).toHaveTextContent('salary_transfer_request')
})

it.each(['accept', 'decline'])('reports a failed %s after Back to the same account', async (action) => {
  const user = userEvent.setup()
  let reject!: (reason: Error) => void
  const pending = new Promise<EmployeeRequest>((_, fail) => { reject = fail })
  vi.spyOn(api, 'acceptEmployeeRequest').mockReturnValue(pending)
  vi.spyOn(api, 'declineEmployeeRequest').mockReturnValue(pending)
  const error = vi.spyOn(toast, 'error')
  show({ ...request, kind: 'other', details: {}, files: [], needs_identity: false })
  if (action === 'decline') {
    await user.click(await screen.findByRole('button', { name: 'Decline' }))
    await user.type(screen.getByRole('textbox', { name: /Reason/ }), 'Please call back')
    await user.click(screen.getByRole('button', { name: 'Decline' }))
  } else await user.click(await screen.findByRole('button', { name: 'Mark as done' }))
  await user.click(screen.getByRole('link', { name: 'Huda Kareem' }))
  await user.click(await screen.findByRole('link', { name: 'Back to requests' }))
  await screen.findByText('Huda Kareem')
  await act(async () => { reject(new ApiError(503, 'UNAVAILABLE', 'Office unavailable')) })
  expect(error).toHaveBeenCalledWith('Office unavailable')
  if (action === 'decline') expect(screen.getByDisplayValue('Please call back')).toBeVisible()
})

it('keeps the employee file open when the accepted form arrives late', async () => {
  const user = userEvent.setup()
  let finish!: (response: Response) => void
  const fetchFile = vi.fn().mockReturnValue(new Promise<Response>((resolve) => { finish = resolve }))
  vi.stubGlobal('fetch', fetchFile)
  const stage = vi.spyOn(api, 'stageAttachment').mockResolvedValue({ token: 't1', filename: 'file.pdf', size: 3 })
  show({ ...request, status: 'accepted' })
  await user.click(await screen.findByRole('button', { name: 'Open the form' }))
  await waitFor(() => expect(fetchFile).toHaveBeenCalledOnce())
  await user.click(screen.getByRole('link', { name: 'Huda Kareem' }))
  await screen.findByText('Employee file G9004')
  await act(async () => { finish(new Response(new Blob(['PDF']))) })
  expect(stage).not.toHaveBeenCalled()
  expect(screen.getByText('Employee file G9004')).toBeVisible()
})

it('keeps the lost-phone number through Back but not through access loss', async () => {
  const user = userEvent.setup()
  const { client } = show(request)
  const field = () => within(screen.getByRole('region', { name: 'Lost phone' })).getByRole('textbox')
  await screen.findByText('Huda Kareem')
  await user.type(field(), 'G9004')
  for (const revoked of [false, true]) {
    await user.click(screen.getByRole('link', { name: 'Huda Kareem' }))
    await screen.findByText('Employee file G9004')
    if (revoked) {
      client.setQueryData(['my-capabilities'], [])
      client.setQueryData(['my-capabilities'], ['portal.manage'])
    }
    await user.click(screen.getByRole('link', { name: 'Back to requests' }))
    await screen.findByText('Huda Kareem')
    expect(field()).toHaveValue(revoked ? '' : 'G9004')
  }
})

it('revokes all phones from the lost-phone form even without WhatsApp', async () => {
  const user = userEvent.setup()
  const revoke = vi.spyOn(api, 'revokeEmployeePageAccess').mockResolvedValue(undefined)
  show(request, { link: { url: 'https://helpdesk.test/', can_send: false } })
  const region = await screen.findByRole('region', { name: 'Lost phone' })
  expect(within(region).getByRole('textbox', { name: 'Employee number' })).toBeInTheDocument()
  await user.type(within(region).getByRole('textbox', { name: 'Employee number' }), 'G9004')
  await user.click(within(region).getByRole('button', { name: 'Sign out all phones' }))
  const dialog = await screen.findByRole('dialog')
  expect(dialog).toHaveTextContent('G9004')
  await user.click(within(dialog).getByRole('button', { name: 'Sign out all phones' }))
  await waitFor(() => expect(revoke).toHaveBeenCalledWith('G9004'))
  await waitFor(() => expect(within(region).getByRole('textbox', { name: 'Employee number' })).toHaveValue(''))
})

it('shows PORTAL_MATCH after a wrong typed phone number and keeps it for retry', async () => {
  const user = userEvent.setup()
  const phone: EmployeeRequest = {
    ...request, kind: 'sign_in', details: { device: 'iPhone' }, files: [], needs_identity: false, call_mobile: null,
  }
  const accept = vi.spyOn(api, 'acceptEmployeeRequest')
    .mockRejectedValue(new ApiError(422, 'PORTAL_MATCH', 'The number does not match.'))
  show(phone)
  const input = await screen.findByRole('textbox', { name: '4 digits from the employee’s phone' })
  await user.type(input, '1111')
  await user.click(screen.getByRole('button', { name: 'Approve this phone' }))
  await waitFor(() => expect(accept).toHaveBeenCalledWith(5, false, '1111'))
  expect(input).toHaveValue('1111')
})

it('needs employees.vault.manage to accept a vault document request', async () => {
  denied.add('employees.vault.manage')
  show({
    ...request, kind: 'profile', details: { field: 'passport', expiry_date: '2030-01-01', number: 'A123456' },
    files: [{ key: 'passport', is_pdf: true }], needs_identity: false,
  })
  expect(await screen.findByText('Huda Kareem')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Accept and save' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Decline' })).toBeEnabled()
})

it('keeps the queue open when accepting is refused for employees.vault.manage', async () => {
  const user = userEvent.setup()
  const accept = vi.spyOn(api, 'acceptEmployeeRequest')
    .mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'Missing capability: employees.vault.manage', { capability: 'employees.vault.manage' }))
  const profile: EmployeeRequest = {
    ...request, kind: 'profile', details: { field: 'passport', expiry_date: '2030-01-01', number: 'A123456' },
    files: [{ key: 'passport', is_pdf: true }], needs_identity: false,
  }
  const { client } = show(profile)
  client.setQueryData(['my-capabilities'], ['portal.manage', 'employees.edit', 'employees.vault.manage'])
  await user.click(await screen.findByRole('button', { name: 'Accept and save' }))
  await waitFor(() => expect(accept).toHaveBeenCalledOnce())
  expect(client.getQueryData(['my-capabilities'])).toEqual(['portal.manage', 'employees.edit'])
  expect(screen.getByText('Huda Kareem')).toBeInTheDocument()
  expect(client.getQueryData(['employee-requests', 'pending', 1])).toBeDefined()
})

it('closes the queue when a staff write is refused for portal.manage', async () => {
  const user = userEvent.setup()
  const accept = vi.spyOn(api, 'acceptEmployeeRequest')
    .mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'Missing capability: portal.manage', { capability: 'portal.manage' }))
  const { client } = show({ ...request, needs_identity: false })
  client.setQueryData(['my-capabilities'], ['portal.manage'])
  await user.click(await screen.findByRole('button', { name: 'Accept and open the form' }))
  await waitFor(() => expect(accept).toHaveBeenCalledOnce())
  await waitFor(() => expect(screen.queryByText('Huda Kareem')).toBeNull())
  expect(client.getQueryData(['my-capabilities'])).toEqual([])
  expect(client.getQueryData(['employee-requests', 'pending', 1])).toBeUndefined()
})

it('keeps an accept pending after Back and does not send a second accept', async () => {
  const user = userEvent.setup()
  let finish!: (row: EmployeeRequest) => void
  const accept = vi.spyOn(api, 'acceptEmployeeRequest').mockReturnValue(
    new Promise<EmployeeRequest>((resolve) => { finish = resolve }),
  )
  const other: EmployeeRequest = { ...request, kind: 'other', details: {}, files: [], needs_identity: false, call_mobile: null }
  show(other)
  await screen.findByText('Huda Kareem')
  await user.click(screen.getByRole('button', { name: 'Mark as done' }))
  await user.click(screen.getByRole('link', { name: 'Huda Kareem' }))
  await screen.findByText('Employee file G9004')
  await user.click(screen.getByRole('link', { name: 'Back to requests' }))
  const button = await screen.findByRole('button', { name: 'Mark as done' })
  expect(button).toBeDisabled()
  await act(async () => { finish({ ...other, status: 'accepted' }) })
  await waitFor(() => expect(accept).toHaveBeenCalledTimes(1))
})

it('keeps a decline pending after Back and does not send a second decline', async () => {
  const user = userEvent.setup()
  let finish!: (row: EmployeeRequest) => void
  const decline = vi.spyOn(api, 'declineEmployeeRequest').mockReturnValue(
    new Promise<EmployeeRequest>((resolve) => { finish = resolve }),
  )
  show(request)
  await screen.findByText('Huda Kareem')
  await user.click(screen.getByRole('button', { name: 'Decline' }))
  await user.type(screen.getByRole('textbox', { name: /Reason/ }), 'Please call back')
  await user.click(screen.getByRole('button', { name: 'Decline' }))
  await user.click(screen.getByRole('link', { name: 'Huda Kareem' }))
  await screen.findByText('Employee file G9004')
  await user.click(screen.getByRole('link', { name: 'Back to requests' }))
  const submit = await screen.findByRole('button', { name: 'Decline' })
  expect(submit).toBeDisabled()
  await act(async () => { finish({ ...request, status: 'declined' }) })
  await waitFor(() => expect(decline).toHaveBeenCalledTimes(1))
})

it('moves an emptied page back to the previous page and keeps the filter', async () => {
  const accepted = {
    ...request, kind: 'loan', status: 'accepted' as const, files: [],
    id: 7, employee_id: 'T0123', employee_name_en: 'Earlier Employee', details: {},
  }
  const { client } = show(request, { entry: '/?status=accepted&page=3' })
  await screen.findByText('Huda Kareem')
  vi.mocked(api.listEmployeeRequests).mockImplementation(async (status, page = 1) => {
    if (status === 'accepted' && page === 3) return { items: [] }
    return { items: [accepted] }
  })
  await act(() => client.invalidateQueries({ queryKey: ['employee-requests', 'accepted', 3], exact: true }))
  expect(await screen.findByText('Earlier Employee')).toBeVisible()
  expect(vi.mocked(api.listEmployeeRequests)).toHaveBeenLastCalledWith('accepted', 2, expect.anything())
  expect(screen.getByRole('button', { name: 'Accepted' })).toHaveAttribute('aria-pressed', 'true')
})
