import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { toast } from '@/lib/toast'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trainingApi, type TrainingCourse } from '@/lib/training'
import * as capabilities from '@/lib/useCapabilities'

import { CoursePage } from './CoursePage'
import { CertificateDialog, MissedDaysDialog } from './EnrolmentDialogs'
import { courseState } from './trainingFormat'

const person = {
  id: 11, employee_id: 'G100', name_en: 'Hamad Saif', name_ar: null, missed_days: [], missed_all: false,
  returned_on: null, has_certificate: false, certificate_name: null, certificate_version: null, certificate_expires_on: null, waiting: true, passed: false,
}
const course: TrainingCourse = {
  id: 4, kind: 'weapons', name: 'Weapons workshop', start_date: '2026-01-03', end_date: '2026-01-05', certificate_expected: true,
  enrolments: [person],
}

let client: QueryClient
function show(granted: string[], data = course, path = '/training/4') {
  vi.spyOn(capabilities, 'useCapabilities').mockReturnValue({
    has: (id: string) => granted.includes(id), isLoading: false,
  } as unknown as ReturnType<typeof capabilities.useCapabilities>)
  client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  client.setQueryData(['training', 'course', 4], data)
  const router = createMemoryRouter(
    [{ path: '/training', element: <p>List</p> }, { path: '/training/:id', element: <CoursePage /> }],
    { initialEntries: ['/training', path] },
  )
  render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>)
  return router
}

function renderDialog(dialog: React.JSX.Element): void {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={createMemoryRouter([{ path: '/', element: dialog }])} />
    </QueryClientProvider>,
  )
}

afterEach(() => vi.restoreAllMocks())

describe('CoursePage', () => {
  it('gives a viewer the facts and no control', () => {
    show(['training.view'])
    expect(screen.getByText('Hamad Saif')).toBeVisible()
    expect(screen.getByText('Waiting for certificate')).toBeVisible()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('points an Armory editor there only after a weapons pass', () => {
    show(['training.view', 'armory.edit'], { ...course, enrolments: [{ ...person, passed: true }] })
    expect(screen.getByRole('link', { name: 'Record in Armory' })).toHaveAttribute('href', '/holdings/armory?tab=guards&guard=G100')
  })

  it('shows both a missed day and an early return', () => {
    show(['training.view'], { ...course, enrolments: [{ ...person, missed_days: ['2026-01-03'], returned_on: '2026-01-05' }] })
    expect(screen.getByText(/^Missed .*3 Jan/)).toBeVisible()
    expect(screen.getByText(/^Back at work .*5 Jan/)).toBeVisible()
  })

  it('reports each failed action even when a later one succeeds', async () => {
    let fail: (reason: Error) => void = () => {}
    vi.spyOn(trainingApi, 'updateEnrolment')
      .mockReturnValueOnce(new Promise((_, reject) => { fail = reject }))
      .mockResolvedValueOnce(course)
    const failed = vi.spyOn(toast, 'error')
    show(['training.view', 'training.manage'], { ...course, enrolments: [person, { ...person, id: 12, employee_id: 'G200', name_en: 'Ali Obaid' }] })
    for (const name of ['Hamad Saif', 'Ali Obaid']) {
      await userEvent.click(screen.getByRole('button', { name: new RegExp(name) }))
      await userEvent.click(await screen.findByRole('menuitem', { name: 'Mark as passed' }))
    }
    await act(async () => fail(new Error('offline')))
    await waitFor(() => expect(failed).toHaveBeenCalledTimes(1))
  })

  it('reads the course again after a save fails', async () => {
    vi.spyOn(trainingApi, 'updateEnrolment').mockRejectedValue(new Error('connection lost'))
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ ...course, enrolments: [{ ...person, passed: true }] }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    show(['training.view', 'training.manage'])
    await userEvent.click(screen.getByRole('button', { name: /Hamad Saif/ }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Mark as passed' }))
    expect(await screen.findByText('Passed')).toBeVisible()
  })

  it('hides cached people once access is refused', async () => {
    show(['training.view'])
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ error: { code: 'FORBIDDEN', message: 'no' } }), { status: 403 }))
    await act(() => client.refetchQueries())
    await waitFor(() => expect(screen.queryByText('Hamad Saif')).toBeNull())
  })

  it('keeps an open dialog in history, so Back closes it and stays on the course', async () => {
    const router = show(['training.view', 'training.manage'])
    await userEvent.click(screen.getByRole('button', { name: 'Add employees' }))
    expect(await screen.findByRole('dialog', { name: 'Add employees' })).toBeVisible()
    await act(() => router.navigate(-1))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByRole('heading', { name: 'Weapons workshop' })).toBeVisible()
  })

  it('names people without a link for a reader who cannot open employee files', () => {
    show(['training.view'])
    expect(screen.queryByRole('link', { name: 'Hamad Saif' })).toBeNull()
  })

  it('ignores a management dialog in the URL for a viewer', () => {
    show(['training.view'], course, '/training/4?action=missed&person=11')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps the form while a save runs instead of offering to discard it', async () => {
    let finish = (): void => {}
    vi.spyOn(trainingApi, 'update').mockReturnValue(new Promise((resolve) => { finish = () => resolve(course) }))
    const router = show(['training.view', 'training.manage'])
    await act(() => router.navigate('/training/4?action=edit', { state: { overlay: true } }))
    const dialog = within(await screen.findByRole('dialog'))
    fireEvent.click(dialog.getByRole('radio', { name: 'New guard course' }))
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await act(() => router.navigate(-1))
    expect(screen.queryByRole('button', { name: 'Discard' })).toBeNull()
    expect(screen.getByRole('dialog')).toBeVisible()
    await act(async () => finish())
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(router.state.location.pathname + router.state.location.search).toBe('/training/4')
  })

  it('renames a course that still has the suggested name when its type changes', async () => {
    const update = vi.spyOn(trainingApi, 'update').mockResolvedValue(course)
    show(['training.view', 'training.manage'], { ...course, name: 'دورة أسلحة' }, '/training/4?action=edit')
    const dialog = within(await screen.findByRole('dialog'))
    fireEvent.click(dialog.getByRole('radio', { name: 'New guard course' }))
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(update).toHaveBeenCalledWith(4, expect.objectContaining({ kind: 'new_guard', name: 'New guard course' })))
  })

  it('undoes missed days in one step', async () => {
    const set = vi.spyOn(trainingApi, 'setMissedDays').mockResolvedValue(course)
    show(['training.view', 'training.manage'], { ...course, enrolments: [{ ...person, missed_days: ['2026-01-04'] }] })
    await userEvent.click(screen.getByRole('button', { name: 'Actions for Hamad Saif' }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Attended after all' }))
    await waitFor(() => expect(set).toHaveBeenCalledWith(11, []))
  })
})

it('does not give a new certificate the old expiry date', () => {
  renderDialog(<CertificateDialog row={{ ...person, has_certificate: true, certificate_expires_on: '2026-02-01' }} onClose={() => {}} />)
  expect(screen.getByLabelText(/expir/i)).toHaveValue('2026-02-01')
  fireEvent.change(document.querySelector('input[type=file]')!, { target: { files: [new File(['x'], 'new.pdf')] } })
  expect(screen.getByLabelText(/expir/i)).toHaveValue('')
})

it('counts today as the organization does, not the device', () => {
  vi.useFakeTimers({ now: new Date('2026-01-02T20:30:00Z') })
  expect(courseState({ start_date: '2026-01-03', end_date: '2026-01-05' })).toBe('running')
  vi.useRealTimers()
})

describe('MissedDaysDialog', () => {
  let set: ReturnType<typeof vi.spyOn>
  beforeEach(() => { set = vi.spyOn(trainingApi, 'setMissedDays').mockResolvedValue(course) })

  function open(row = person): HTMLElement {
    renderDialog(<MissedDaysDialog course={course} row={row} onClose={() => {}} />)
    return screen.getByRole('dialog')
  }

  it('saves only the chosen middle day', async () => {
    const dialog = within(open())
    fireEvent.click(dialog.getByRole('button', { name: /4 Jan/ }))
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(set).toHaveBeenCalledWith(11, ['2026-01-04']))
  })

  it('offers no day at or after an early return', () => {
    const dialog = within(open({ ...person, returned_on: '2026-01-05' } as unknown as typeof person))
    expect(dialog.getByRole('button', { name: /4 Jan/ })).toBeVisible()
    expect(dialog.queryByRole('button', { name: /5 Jan/ })).toBeNull()
  })
})
