import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { beforeEach, expect, it, vi } from 'vitest'

import { api, type EmployeeRequest } from '@/lib/api'
import i18n from '@/lib/i18n'
import { EmployeeRequestsPage } from './EmployeeRequestsPage'

const denied = vi.hoisted(() => new Set<string>())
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

function OpenedForm() {
  const { pathname, search, state } = useLocation()
  return <output>{JSON.stringify({ to: pathname + search, state })}</output>
}

function show(row: EmployeeRequest) {
  vi.spyOn(api, 'listEmployeeRequests').mockResolvedValue({ items: [row] })
  vi.spyOn(api, 'getEmployeePageLink').mockResolvedValue({ url: 'https://helpdesk.test/', can_send: true })
  vi.spyOn(api, 'getEmployeePageReadiness').mockResolvedValue({ staff: 1, ready: 1, cannot: [], id_only: [], code_only: [] })
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <Routes>
          <Route path="/" element={<EmployeeRequestsPage />} />
          <Route path="/services/:slug" element={<OpenedForm />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(async () => {
  vi.restoreAllMocks()
  denied.clear()
  await i18n.changeLanguage('en')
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
  vi.unstubAllGlobals()
  expect(accept).toHaveBeenCalledWith(5, true)
  expect(stage.mock.calls[0]?.[0].name).toBe('iban_letter.pdf')
  // The account number travels with the form, never in the address.
  expect(opened.to).toBe('/services/salary_transfer_request?employee_id=G9004')
  expect(opened.state.fromRequest).toEqual({
    values: { bank_name: 'New Bank', iban: 'AE070331234567890123456', account_number: '1234567890123456' },
    papers: [{ slotKey: 'iban_letter', staged }],
  })
})

it('keeps decline but hides employee actions without edit and view access', async () => {
  denied.add('employees.edit')
  denied.add('employees.view')
  show(request)
  expect(await screen.findByText(request.employee_name_en)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /Accept/ })).toBeNull()
  expect(screen.queryByRole('link', { name: request.employee_name_en })).toBeNull()
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(screen.getByRole('button', { name: /Decline/ })).toBeEnabled()
})

it('does not offer a form the operator cannot open', async () => {
  denied.add('books.service.Salary Transfer Request')
  show({ ...request, status: 'accepted' })
  await screen.findByText(request.employee_name_en)
  expect(screen.queryByRole('button', { name: /form/i })).toBeNull()
})

it('carries a one-month loan to the paper in the singular', async () => {
  show({ ...request, kind: 'loan', status: 'accepted', files: [], details: { loan_duration: '1' } })
  await userEvent.click(await screen.findByRole('button', { name: /form/i }))
  const opened = JSON.parse((await screen.findByRole('status')).textContent ?? '')
  expect(opened.state.fromRequest.values.loan_duration).toBe('1 month')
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
