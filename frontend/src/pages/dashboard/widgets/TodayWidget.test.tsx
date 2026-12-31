import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createMemoryRouter, MemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { api, ApiError, type ReminderRead, type TodayRead } from '@/lib/api'
import type * as Auth from '@/lib/authContext'
import { createQueryCache } from '@/lib/deviceCache'
import i18n from '@/lib/i18n'
import { siteToday } from '@/components/employees/useAttendanceAttention'
import { TodayWidget } from './TodayWidget'
import { TodayPage } from '@/pages/today/TodayPage'

vi.mock('@/lib/authContext', async (load) => ({
  ...await load<typeof Auth>(),
  useAuth: () => ({ status: 'authed', user: { id: 1 } }),
}))

afterEach(() => vi.useRealTimers())

const day = (offset: number) => {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() + offset)
  return siteToday(d)
}
const show = (data: TodayRead) => {
  vi.spyOn(api, 'getToday').mockResolvedValue(data)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(['my-capabilities'], ['app.access', 'books.approve', 'documents.scan'])
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <TodayWidget tier="list" rows={6} />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}
const reminder = (id: number, text: string, date: string) => ({
  id, text, due_date: date, effective_date: date, created_at: `${date}T08:00:00Z`,
})

beforeEach(async () => {
  vi.restoreAllMocks()
  await i18n.changeLanguage('en')
})

it('lists the most urgent first, links to the work and leaves out what is far away', async () => {
  show({
    sources: [
      { key: 'sign', ok: true, items: [{ id: 'sign:pending', kind: 'sign', title: '', link: '/books/approvals', sort_date: day(0), count: 3 }] },
    ],
    reminders: [reminder(1, 'Call the clinic', day(-1)), reminder(2, 'Next month', day(30))],
  })
  const links = (await screen.findAllByRole('listitem')).map((row) => row.querySelector('a')!)
  expect(links.map((a) => a.getAttribute('href'))).toEqual(['/today', '/books/approvals'])
  expect(links[0]).toHaveTextContent(/Call the clinic.*Late/)
  expect(screen.queryByText('Next month')).not.toBeInTheDocument()
})

it('says when one source failed instead of looking finished', async () => {
  show({ sources: [{ key: 'scans', ok: false, items: [] }], reminders: [] })
  expect(await screen.findByRole('alert')).toBeInTheDocument()
})

const work: TodayRead = {
  sources: [],
  reminders: [
    { ...reminder(1, 'Call clinic', '2027-01-07'), link_kind: 'employee', link_id: 'G1' },
    { ...reminder(2, 'Read paper', '2026-12-30'), link_kind: 'book', link_id: '42' },
  ],
}

function visit(path = '/today') {
  const client = new QueryClient({ queryCache: createQueryCache(), defaultOptions: { queries: { retry: false } } })
  client.setQueryData(['my-capabilities'], ['app.access', 'employees.view', 'books.ledger'])
  const router = createMemoryRouter([
    { path: '/today', element: <TodayPage /> },
    { path: '/', element: <TodayWidget tier="list" rows={6} /> },
    { path: '/employees/:id', element: <div>Profile</div> },
  ], { initialEntries: [path] })
  render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>)
  return { client, router }
}

it('uses the site day for the default date on Today', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-30T21:00:00Z'))
  vi.spyOn(api, 'getToday').mockResolvedValue(work)
  visit()
  expect(await screen.findByLabelText('Due')).toHaveValue('2026-12-31')
})

it('starts the next reminder on the current site day after a midnight save', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-30T19:59:00Z'))
  vi.spyOn(api, 'getToday').mockResolvedValue(work)
  vi.spyOn(api, 'createReminder').mockResolvedValue(reminder(3, 'Call', '2026-12-31'))
  visit()
  const input = await screen.findByPlaceholderText('Remind me to…')
  vi.setSystemTime(new Date('2026-12-30T20:01:00Z'))
  fireEvent.change(screen.getByLabelText('Due'), { target: { value: '2026-12-31' } })
  fireEvent.change(input, { target: { value: 'Call' } })
  fireEvent.click(screen.getByRole('button', { name: 'Add' }))
  await waitFor(() => expect(input).toHaveValue(''))
  expect(screen.getByLabelText('Due')).toHaveValue('2026-12-31')
  fireEvent.click(screen.getByText('Open person'))
  expect(await screen.findByText('Profile')).toBeVisible()
})

it('includes the seventh day and labels late work on Home at site midnight', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-30T21:00:00Z'))
  show(work)
  expect(await screen.findByText('Call clinic')).toBeVisible()
  expect(screen.getByText('Read paper').closest('li')).toHaveTextContent('Late')
})

it.each(['/', '/today'])('does not revive refused work from %s after a failed Home retry', async (path) => {
  const read = vi.spyOn(api, 'getToday').mockResolvedValue({
    sources: [], reminders: [reminder(2, 'Read paper', day(0))],
  })
  const { client, router } = visit(path)
  expect(await screen.findByText('Read paper')).toBeVisible()
  read.mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'Denied'))
  await act(() => client.invalidateQueries({ queryKey: ['today'] }))
  await waitFor(() => expect(screen.queryByText('Read paper')).not.toBeInTheDocument())
  read.mockRejectedValue(new ApiError(503, 'BUSY', 'Busy'))
  if (path === '/') await act(() => client.invalidateQueries({ queryKey: ['today'] }))
  else await act(() => router.navigate('/'))
  await waitFor(() => expect(read).toHaveBeenCalledTimes(3))
  expect(screen.queryByText('Read paper')).not.toBeInTheDocument()
  expect(client.getQueryData(['today'])).toBeUndefined()
})

it('protects an unsaved reminder when opening work, including after a failed refresh', async () => {
  const read = vi.spyOn(api, 'getToday').mockResolvedValue(work)
  const { client, router } = visit()
  await screen.findByText('Call clinic')
  fireEvent.change(screen.getByPlaceholderText('Remind me to…'), { target: { value: 'Call tomorrow' } })
  fireEvent.change(screen.getByLabelText('Due'), { target: { value: '2027-02-01' } })
  read.mockRejectedValueOnce(new ApiError(503, 'BUSY', 'Busy'))
  await act(() => client.invalidateQueries({ queryKey: ['today'] }))
  expect(screen.getByDisplayValue('Call tomorrow')).toBeVisible()
  await act(() => client.invalidateQueries({ queryKey: ['today'] }))
  fireEvent.click(await screen.findByText('Open person'))
  expect(await screen.findByRole('dialog')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  expect(screen.getByLabelText('Due')).toHaveValue('2027-02-01')
  expect(screen.getByDisplayValue('Call tomorrow')).toBeVisible()
  fireEvent.click(screen.getByText('Open person'))
  fireEvent.click(await screen.findByRole('button', { name: 'Discard' }))
  expect(await screen.findByText('Profile')).toBeVisible()
  await act(() => router.navigate(-1))
  expect(await screen.findByPlaceholderText('Remind me to…')).toHaveValue('')
})

it('focuses the reminder again without losing text on a repeat Add reminder action', async () => {
  vi.spyOn(api, 'getToday').mockResolvedValue(work)
  const { router } = visit('/today?new=1')
  const input = await screen.findByPlaceholderText('Remind me to…')
  expect(input).toHaveFocus()
  fireEvent.change(input, { target: { value: 'Call tomorrow' } })
  screen.getByLabelText('Due').focus()
  await act(() => router.navigate('/today?new=1'))
  expect(screen.getByDisplayValue('Call tomorrow')).toHaveFocus()

  // An explicit anchor such as Skip to content takes precedence over the old action.
  input.blur()
  await act(() => router.navigate('/today?new=1#main-content'))
  expect(input).not.toHaveFocus()
})

it('keeps the guard active after choosing Today again', async () => {
  vi.spyOn(api, 'getToday').mockResolvedValue(work)
  const { router } = visit()
  fireEvent.change(await screen.findByPlaceholderText('Remind me to…'), { target: { value: 'Check' } })
  await act(() => router.navigate('/today'))
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(screen.getByDisplayValue('Check')).toBeVisible()
  fireEvent.click(screen.getByText('Open person'))
  expect(await screen.findByRole('dialog')).toBeVisible()
})

it.each(['/', '/today'])('hides revoked sources on %s even during a failed refresh', async path => {
  const read = vi.spyOn(api, 'getToday').mockResolvedValue({
    sources: [{ key: 'tasks', ok: true, items: [
      { id: 'task:1', title: 'Payroll', kind: 'task', link: '/ledger', sort_date: day(0) },
    ] }],
    reminders: [reminder(1, 'Mine', day(0))],
  })
  const { client } = visit(path)
  expect(await screen.findByText('Payroll')).toBeVisible()
  read.mockRejectedValue(new ApiError(503, 'BUSY', 'Busy'))
  await act(() => client.invalidateQueries({ queryKey: ['today'] }))
  await act(async () => { client.setQueryData(['my-capabilities'], ['app.access']) })
  await waitFor(() => expect(screen.queryByText('Payroll')).not.toBeInTheDocument())
  expect(screen.getByText('Mine')).toBeVisible()
})

it('removes a stale row on a missing reminder response without clearing a new draft', async () => {
  vi.spyOn(api, 'getToday').mockResolvedValueOnce(work).mockResolvedValue({ sources: [], reminders: [] })
  vi.spyOn(api, 'patchReminder').mockRejectedValue(new ApiError(404, 'REMINDER_NOT_FOUND', 'Gone'))
  visit()
  fireEvent.change(await screen.findByPlaceholderText('Remind me to…'), { target: { value: 'Next call' } })
  fireEvent.click(screen.getAllByRole('button', { name: 'Done' })[0])
  await waitFor(() => expect(screen.queryByText('Call clinic')).not.toBeInTheDocument())
  expect(screen.getByDisplayValue('Next call')).toBeVisible()
})

it('keeps newer edits after a delayed create succeeds', async () => {
  vi.spyOn(api, 'getToday').mockResolvedValue(work)
  let resolve!: (reminder: ReminderRead) => void
  const create = vi.spyOn(api, 'createReminder').mockReturnValue(new Promise<ReminderRead>(done => { resolve = done }))
  visit()
  const input = await screen.findByPlaceholderText('Remind me to…')
  fireEvent.change(input, { target: { value: 'Call supplier' } })
  fireEvent.click(screen.getByRole('button', { name: 'Add' }))
  await waitFor(() => expect(create).toHaveBeenCalledOnce())
  fireEvent.change(input, { target: { value: 'Check passport' } })
  await act(async () => resolve(reminder(3, 'Call supplier', day(0))))
  await screen.findByRole('button', { name: 'Add' })
  expect(screen.getByPlaceholderText('Remind me to…')).toHaveValue('Check passport')
})

it('drops linked actions when the viewing rights end', async () => {
  vi.spyOn(api, 'getToday').mockResolvedValue(work)
  const { client } = visit()
  await screen.findByText('Open person')
  expect(screen.getByText('Open record')).toBeVisible()
  await act(async () => { client.setQueryData(['my-capabilities'], ['app.access']) })
  await waitFor(() => expect(screen.queryByText('Open person')).not.toBeInTheDocument())
  expect(screen.queryByText('Open record')).not.toBeInTheDocument()
  expect(screen.getByText('Call clinic')).toBeVisible()
})

it.each(['capability loss', 'refusal'])('drops protected search results on %s', async (reason) => {
  vi.spyOn(api, 'getToday').mockResolvedValue(work)
  vi.spyOn(api, 'lookupEmployees').mockResolvedValue({
    items: [{ id: 'G1', name_en: 'Ali', name_ar: null, status: 'Active', site: 'al_wathba_1' }],
    total: 1, limit: 6, offset: 0,
  })
  const { client } = visit()
  fireEvent.change(await screen.findByLabelText('Link to'), { target: { value: 'employee' } })
  fireEvent.change(screen.getByPlaceholderText('Search people'), { target: { value: 'Ali' } })
  expect(await screen.findByText('Ali')).toBeVisible()
  if (reason === 'refusal') {
    vi.mocked(api.lookupEmployees).mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'Denied'))
    await act(() => client.invalidateQueries({ queryKey: ['today-link-people'] }))
  } else {
    await act(async () => { client.setQueryData(['my-capabilities'], ['app.access']) })
  }
  await waitFor(() => expect(screen.queryByText('Ali')).not.toBeInTheDocument())
  expect(screen.queryByPlaceholderText('Search people')).not.toBeInTheDocument()
  expect(screen.getByLabelText('Link to')).toHaveValue('none')
})
