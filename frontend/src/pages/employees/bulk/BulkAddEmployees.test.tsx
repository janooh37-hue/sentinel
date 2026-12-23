import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { beforeEach, expect, it, vi } from 'vitest'
import { api, type EmployeeBulkRow } from '@/lib/api'
import i18n from '@/lib/i18n'
import { BulkAddEmployees } from './BulkAddEmployees'

vi.mock('@/lib/api', async (original) => ({
  ...await original<typeof import('@/lib/api')>(),
  api: { readEmployeeList: vi.fn(), uploadEmployeeList: vi.fn(), checkEmployeeList: vi.fn(), addEmployeeList: vi.fn(), listEmployeeDepartments: vi.fn(), downloadEmployeeListTemplate: vi.fn() },
}))

function person(row: number, extra: Partial<EmployeeBulkRow> = {}): EmployeeBulkRow {
  return {
    row, id: `T000${row}`, name_en: `Person ${row}`, name_ar: '', department: '', position: '', contact: '', nationality: '', doj: '',
    state: 'ready', site: 'al_wathba_2', issues: [], notes: [], ...extra,
  }
}
const broken = person(2, { id: '0002', state: 'fix', issues: [{ field: 'id', code: 'invalid', detail: null }] })

function open(onClose = vi.fn()) {
  const router = createMemoryRouter([{ path: '/', element: <BulkAddEmployees onClose={onClose} /> }, { path: '*', element: <p>Elsewhere</p> }])
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><I18nextProvider i18n={i18n}><RouterProvider router={router} /></I18nextProvider></QueryClientProvider>)
  return { router, onClose }
}

async function review(rows: EmployeeBulkRow[]) {
  vi.mocked(api.readEmployeeList).mockResolvedValue({ rows, headings_found: true, unused_headings: [] })
  await userEvent.type(screen.getByLabelText('Paste from Excel'), 'T0001')
  await userEvent.click(screen.getByRole('button', { name: 'Check list' }))
  await screen.findByRole('button', { name: 'Start over' })
}

beforeEach(async () => {
  vi.resetAllMocks()
  vi.mocked(api.listEmployeeDepartments).mockResolvedValue([])
  await i18n.changeLanguage('en')
})

it('adds only the ready people and keeps the ones that still need fixing', async () => {
  open()
  await review([person(1), broken, person(3, { state: 'exists' })])
  expect(screen.getByText('1 person still needs fixing and will not be added.')).toBeInTheDocument()
  vi.mocked(api.addEmployeeList).mockResolvedValue({ added: ['T0001'], skipped: [] })
  await userEvent.click(screen.getByRole('button', { name: 'Add 1 employee' }))
  expect(await screen.findByText('1 employee added.')).toBeInTheDocument()
  expect(vi.mocked(api.addEmployeeList).mock.calls[0][0].map((row) => row.id)).toEqual(['T0001'])

  const field = screen.getByLabelText('Employee number')
  expect(field).toHaveValue('0002')
  expect(field).toHaveAccessibleDescription('Use G or T followed by 3–4 digits.')
  vi.mocked(api.checkEmployeeList).mockResolvedValue({ rows: [person(2)] })
  await userEvent.clear(field)
  await userEvent.type(field, 'T0002')
  await userEvent.click(screen.getByRole('button', { name: 'Save and check' }))
  expect(await screen.findByRole('button', { name: 'Add 1 employee' })).toBeEnabled()
  expect(vi.mocked(api.checkEmployeeList).mock.calls[0][0]).toMatchObject([{ id: 'T0002' }])
})

it('sets one department for everyone without one, and only for them', async () => {
  open()
  await review([person(1), person(2, { department: 'Kept' }), person(3)])
  vi.mocked(api.checkEmployeeList).mockImplementation(async (rows) => ({ rows: [...rows] }))
  await userEvent.type(screen.getByLabelText('Department for the 2 people without one'), 'الوثبة 1')
  await userEvent.click(screen.getByRole('button', { name: 'Set department' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Set department' })).not.toBeInTheDocument())
  expect(vi.mocked(api.checkEmployeeList).mock.calls[0][0].map((row) => row.department)).toEqual(['الوثبة 1', 'Kept', 'الوثبة 1'])
})

it('blocks adding while a failed check leaves the list unverified', async () => {
  open()
  await review([person(1), person(2)])
  vi.mocked(api.checkEmployeeList).mockRejectedValue(new Error('offline'))
  await userEvent.click(screen.getByRole('button', { name: 'Remove Person 2 from the list' }))
  expect(await screen.findByRole('alert')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Add 1 employee' })).toBeDisabled()
})

it('asks before losing a list, and Back still works after staying', async () => {
  const { router, onClose } = open()
  await review([person(1)])
  void router.navigate('/elsewhere')
  const dialog = await screen.findByRole('dialog')
  await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  expect(screen.getByText('Person 1')).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Back to employees' }))
  expect(onClose).not.toHaveBeenCalled()
  await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Discard list' }))
  expect(onClose).toHaveBeenCalledOnce()
})

it('explains an unreadable list and keeps the pasted text', async () => {
  const { ApiError } = await import('@/lib/api')
  vi.mocked(api.readEmployeeList).mockRejectedValue(new ApiError(422, 'EMPLOYEE_LIST_EMPTY', 'raw', {}))
  open()
  await userEvent.type(screen.getByLabelText('Paste from Excel'), 'nothing useful')
  await userEvent.click(screen.getByRole('button', { name: 'Check list' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('No employees were found.')
  expect(screen.getByLabelText('Paste from Excel')).toHaveValue('nothing useful')
})
