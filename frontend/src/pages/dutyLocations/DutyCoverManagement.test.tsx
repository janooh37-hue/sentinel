import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SessionUser } from '@/lib/api'
import { AuthContext } from '@/lib/authContext'
import {
  DUTY_COVER_MANAGE_CAP,
  DUTY_COVER_RECEIVE_CAP,
  type DutyCover,
  type DutyCoverEvent,
} from '@/lib/dutyCover'
import ar from '@/locales/ar.json'
import { TemporaryDutyServicePage } from './TemporaryDutyServicePage'

const uiState = vi.hoisted(() => ({ phone: false }))
vi.mock('@/lib/useIsMobile', () => ({ useIsMobile: () => uiState.phone }))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const API = '/api/v1/duty/covers'
const CAPABILITIES = '/api/v1/auth/me/capabilities'
const NOW = Date.parse('2026-12-09T06:30:00Z') // 10:30 Dubai time

const BOOKS_OPEN_CAPS = ['books.view', 'books.servicerecords.General Book', 'books.category.12/1', 'books.writecategory.12/1']
const BOOKS_ISSUE_CAPS = ['documents.generate', 'books.service.General Book']
const FULL_MANAGER_CAPS = [
  DUTY_COVER_MANAGE_CAP,
  DUTY_COVER_RECEIVE_CAP,
  ...BOOKS_OPEN_CAPS,
  ...BOOKS_ISSUE_CAPS,
]

const SESSION: SessionUser = {
  id: 7,
  email: 'manager@example.test',
  employee_id: 'G7001',
  name_en: null,
  name_ar: null,
  position: null,
  department: null,
  photo_url: null,
  role: 'operator',
  scoped_role: null,
  status: 'active',
  is_admin: false,
  is_manager: false,
  has_signature: false,
  idle_lock_seconds: 0,
  lock_layout: '',
}

const CURRENT_OUTGOING: DutyCover = {
  id: 101,
  employee_id: 'GZ101',
  name_en: 'Khalid Nasser',
  name_ar: 'خالد ناصر',
  home_department: 'Security Division',
  home_unit: 'Main Gate',
  home_post: 'Post 2',
  mode: 'partial',
  whole_days: true,
  starts_at: '2026-12-06T03:00:00Z',
  ends_at: '2026-12-14T15:00:00Z',
  requested_end_at: '2026-12-14T20:00:00Z', // 15 Dec 00:00 Dubai (exclusive -> 14 Dec inclusive)
  to_department: 'Northern Sector',
  to_unit: 'North Gate',
  to_post: 'Post 3',
  crew_id: null,
  crew_code: null,
  crew_name_en: null,
  crew_name_ar: null,
  in_home_scope: true,
  in_receiving_scope: false,
  can_manage: true,
  can_issue_letter: false,
  letter_book_id: 412,
  letter_ref: '12/1/0412',
  outcome: null,
  ended_at: null,
}

const CURRENT_INCOMING: DutyCover = {
  ...CURRENT_OUTGOING,
  id: 107,
  employee_id: 'GZ107',
  name_en: 'Haris Bashir',
  name_ar: 'حارث بشير',
  home_department: 'Northern Sector',
  home_unit: 'North Gate',
  home_post: 'Tower B',
  to_department: 'Central Operations',
  to_unit: 'Control Room',
  to_post: 'Dispatch',
  ends_at: '2026-12-10T15:00:00Z',
  requested_end_at: '2026-12-10T20:00:00Z',
  in_home_scope: false,
  in_receiving_scope: true,
  can_manage: false,
  can_issue_letter: false,
  letter_book_id: 421,
  letter_ref: '12/1/0421',
}

const UPCOMING_NO_LETTER: DutyCover = {
  ...CURRENT_OUTGOING,
  id: 109,
  employee_id: 'GZ109',
  name_en: 'Faris Munir',
  name_ar: 'فارس منير',
  starts_at: '2026-12-12T03:00:00Z',
  ends_at: '2026-12-16T15:00:00Z',
  requested_end_at: '2026-12-16T20:00:00Z',
  to_unit: 'Control Room',
  to_post: 'Console 2',
  in_home_scope: true,
  in_receiving_scope: true,
  can_manage: true,
  can_issue_letter: true,
  letter_book_id: null,
  letter_ref: null,
}

const UPCOMING_EXACT_HOURS: DutyCover = {
  ...CURRENT_OUTGOING,
  id: 111,
  employee_id: 'GZ111',
  name_en: 'Omar Riyad',
  name_ar: 'عمر رياض',
  whole_days: false,
  starts_at: '2026-12-15T03:00:00Z', // 07:00 Dubai
  ends_at: '2026-12-15T11:00:00Z', // 15:00 Dubai
  requested_end_at: '2026-12-15T11:00:00Z',
  can_manage: true,
  can_issue_letter: false,
  letter_book_id: null,
  letter_ref: null,
}

const ENDED_FINISHED: DutyCover = {
  ...CURRENT_OUTGOING,
  id: 112,
  employee_id: 'GZ112',
  name_en: 'Hadi Salim',
  name_ar: 'هادي سليم',
  mode: 'replacement',
  crew_id: 17,
  crew_code: 'crew_1',
  crew_name_en: 'First Company',
  crew_name_ar: 'السرية الأولى',
  starts_at: '2026-11-27T03:00:00Z',
  ends_at: '2026-12-02T15:00:00Z',
  requested_end_at: '2026-12-02T20:00:00Z',
  outcome: 'finished',
  ended_at: '2026-12-02T15:00:00Z',
  can_manage: false,
  can_issue_letter: false,
  letter_book_id: 388,
  letter_ref: '12/1/0388',
}

const ENDED_RETURNED: DutyCover = {
  ...CURRENT_OUTGOING,
  id: 115,
  employee_id: 'GZ115',
  name_en: 'Nabil Sami',
  name_ar: 'نبيل سامي',
  starts_at: '2026-12-02T03:00:00Z',
  ends_at: '2026-12-05T09:45:00Z', // 13:45 Dubai actual return
  requested_end_at: '2026-12-08T20:00:00Z',
  outcome: 'returned',
  ended_at: '2026-12-05T09:45:00Z',
  can_manage: false,
  can_issue_letter: false,
  letter_book_id: null,
  letter_ref: null,
}

const SAMPLE_EVENTS: Record<number, DutyCoverEvent[]> = {
  101: [
    {
      kind: 'created',
      occurred_at: '2026-12-05T05:20:00Z',
      effective_at: '2026-12-06T03:00:00Z',
      old_ends_at: null,
      new_ends_at: '2026-12-11T15:00:00Z',
      actor_name: 'Mariam Hilal',
    },
    {
      kind: 'extended',
      occurred_at: '2026-12-08T11:15:00Z',
      effective_at: '2026-12-08T11:15:00Z',
      old_ends_at: '2026-12-11T15:00:00Z',
      new_ends_at: '2026-12-14T15:00:00Z',
      actor_name: 'Rashid Nouri',
    },
  ],
  109: [
    {
      kind: 'created',
      occurred_at: '2026-12-08T08:00:00Z',
      effective_at: '2026-12-12T03:00:00Z',
      old_ends_at: null,
      new_ends_at: '2026-12-16T15:00:00Z',
      actor_name: 'Mariam Hilal',
    },
  ],
  111: [
    {
      kind: 'created',
      occurred_at: '2026-12-09T04:20:00Z',
      effective_at: '2026-12-15T03:00:00Z',
      old_ends_at: null,
      new_ends_at: '2026-12-15T11:00:00Z',
      actor_name: 'Mariam Hilal',
    },
  ],
  112: [
    {
      kind: 'created',
      occurred_at: '2026-11-26T06:20:00Z',
      effective_at: '2026-11-27T03:00:00Z',
      old_ends_at: null,
      new_ends_at: '2026-12-02T15:00:00Z',
      actor_name: 'Mariam Hilal',
    },
    {
      kind: 'finished',
      occurred_at: '2026-12-02T15:00:00Z',
      effective_at: '2026-12-02T15:00:00Z',
      old_ends_at: null,
      new_ends_at: '2026-12-02T15:00:00Z',
      actor_name: null,
    },
  ],
  115: [
    {
      kind: 'created',
      occurred_at: '2026-12-01T08:40:00Z',
      effective_at: '2026-12-02T03:00:00Z',
      old_ends_at: null,
      new_ends_at: '2026-12-08T15:00:00Z',
      actor_name: 'Mariam Hilal',
    },
    {
      kind: 'returned',
      occurred_at: '2026-12-05T09:45:00Z',
      effective_at: '2026-12-05T09:45:00Z',
      old_ends_at: '2026-12-08T15:00:00Z', // 8 Dec 19:00 Dubai
      new_ends_at: '2026-12-05T09:45:00Z',
      actor_name: 'Rashid Nouri',
    },
  ],
}

function LocationProbe(): React.JSX.Element {
  const location = useLocation()
  return <output data-testid="location">{location.pathname}{location.search}</output>
}

function installApi({
  caps = FULL_MANAGER_CAPS,
  open = [CURRENT_OUTGOING, CURRENT_INCOMING, UPCOMING_NO_LETTER, UPCOMING_EXACT_HOURS],
  ended = [ENDED_FINISHED, ENDED_RETURNED],
  eventsStatus = {},
  endedErrorStatus,
}: {
  caps?: string[]
  open?: DutyCover[]
  ended?: DutyCover[]
  eventsStatus?: Record<number, number>
  endedErrorStatus?: number
} = {}) {
  let openRows = [...open]
  let endedRows = [...ended]
  const extendPayloads: Array<{ id: number; ends_at: string }> = []
  const fetchApi = vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
    const path = new URL(url, 'https://sentinel.test')
    if (path.pathname === CAPABILITIES) return Response.json(caps)
    if (path.pathname === '/api/v1/general-book/recipients' || path.pathname === '/api/v1/managers') {
      return Response.json([])
    }
    if (path.pathname === '/api/v1/books/500') return Response.json({ approval_state: 'none', versions: [] })
    if (path.pathname === API && (!init?.method || init.method === 'GET')) {
      if (path.searchParams.get('state') === 'ended') {
        if (endedErrorStatus) {
          return Response.json({ error: { code: 'ERR', message: 'Failed' } }, { status: endedErrorStatus })
        }
        return Response.json(endedRows)
      }
      return Response.json(openRows)
    }
    const eventsMatch = /^\/api\/v1\/duty\/covers\/(\d+)\/events$/.exec(path.pathname)
    if (eventsMatch) {
      const id = Number(eventsMatch[1])
      const forcedStatus = eventsStatus[id]
      if (forcedStatus) {
        return Response.json({ error: { code: 'NOT_FOUND', message: 'Not found' } }, { status: forcedStatus })
      }
      return Response.json(SAMPLE_EVENTS[id] ?? [])
    }
    const actionMatch = /^\/api\/v1\/duty\/covers\/(\d+)\/(return|cancel|letter|extend)$/.exec(path.pathname)
    if (actionMatch) {
      const coverId = Number(actionMatch[1])
      const action = actionMatch[2]
      const target = openRows.find((r) => r.id === coverId)
      if (!target) return new Response(null, { status: 404 })
      if (action === 'letter') {
        openRows = openRows.map((r) =>
          r.id === coverId ? { ...r, letter_book_id: 500, letter_ref: '12/1/0500', can_issue_letter: false } : r,
        )
        return Response.json({ book_id: 500, ref: '12/1/0500', document_id: 1, moved: [] })
      }
      if (action === 'extend') {
        const body: { ends_at: string } = JSON.parse(String(init?.body))
        extendPayloads.push({ id: coverId, ends_at: body.ends_at })
        const updated = { ...target, ends_at: body.ends_at, requested_end_at: body.ends_at }
        openRows = openRows.map((r) => (r.id === coverId ? updated : r))
        return Response.json(updated)
      }
      if (action === 'return' || action === 'cancel') {
        openRows = openRows.filter((r) => r.id !== coverId)
        endedRows = [
          {
            ...target,
            outcome: action === 'return' ? 'returned' : 'cancelled',
            ended_at: new Date(NOW).toISOString(),
            can_manage: false,
            can_issue_letter: false,
          },
          ...endedRows,
        ]
        return Response.json(target)
      }
      return Response.json(target)
    }
    throw new Error(`Unexpected API request: ${init?.method ?? 'GET'} ${url}`)
  })
  vi.stubGlobal('fetch', fetchApi)
  return { fetchApi, extendPayloads }
}

function deferredResponse() {
  let resolve!: (response: Response) => void
  const promise = new Promise<Response>((done) => { resolve = done })
  return { promise, resolve }
}

function renderPage(initialEntry = '/services/temporary-duty-cover', retry = 0) {
  const client = new QueryClient({ defaultOptions: { queries: { retry, retryDelay: 0 } } })
  const page = (user: SessionUser) => (
    <QueryClientProvider client={client}>
      <AuthContext.Provider
        value={{
          user,
          status: 'authed',
          login: async () => user,
          logout: async () => {},
          refetch: async () => {},
          setUser: async () => {},
        }}
      >
        <MemoryRouter initialEntries={[initialEntry]}>
          <TemporaryDutyServicePage />
          <LocationProbe />
        </MemoryRouter>
      </AuthContext.Provider>
    </QueryClientProvider>
  )
  const view = render(page(SESSION))
  return { client, switchAccount: (id: number) => view.rerender(page({ ...SESSION, id })) }
}

beforeEach(async () => {
  uiState.phone = false
  vi.spyOn(Date, 'now').mockReturnValue(NOW)
  i18n.addResourceBundle('ar', 'translation', ar, true, true)
  await i18n.changeLanguage('en')
})

afterEach(async () => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  await i18n.changeLanguage('en')
})

describe('DutyCoverManagement permissions and workflows', () => {
  it('hides previous rows on account switch, including a failed refresh and a return to the original account', async () => {
    const { fetchApi } = installApi()
    const { client, switchAccount } = renderPage()
    const previous = /Khalid Nasser, GZ101/
    await screen.findByRole('button', { name: previous })
    const pending = deferredResponse()
    fetchApi.mockReturnValueOnce(pending.promise)
    client.setQueryData(['my-capabilities'], [DUTY_COVER_RECEIVE_CAP])
    switchAccount(8)
    expect(screen.queryByRole('button', { name: previous })).not.toBeInTheDocument()
    pending.resolve(new Response(null, { status: 503 }))
    await screen.findByRole('alert')
    expect(screen.queryByText('Khalid Nasser')).not.toBeInTheDocument()
    fetchApi.mockResolvedValueOnce(Response.json([CURRENT_INCOMING]))
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByRole('button', { name: /Haris Bashir, GZ107/ })
    const returning = deferredResponse()
    fetchApi.mockReturnValueOnce(returning.promise)
    switchAccount(SESSION.id)
    expect(screen.queryByRole('button', { name: previous })).not.toBeInTheDocument()
    expect(screen.queryByText('Haris Bashir')).not.toBeInTheDocument()
    returning.resolve(Response.json([CURRENT_OUTGOING]))
    expect(await screen.findByRole('button', { name: previous })).toBeVisible()
  })

  it('withholds event authors until the new account can read the cover history', async () => {
    const { fetchApi } = installApi()
    const { switchAccount } = renderPage('/services/temporary-duty-cover?tab=current&cover=101')
    await screen.findByText(/Rashid Nouri/)
    const history = deferredResponse()
    const serve = fetchApi.getMockImplementation()!
    fetchApi.mockImplementation((url, init) => url.endsWith('/events') ? history.promise : serve(url, init))
    switchAccount(8)
    await waitFor(() => expect(fetchApi.mock.calls.filter(([url]) => url.endsWith('/events'))).toHaveLength(2))
    expect(screen.queryByText(/Rashid Nouri/)).not.toBeInTheDocument()
    history.resolve(new Response(null, { status: 404 }))
    await waitFor(() => expect(screen.getByTestId('location')).not.toHaveTextContent('cover=101'))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('keeps an edited extension through a failed refresh and retry, then closes on scope loss', async () => {
    const { fetchApi } = installApi()
    const { client } = renderPage('/services/temporary-duty-cover?tab=current&cover=101', 1)
    const user = userEvent.setup()
    const detail = await screen.findByRole('dialog')
    await user.click(within(detail).getByRole('button', { name: 'Extend cover' }))
    const input = () => screen.getByLabelText('New last day (included)')
    fireEvent.change(input(), { target: { value: '2026-12-16' } })
    const save = () => screen.getByRole('button', { name: 'Extend cover' })
    expect(save()).toBeEnabled()
    const retry = deferredResponse()
    const serve = fetchApi.getMockImplementation()!
    const pendingRetry = vi.fn(() => retry.promise)
    fetchApi.mockResolvedValueOnce(new Response(null, { status: 503 })).mockImplementation(pendingRetry)
    const refresh = client.refetchQueries({ queryKey: ['duty-covers', 'rows'] })
    await waitFor(() => expect(pendingRetry).toHaveBeenCalledOnce())
    expect(save()).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(save()).toBeDisabled()
    expect(pendingRetry).toHaveBeenCalledOnce()
    expect(input()).toHaveValue('2026-12-16')
    fetchApi.mockImplementation(serve)
    await act(async () => {
      retry.resolve(new Response(null, { status: 503 }))
      await refresh
    })
    await screen.findAllByRole('alert', { hidden: true })
    expect(input()).toHaveValue('2026-12-16')
    expect(save()).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(save()).toBeEnabled())
    expect(input()).toHaveValue('2026-12-16')
    fetchApi.mockImplementation(async () => new Response(null, { status: 403 }))
    await act(async () => { await client.refetchQueries({ queryKey: ['duty-covers', 'rows'] }) })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.queryByText('Khalid Nasser')).not.toBeInTheDocument()
  })

  it('does not restore a cached row when the initial scoped read fails after remount', async () => {
    const { fetchApi } = installApi()
    const { switchAccount } = renderPage()
    await screen.findByRole('button', { name: /Khalid Nasser, GZ101/ })
    switchAccount(8)
    fetchApi.mockResolvedValueOnce(new Response(null, { status: 503 }))
    switchAccount(SESSION.id)
    await screen.findByRole('alert')
    expect(screen.queryByText('Khalid Nasser')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /actions for Khalid/ })).not.toBeInTheDocument()
  })

  it.each([401, 403])('evicts protected rows and closes the detail sheet on a %i refresh', async (status) => {
    const { fetchApi } = installApi()
    const { client } = renderPage('/services/temporary-duty-cover?tab=current&cover=101')
    await screen.findByText(/Rashid Nouri/)
    fetchApi.mockImplementation(async () => new Response(null, { status }))
    await act(async () => { await client.refetchQueries({ queryKey: ['duty-covers'] }) })
    await screen.findByRole('alert')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByText('Khalid Nasser')).not.toBeInTheDocument()
    expect(JSON.stringify(client.getQueriesData({ queryKey: ['duty-covers'] }))).not.toMatch(/Rashid Nouri|Khalid Nasser/)
  })

  it('enforces view-only permissions: direction filter visible, no Assign, no row menu, no Letter column without books caps, and ?view=new falls back to list', async () => {
    installApi({ caps: [DUTY_COVER_RECEIVE_CAP] })
    renderPage('/services/temporary-duty-cover?view=new')

    expect(await screen.findByRole('button', { name: /Khalid Nasser, GZ101/ })).toBeVisible()
    expect(screen.getByRole('button', { name: /Haris Bashir, GZ107/ })).toBeVisible()
    expect(screen.getByRole('group', { name: 'Direction' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Assign cover' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Cover actions/ })).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Letter')).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Open cover letter/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('form')).not.toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('?tab=current'))
  })

  it('enforces manage-only permissions: hides direction filter and incoming-only covers while keeping Assign and actions', async () => {
    installApi({ caps: [DUTY_COVER_MANAGE_CAP] })
    renderPage()

    expect(await screen.findByRole('button', { name: /Khalid Nasser, GZ101/ })).toBeVisible()
    expect(screen.queryByRole('button', { name: /Haris Bashir, GZ107/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Direction' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Assign cover' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Cover actions for Khalid Nasser' })).toBeVisible()
  })

  it('names the female staff unit in the list', async () => {
    const unit = 'العنصر النسائي'
    installApi({ open: [{ ...CURRENT_OUTGOING, home_unit: unit, to_unit: unit }] })
    renderPage()
    // Home and assignment, in the desktop columns and on the phone line.
    expect(await screen.findAllByText('Female Staff')).toHaveLength(4)
    expect(screen.queryByText(unit)).not.toBeInTheDocument()
  })

  it('fetches Ended covers only when Ended tab is opened and displays localized crew names across surfaces', async () => {
    const { fetchApi } = installApi()
    const user = userEvent.setup()
    renderPage()

    expect(await screen.findByRole('button', { name: /Khalid Nasser, GZ101/ })).toBeVisible()
    expect(fetchApi.mock.calls.some(([url]) => String(url).includes('state=ended'))).toBe(false)

    await user.click(screen.getByRole('tab', { name: 'Ended' }))
    const hadiRow = await screen.findByRole('button', { name: /Hadi Salim, GZ112/ })
    expect(hadiRow).toBeVisible()
    expect(hadiRow).toHaveAccessibleDescription(/First Company/)
    expect(hadiRow).not.toHaveAccessibleDescription(/crew_1/)
    expect(screen.queryByText('crew_1')).not.toBeInTheDocument()
    expect(fetchApi.mock.calls.some(([url]) => String(url).includes('state=ended'))).toBe(true)
    expect(screen.getByText('Last 90 days')).toBeVisible()
    expect(screen.getByText('Older covers are in each employee’s activity history.')).toBeVisible()

    // Open detail sheet and confirm localized crew name and department
    await user.click(hadiRow)
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/First Company/)).toBeVisible()
    expect(within(dialog).getByText(/Security Division/)).toBeVisible()
    expect(within(dialog).getByText(/Northern Sector/)).toBeVisible()
  })

  it('renders whole-day and exact-hours Extend dialogs matching mockup (24h parsing, disabled until later)', async () => {
    const { extendPayloads } = installApi()
    const user = userEvent.setup()
    renderPage('/services/temporary-duty-cover?tab=current&cover=101')

    // Whole-day extend
    const detail = await screen.findByRole('dialog')
    await user.click(within(detail).getByRole('button', { name: 'Extend cover' }))
    const wholeDialog = screen.getAllByRole('dialog').at(-1)!
    expect(within(wholeDialog).getByText(/GZ101/)).toBeVisible()
    expect(within(wholeDialog).getByText(/If the shift runs overnight, it ends the next day/)).toBeVisible()
    const newLastDay = within(wholeDialog).getByLabelText('New last day (included)')
    expect(newLastDay).toHaveValue('2026-12-15')
    expect(within(wholeDialog).getByText('Selected date: 15 Dec 2026')).toBeVisible()
    const submitWhole = within(wholeDialog).getByRole('button', { name: 'Extend cover' })
    expect(submitWhole).toBeEnabled()

    // Moving back to current inclusive last day (2026-12-14) disables submit
    fireEvent.change(newLastDay, { target: { value: '2026-12-14' } })
    expect(submitWhole).toBeDisabled()
    expect(within(wholeDialog).getByRole('alert')).toHaveTextContent('Enter an end later than the current end.')

    // Valid later date submits exclusive midnight
    fireEvent.change(newLastDay, { target: { value: '2026-12-16' } })
    expect(submitWhole).toBeEnabled()
    await user.click(submitWhole)
    await waitFor(() => expect(extendPayloads).toHaveLength(1))
    expect(extendPayloads[0]).toEqual({ id: 101, ends_at: '2026-12-17T00:00:00+04:00' })
    cleanup()

    // Exact-hours extend
    renderPage('/services/temporary-duty-cover?tab=upcoming&cover=111')
    const exactDetail = await screen.findByRole('dialog')
    await user.click(within(exactDetail).getByRole('button', { name: 'Extend cover' }))
    const exactDialog = screen.getAllByRole('dialog').at(-1)!
    expect(within(exactDialog).getByText(/GZ111/)).toBeVisible()
    expect(within(exactDialog).getByText('Choose the new end date and time.')).toBeVisible()
    const timeInput = within(exactDialog).getByLabelText('End time (24-hour)')
    expect(timeInput).toHaveAttribute('type', 'text')
    expect(timeInput).toHaveAttribute('inputmode', 'numeric')
    expect(timeInput).toHaveValue('15:01')
    const submitExact = within(exactDialog).getByRole('button', { name: 'Extend cover' })
    expect(submitExact).toBeEnabled()

    // Earlier or same time disables submit
    fireEvent.change(timeInput, { target: { value: '15:00' } })
    expect(submitExact).toBeDisabled()

    // Invalid time disables submit and shows invalidTime copy
    fireEvent.change(timeInput, { target: { value: '25:99' } })
    expect(submitExact).toBeDisabled()
    expect(within(exactDialog).getByRole('alert')).toHaveTextContent(/17:00/)

    // Arabic digits HHMM normalize to 24h HH:MM
    fireEvent.change(timeInput, { target: { value: '١٨٣٠' } })
    expect(timeInput).toHaveValue('18:30')
    expect(submitExact).toBeEnabled()
    await user.click(submitExact)
    await waitFor(() => expect(extendPayloads).toHaveLength(2))
    expect(extendPayloads[1]).toEqual({ id: 111, ends_at: '2026-12-15T18:30:00+04:00' })
  })

  it('clears unresolvable ?cover and history 404 deep links while keeping ?cover on transient errors', async () => {
    installApi()
    renderPage('/services/temporary-duty-cover?tab=current&cover=999')
    expect(await screen.findByRole('button', { name: /Khalid Nasser, GZ101/ })).toBeVisible()
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/services/temporary-duty-cover?tab=current'))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    cleanup()

    // Authoritative 404 from /events closes sheet and clears ?cover
    installApi({ eventsStatus: { 101: 404 } })
    renderPage('/services/temporary-duty-cover?tab=current&cover=101')
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/services/temporary-duty-cover?tab=current'))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    cleanup()

    // Transient 500 on ended list preserves ?cover=999
    installApi({ endedErrorStatus: 500 })
    renderPage('/services/temporary-duty-cover?tab=current&cover=999')
    expect(await screen.findByRole('button', { name: /Khalid Nasser, GZ101/ })).toBeVisible()
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('cover=999'))
  })

  it('shows Scheduled end for returned covers only from the returned history event', async () => {
    installApi()
    renderPage('/services/temporary-duty-cover?tab=ended&cover=115')
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText('Scheduled end')).toBeVisible()
    expect(within(dialog).getByText('Actual end')).toBeVisible()
    cleanup()

    // When events fail transiently, Scheduled end is omitted (never falls back to requested_end_at)
    installApi({ eventsStatus: { 115: 500 } })
    renderPage('/services/temporary-duty-cover?tab=ended&cover=115')
    const dialogNoEvents = await screen.findByRole('dialog')
    expect(await within(dialogNoEvents).findByRole('alert')).toHaveTextContent('Could not load cover history.')
    expect(within(dialogNoEvents).queryByText('Scheduled end')).not.toBeInTheDocument()
    expect(within(dialogNoEvents).getByText('Actual end')).toBeVisible()
  })

  it('persists letter filter across tabs, clears only search on Esc, and focuses chip from Show employees on this letter', async () => {
    installApi()
    const user = userEvent.setup()
    renderPage()

    expect(await screen.findByRole('button', { name: /Khalid Nasser, GZ101/ })).toBeVisible()
    await user.click(screen.getByRole('button', { name: /Khalid Nasser, GZ101/ }))
    const detail = await screen.findByRole('dialog')
    await user.click(within(detail).getByRole('button', { name: 'Show employees on this letter' }))

    const chip = await screen.findByRole('button', { name: 'Remove letter filter' })
    expect(chip).toHaveTextContent('Letter: 12/1/0412')
    await waitFor(() => expect(chip).toHaveFocus())
    expect(screen.queryByRole('button', { name: /Haris Bashir, GZ107/ })).not.toBeInTheDocument()

    const searchBox = screen.getByRole('searchbox')
    await user.type(searchBox, 'zzz')
    expect(screen.getByText('No temporary covers match these filters.')).toBeVisible()
    await user.keyboard('{Escape}')
    expect(searchBox).toHaveValue('')
    expect(screen.getByRole('button', { name: 'Remove letter filter' })).toBeVisible()

    await user.click(screen.getByRole('tab', { name: /Upcoming/ }))
    expect(screen.getByRole('option', { name: '12/1/0412 (not in this view)' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Clear filters' }))
    expect(await screen.findByRole('button', { name: /Faris Munir, GZ109/ })).toBeVisible()
    expect(screen.getByRole('tab', { name: /Upcoming/, selected: true })).toBeVisible()
  })

  it('uses localized Filters (count) accessible name on phone and opens phone action sheet to issue a letter', async () => {
    uiState.phone = true
    localStorage.setItem('gssg.dutyCover.letterDefaults', JSON.stringify({ cc: ['Other account'] }))
    const { fetchApi } = installApi()
    const user = userEvent.setup()
    renderPage('/services/temporary-duty-cover?tab=upcoming')

    const filtersBtn = await screen.findByRole('button', { name: 'Filters' })
    await user.click(filtersBtn)
    const filterDialog = await screen.findByRole('dialog')
    await user.click(within(filterDialog).getByRole('button', { name: 'Sent from my units' }))
    await user.click(within(filterDialog).getByRole('button', { name: 'Done' }))
    expect(screen.getByRole('button', { name: 'Filters (1)' })).toBeVisible()

    const actionsBtn = screen.getByRole('button', { name: 'Cover actions for Faris Munir' })
    await user.click(actionsBtn)
    const sheet = await screen.findByRole('dialog')
    await user.click(within(sheet).getByRole('button', { name: 'Issue General Book letter' }))

    const confirm = screen.getAllByRole('dialog').at(-1)!
    await user.click(within(confirm).getByRole('button', { name: 'Issue General Book letter' }))
    expect(await screen.findByText(/Reference.*12\/1\/0500/)).toBeVisible()
    expect(screen.getByRole('link', { name: 'Open cover letter 12/1/0500' })).toHaveAttribute('href', '/books/500')
    const issued = fetchApi.mock.calls.find(([url]) => String(url).endsWith('/letter'))
    expect(JSON.parse(String(issued?.[1]?.body))).toEqual({ recipient_id: null, manager_id: null, cc: null })
  })

  it('shows the actual return day and time for returned whole-day covers in the row and accessible description', async () => {
    installApi()
    renderPage('/services/temporary-duty-cover?tab=ended')
    const rowButton = await screen.findByRole('button', { name: /Nabil Sami, GZ115/ })

    expect(rowButton).toHaveAccessibleDescription(/Period: 2 Dec – 5 Dec at 13:45/)
    expect(rowButton).not.toHaveAccessibleDescription(/8 Dec/)
    const row = rowButton.closest('li')!
    const clone = row.cloneNode(true) as HTMLElement
    clone.querySelectorAll('[hidden]').forEach((node) => node.remove())
    const visible = (clone.textContent ?? '').replace(/\s+/g, ' ').trim()
    expect(visible).toContain('2 Dec – 5 Dec at 13:45')
    expect(visible).not.toContain('8 Dec')
    expect(visible).toContain('Ended 5 Dec')
  })
})
