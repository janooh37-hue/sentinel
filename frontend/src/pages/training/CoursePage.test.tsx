import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trainingApi, type TrainingCourse } from '@/lib/training'
import * as capabilities from '@/lib/useCapabilities'

import { CoursePage } from './CoursePage'
import { MissedDaysDialog } from './EnrolmentDialogs'

const person = {
  id: 11, employee_id: 'G100', name_en: 'Hamad Saif', name_ar: null, missed_days: [], missed_all: false,
  returned_on: null, has_certificate: false, certificate_name: null, certificate_expires_on: null, waiting: true, passed: false,
}
const course: TrainingCourse = {
  id: 4, kind: 'weapons', name: 'Weapons workshop', start_date: '2026-01-03', end_date: '2026-01-05', certificate_expected: true,
  enrolments: [person],
}

function show(granted: string[], data = course): void {
  vi.spyOn(capabilities, 'useCapabilities').mockReturnValue({
    has: (id: string) => granted.includes(id), isLoading: false,
  } as unknown as ReturnType<typeof capabilities.useCapabilities>)
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  client.setQueryData(['training', 'course', 4], data)
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/training/4']}>
        <Routes><Route path="/training/:id" element={<CoursePage />} /></Routes>
      </MemoryRouter>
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

  it('undoes missed days in one step', async () => {
    const set = vi.spyOn(trainingApi, 'setMissedDays').mockResolvedValue(course)
    show(['training.view', 'training.manage'], { ...course, enrolments: [{ ...person, missed_days: ['2026-01-04'] }] })
    await userEvent.click(screen.getByRole('button', { name: 'Actions for Hamad Saif' }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Attended after all' }))
    await waitFor(() => expect(set).toHaveBeenCalledWith(11, []))
  })
})

describe('MissedDaysDialog', () => {
  let set: ReturnType<typeof vi.spyOn>
  beforeEach(() => { set = vi.spyOn(trainingApi, 'setMissedDays').mockResolvedValue(course) })

  function open(row = person): HTMLElement {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MissedDaysDialog course={course} row={row} onClose={() => {}} />
      </QueryClientProvider>,
    )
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
