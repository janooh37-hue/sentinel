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
  api: { readEmployeeList: vi.fn(), uploadEmployeeList: vi.fn(), checkEmployeeList: vi.fn(), addEmployeeList: vi.fn(), lookupEmployees: vi.fn(), downloadEmployeeListTemplate: vi.fn() },
}))

function person(row: number, extra: Partial<EmployeeBulkRow> = {}): EmployeeBulkRow {
  return {
    row, id: `T000${row}`, name_en: `Person ${row}`, name_ar: '', department: '', duty_unit: '', duty_post: '', position: '', contact: '', nationality: '', doj: '', status: '',
    state: 'ready', site: 'al_wathba_2', kept: [], issues: [], notes: [], ...extra,
  }
}
type Issue = EmployeeBulkRow['issues'][number]
const issue = (field: Issue['field'], code: Issue['code'], extra: Partial<Issue> = {}): Issue => ({ field, code, detail: null, belongs: null, move: null, can_keep: false, ...extra })
const broken = person(2, { id: '0002', state: 'fix', issues: [issue('id', 'invalid')] })

function open(onClose = vi.fn()) {
  const router = createMemoryRouter([{ path: '/', element: <BulkAddEmployees onClose={onClose} /> }, { path: '*', element: <p>Elsewhere</p> }])
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><I18nextProvider i18n={i18n}><RouterProvider router={router} /></I18nextProvider></QueryClientProvider>)
  return { router, onClose }
}

async function review(rows: EmployeeBulkRow[]) {
  vi.mocked(api.readEmployeeList).mockResolvedValue({ rows, headings_found: true, unused_headings: [] })
  await userEvent.type(screen.getByLabelText('Or paste rows from Excel'), 'T0001')
  await userEvent.click(screen.getByRole('button', { name: 'Check list' }))
  await screen.findByRole('button', { name: 'Start over' })
}

beforeEach(async () => {
  vi.resetAllMocks()
  vi.mocked(api.lookupEmployees).mockResolvedValue({ items: [], total: 0, limit: 500, offset: 0 })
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

it('bases only the ticked people at Al Wathba 1, then everyone left in one unit', async () => {
  open()
  await review([person(1), person(2, { duty_post: 'Old gate' }), person(3)])
  vi.mocked(api.checkEmployeeList).mockImplementation(async (rows) => ({ rows: [...rows] }))
  const apply = screen.getByRole('button', { name: 'Apply' })
  expect(apply).toBeDisabled()
  await userEvent.click(screen.getByRole('checkbox', { name: 'Select Person 1' }))
  await userEvent.click(screen.getByRole('checkbox', { name: 'Select Person 3' }))
  const panel = screen.getByRole('form', { name: 'Set where the 2 selected people are based' })
  await userEvent.click(within(panel).getByRole('button', { name: 'Al Wathba 1' }))
  await userEvent.click(apply)
  await waitFor(() => expect(screen.getByRole('form', { name: 'Set where all 3 people are based' })).toBeInTheDocument())
  expect(vi.mocked(api.checkEmployeeList).mock.calls[0][0].map((row) => row.site)).toEqual(['al_wathba_1', 'al_wathba_2', 'al_wathba_1'])

  await userEvent.type(screen.getByLabelText('Home unit'), 'السرية الأولى')
  await userEvent.click(apply)
  await waitFor(() => expect(api.checkEmployeeList).toHaveBeenCalledTimes(2))
  const rows = vi.mocked(api.checkEmployeeList).mock.calls[1][0]
  expect(rows.map((row) => row.site)).toEqual(['al_wathba_1', 'al_wathba_2', 'al_wathba_1'])
  expect(rows.map((row) => [row.duty_unit, row.duty_post])).toEqual(Array(3).fill(['السرية الأولى', '']))
})

it('sends the chosen Excel file and lets the ticked people be set as loaned', async () => {
  open()
  vi.mocked(api.uploadEmployeeList).mockResolvedValue({ rows: [person(1), person(2)], headings_found: true, unused_headings: [] })
  vi.mocked(api.checkEmployeeList).mockImplementation(async (rows) => ({ rows: [...rows] }))
  const file = new File(['x'], 'list.xlsx')
  await userEvent.upload(document.querySelector<HTMLInputElement>('input[type=file]')!, file)
  await userEvent.click(await screen.findByRole('checkbox', { name: 'Select Person 2' }))
  expect(vi.mocked(api.uploadEmployeeList).mock.calls[0][0]).toBe(file)
  await userEvent.click(within(screen.getByRole('form', { name: 'Set where the selected person is based' })).getByRole('button', { name: 'Loaned' }))
  await userEvent.click(screen.getByRole('button', { name: 'Apply' }))
  await waitFor(() => expect(api.checkEmployeeList).toHaveBeenCalled())
  expect(vi.mocked(api.checkEmployeeList).mock.calls[0][0].map((row) => row.site)).toEqual(['al_wathba_2', 'loaned'])
  expect(within(screen.getByRole('table')).getByText('Loaned')).toBeInTheDocument()
})

it('holds back someone the list says has left until that is cleared', async () => {
  open()
  await review([person(1, { status: 'Resigned', state: 'fix', issues: [issue('status', 'left')] })])
  vi.mocked(api.checkEmployeeList).mockResolvedValue({ rows: [person(1)] })
  const field = screen.getByLabelText('Status in the list')
  expect(field).toHaveValue('Resigned')
  expect(field).toHaveAccessibleDescription('The list says this person has left. Remove them, or clear this box to add them as Active.')
  await userEvent.clear(field)
  await userEvent.click(screen.getByRole('button', { name: 'Save and check' }))
  expect(await screen.findByRole('button', { name: 'Add 1 employee' })).toBeEnabled()
  expect(vi.mocked(api.checkEmployeeList).mock.calls[0][0]).toMatchObject([{ id: 'T0001', status: '' }])
})

it('includes people still to fix when setting everyone, and keeps the post of those already in the unit', async () => {
  open()
  await review([person(1, { duty_unit: 'السرية الأولى', duty_post: 'Gate' }), person(3, { duty_unit: 'السرية الثانية', duty_post: 'Tower' }), broken, person(4, { state: 'exists' })])
  vi.mocked(api.checkEmployeeList).mockImplementation(async (rows) => ({ rows: [...rows] }))
  const panel = screen.getByRole('form', { name: 'Set where all 3 people are based' })
  await userEvent.click(within(panel).getByRole('button', { name: 'Al Wathba 1' }))
  await userEvent.type(within(panel).getByLabelText('Home unit'), 'السرية الأولى')
  await userEvent.click(within(panel).getByRole('button', { name: 'Apply' }))
  await waitFor(() => expect(api.checkEmployeeList).toHaveBeenCalled())
  const sent = vi.mocked(api.checkEmployeeList).mock.calls[0][0]
  expect(sent.map((row) => [row.row, row.site, row.duty_post])).toEqual([[1, 'al_wathba_1', 'Gate'], [3, 'al_wathba_1', ''], [2, 'al_wathba_1', ''], [4, 'al_wathba_2', '']])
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
  const dialog = await screen.findByRole('alertdialog')
  await userEvent.click(within(dialog).getByRole('button', { name: 'Stay on this page' }))
  expect(screen.getByText('Person 1')).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Back to employees' }))
  expect(onClose).not.toHaveBeenCalled()
  await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Discard list' }))
  expect(onClose).toHaveBeenCalledOnce()
})

it('leaves through a link once the list is discarded', async () => {
  const { router } = open()
  await review([person(1)])
  void router.navigate('/elsewhere')
  await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Discard list' }))
  expect(await screen.findByText('Elsewhere')).toBeInTheDocument()
})

it('holds a departure while people are being added, then lets it go on', async () => {
  let finish = (): void => {}
  vi.mocked(api.addEmployeeList).mockReturnValue(new Promise((resolve) => { finish = () => resolve({ added: ['T0001'], skipped: [] }) }))
  const { router } = open()
  await review([person(1)])
  await userEvent.click(screen.getByRole('button', { name: 'Add 1 employee' }))
  void router.navigate('/elsewhere')
  const dialog = await screen.findByRole('alertdialog')
  expect(within(dialog).queryByRole('button', { name: 'Discard list' })).not.toBeInTheDocument()
  finish()
  expect(await screen.findByText('Elsewhere')).toBeInTheDocument()
})

it('starts the next list clean after a failed check', async () => {
  open()
  await review([person(1), person(2)])
  vi.mocked(api.checkEmployeeList).mockRejectedValue(new Error('offline'))
  await userEvent.click(screen.getByRole('button', { name: 'Remove Person 2 from the list' }))
  await screen.findByRole('alert')
  await userEvent.click(screen.getByRole('button', { name: 'Start over' }))
  await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Discard list' }))
  await review([person(4)])
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Add 1 employee' })).toBeEnabled()
})

it('does not add people while one of them is still being edited', async () => {
  open()
  await review([person(1, { doj: '2026-12-05' })])
  await userEvent.click(screen.getByRole('button', { name: 'Edit Person 1' }))
  expect(screen.getByLabelText('Joining date')).toHaveValue('05/12/2026')
  await userEvent.type(screen.getByLabelText('English name'), ' Fixed')
  expect(screen.getByRole('button', { name: 'Add 1 employee' })).toBeDisabled()
  vi.mocked(api.checkEmployeeList).mockImplementation(async (rows) => ({ rows: [...rows] }))
  await userEvent.click(screen.getByRole('button', { name: 'Save and check' }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Add 1 employee' })).toBeEnabled())
  expect(vi.mocked(api.checkEmployeeList).mock.calls[0][0]).toMatchObject([{ name_en: 'Person 1 Fixed', doj: '2026-12-05' }])
})

it('keeps a typed fix when another row clears this row of an issue', async () => {
  open()
  const repeated = person(2, { name_en: '', state: 'fix', issues: [issue('id', 'repeated', { detail: '1' }), issue('name_en', 'missing')] })
  await review([person(1), repeated])
  await userEvent.type(screen.getByLabelText('English name'), 'Typed Name')
  vi.mocked(api.checkEmployeeList).mockResolvedValue({ rows: [{ ...repeated, issues: [repeated.issues[1]] }] })
  await userEvent.click(screen.getByRole('button', { name: 'Remove Person 1 from the list' }))
  await waitFor(() => expect(screen.queryByLabelText('Employee number')).not.toBeInTheDocument())
  expect(screen.getByLabelText('English name')).toHaveValue('Typed Name')
})

it('explains an unreadable list and keeps the pasted text', async () => {
  const { ApiError } = await import('@/lib/api')
  vi.mocked(api.readEmployeeList).mockRejectedValue(new ApiError(422, 'EMPLOYEE_LIST_EMPTY', 'raw', {}))
  open()
  await userEvent.type(screen.getByLabelText('Or paste rows from Excel'), 'nothing useful')
  await userEvent.click(screen.getByRole('button', { name: 'Check list' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('No employees were found.')
  expect(screen.getByLabelText('Or paste rows from Excel')).toHaveValue('nothing useful')
})

it('corrects two swapped values with one press and sends both boxes', async () => {
  open()
  await review([person(1, { duty_unit: 'Gate', duty_post: 'First Company', state: 'fix', issues: [
    issue('duty_unit', 'misplaced', { belongs: 'duty_post', move: 'swap', can_keep: true }),
    issue('duty_post', 'misplaced', { belongs: 'duty_unit', move: 'swap', can_keep: true }),
  ] })])
  vi.mocked(api.checkEmployeeList).mockResolvedValue({ rows: [person(1)] })
  const list = screen.getByRole('list')
  expect(within(list).getByLabelText('Home unit')).toHaveAccessibleDescription(/Gate.* looks like it belongs in Home post\./)
  expect(within(list).getAllByRole('button', { name: /^Swap with/ })).toHaveLength(1)
  await userEvent.click(within(list).getByRole('button', { name: 'Swap with Home post' }))
  expect(await screen.findByRole('button', { name: 'Add 1 employee' })).toBeEnabled()
  expect(vi.mocked(api.checkEmployeeList).mock.calls[0][0]).toMatchObject([{ duty_unit: 'First Company', duty_post: 'Gate' }])
})

it('makes every suggested correction at once and leaves the rest to be fixed by hand', async () => {
  open()
  const swapped = (row: number) => person(row, { duty_unit: 'Gate', duty_post: 'First Company', state: 'fix', issues: [
    issue('duty_unit', 'misplaced', { belongs: 'duty_post', move: 'swap' }), issue('duty_post', 'misplaced', { belongs: 'duty_unit', move: 'swap' }),
  ] })
  const site = person(4, { site: 'Security', state: 'fix', issues: [issue('site', 'misplaced', { belongs: 'department', move: 'move' })] })
  await review([swapped(1), person(5), swapped(3), broken, site])
  vi.mocked(api.checkEmployeeList).mockImplementation(async (rows) => ({ rows: [...rows] }))
  await userEvent.click(screen.getByRole('button', { name: 'Make all suggested corrections (2 people)' }))
  await waitFor(() => expect(api.checkEmployeeList).toHaveBeenCalled())
  const sent = vi.mocked(api.checkEmployeeList).mock.calls[0][0]
  expect(sent.map((row) => [row.row, row.duty_unit, row.duty_post, row.site])).toEqual([
    [1, 'First Company', 'Gate', 'al_wathba_2'], [5, '', '', 'al_wathba_2'], [3, 'First Company', 'Gate', 'al_wathba_2'], [2, '', '', 'al_wathba_2'], [4, '', '', 'Security'],
  ])
})

it('moves a phone number out of the job title, keeping what else was typed', async () => {
  open()
  await review([person(1, { name_en: '', position: '0501234567', state: 'fix', issues: [
    issue('position', 'misplaced', { belongs: 'contact', move: 'move' }), issue('name_en', 'missing'),
  ] })])
  vi.mocked(api.checkEmployeeList).mockResolvedValue({ rows: [person(1)] })
  expect(screen.queryByRole('button', { name: 'Keep it here' })).not.toBeInTheDocument()
  await userEvent.type(screen.getByLabelText('English name'), 'Typed Name')
  await userEvent.click(screen.getByRole('button', { name: 'Move to Phone' }))
  await waitFor(() => expect(api.checkEmployeeList).toHaveBeenCalled())
  expect(vi.mocked(api.checkEmployeeList).mock.calls[0][0]).toMatchObject([{ name_en: 'Typed Name', position: '', contact: '0501234567' }])
})

it('keeps a name where it is when the reviewer says so', async () => {
  open()
  await review([person(1, { duty_post: 'Guard', state: 'fix', issues: [issue('duty_post', 'misplaced', { belongs: 'position', can_keep: true })] })])
  vi.mocked(api.checkEmployeeList).mockResolvedValue({ rows: [person(1)] })
  await userEvent.click(screen.getByRole('button', { name: 'Keep it here' }))
  await waitFor(() => expect(api.checkEmployeeList).toHaveBeenCalled())
  expect(vi.mocked(api.checkEmployeeList).mock.calls[0][0]).toMatchObject([{ duty_post: 'Guard', kept: ['Guard'] }])
})

it.each(['row', 'panel'])('keeps a department written as the site when the site is chosen in the %s', async (where) => {
  open()
  await review([person(1, { site: 'Security', state: 'fix', issues: [issue('site', 'misplaced', { belongs: 'department', move: 'move' })] })])
  vi.mocked(api.checkEmployeeList).mockResolvedValue({ rows: [person(1)] })
  const place = within(where === 'row' ? screen.getByRole('list') : screen.getByRole('form', { name: 'Set where this person is based' }))
  if (where === 'row') expect(place.getByLabelText('Home department')).toHaveValue('Security')
  await userEvent.click(place.getByRole('button', { name: 'Al Wathba 1' }))
  await userEvent.click(screen.getByRole('button', { name: where === 'row' ? 'Save and check' : 'Apply' }))
  await waitFor(() => expect(api.checkEmployeeList).toHaveBeenCalled())
  expect(vi.mocked(api.checkEmployeeList).mock.calls[0][0]).toMatchObject([{ site: 'al_wathba_1', department: 'Security' }])
})
