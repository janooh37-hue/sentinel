import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'

import type { EmployeeTraining } from '@/lib/training'

import { TrainingTab } from './TrainingTab'

vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ has: () => true, isLoading: false }) }))
vi.mock('@/components/ui/document-viewer-dialog', () => ({ DocumentViewerDialog: () => <div role="dialog" /> }))

const service: EmployeeTraining = {
  course_id: null, leave_id: 5, kind: 'national_service', name: null, start_date: '2026-01-03', end_date: '2026-01-05', waiting: true, certificate_expected: false, has_certificate: false, enrolment: null,
}
const filed: EmployeeTraining = {
  course_id: 4, leave_id: null, kind: 'general', name: 'First aid', start_date: '2026-01-03', end_date: '2026-01-05', waiting: false, certificate_expected: false, has_certificate: true,
  enrolment: {
    id: 11, employee_id: 'G100', name_en: 'Hamad Saif', name_ar: null, missed_days: [], missed_all: false, returned_on: null,
    has_certificate: true, certificate_name: 'c.pdf', certificate_version: 'a', certificate_expires_on: null, waiting: false, passed: false,
  },
}

function show(cached: EmployeeTraining[], fresh: EmployeeTraining[]) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify(fresh), { status: 200, headers: { 'Content-Type': 'application/json' } }))
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, retry: false } } })
  client.setQueryData(['training', 'employee', 'G100'], cached)
  const router = createMemoryRouter([{ path: '/employees/:id', element: <TrainingTab employeeId="G100" /> }], { initialEntries: ['/employees/G100'] })
  render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>)
  return router
}

afterEach(() => vi.restoreAllMocks())

it('reads National Service again after its certificate was uploaded elsewhere', async () => {
  show([service], [{ ...service, waiting: false }])
  await waitFor(() => expect(screen.queryByText('Waiting for certificate')).toBeNull())
})

it('shows an early return', () => {
  const back = { ...filed, enrolment: { ...filed.enrolment!, returned_on: '2026-01-05' } }
  show([back], [back])
  expect(screen.getByText(/^Back at work .*5 Jan/)).toBeVisible()
})

it('closes the certificate with Back and stays on the file', async () => {
  const router = show([filed], [filed])
  await userEvent.click(screen.getByRole('button', { name: 'View certificate' }))
  expect(await screen.findByRole('dialog')).toBeVisible()
  await act(() => router.navigate(-1))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(router.state.location.pathname).toBe('/employees/G100')
})
