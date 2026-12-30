import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { beforeEach, expect, it, vi } from 'vitest'
import { api, type EmployeeBulkRow } from '@/lib/api'
import i18n from '@/lib/i18n'
import { BulkAddEmployees } from './BulkAddEmployees'

vi.mock('@/lib/api', async (original) => ({
  ...await original<typeof import('@/lib/api')>(),
  api: { readEmployeeList: vi.fn(), uploadEmployeeList: vi.fn(), checkEmployeeList: vi.fn(), addEmployeeList: vi.fn(), lookupEmployees: vi.fn(), listEmployeeSuggestions: vi.fn(), downloadEmployeeListTemplate: vi.fn() },
}))

function person(row: number, extra: Partial<EmployeeBulkRow> = {}): EmployeeBulkRow {
  return {
    row, id: `T000${row}`, name_en: `Person ${row}`, name_ar: '', department: '', duty_unit: '', duty_post: '', position: '', contact: '', nationality: '', doj: '', uae_id_no: '', uae_id_expiry: '', passport_no: '', passport_expiry: '', dob: '', status: '',
    state: 'ready', site: 'al_wathba_2', home_site: '', kept: [], issues: [], notes: [], ...extra,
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
  vi.mocked(api.readEmployeeList).mockResolvedValue({ rows, headings_found: true, unused_headings: [], sheet: null, other_sheets: [] })
  await userEvent.type(screen.getByLabelText('Or paste rows from Excel'), 'T0001')
  await userEvent.click(screen.getByRole('button', { name: 'Check list' }))
  await screen.findByRole('button', { name: 'Start over' })
}

beforeEach(async () => {
  vi.resetAllMocks()
  vi.mocked(api.checkEmployeeList).mockImplementation(async (rows) => ({ rows: [...rows] }))
  vi.mocked(api.lookupEmployees).mockResolvedValue({ items: [], total: 0, limit: 500, offset: 0 })
  vi.mocked(api.listEmployeeSuggestions).mockResolvedValue([])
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
  expect(vi.mocked(api.checkEmployeeList).mock.lastCall?.[0]).toMatchObject([{ id: 'T0002' }])
})

it('bases only the ticked people at Al Wathba 1, then everyone left in one unit', async () => {
  open()
  await review([person(1), person(2, { duty_unit: 'Old unit', duty_post: 'Old gate' }), person(3)])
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

  await userEvent.type(within(screen.getByRole('form', { name: 'Set where all 3 people are based' })).getByLabelText('Home unit'), 'السرية الأولى')
  await userEvent.click(apply)
  await waitFor(() => expect(api.checkEmployeeList).toHaveBeenCalledTimes(2))
  const rows = vi.mocked(api.checkEmployeeList).mock.calls[1][0]
  expect(rows.map((row) => row.site)).toEqual(['al_wathba_1', 'al_wathba_2', 'al_wathba_1'])
  expect(rows.map((row) => [row.duty_unit, row.duty_post])).toEqual(Array(3).fill(['السرية الأولى', '']))
})

it('sends the chosen Excel file and lets the ticked people be set as loaned', async () => {
  open()
  vi.mocked(api.uploadEmployeeList).mockResolvedValue({ rows: [person(1), person(2)], headings_found: true, unused_headings: [], sheet: null, other_sheets: [] })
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
  expect(field).toHaveAccessibleDescription('The list says this person has left. Remove them, or clear this box to add them anyway.')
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

it('corrects department, unit and post on the row and checks once they are left', async () => {
  open()
  await review([person(1, { department: 'Old' }), person(2)])
  vi.mocked(api.checkEmployeeList).mockImplementation(async (rows) => ({ rows: [...rows] }))
  const place = within(screen.getByRole('group', { name: 'Department, unit and post of Person 1' }))
  await userEvent.clear(place.getByLabelText('Home department'))
  await userEvent.type(place.getByLabelText('Home department'), 'Security')
  await userEvent.tab()
  await userEvent.keyboard('First Company')
  await userEvent.tab()
  await userEvent.keyboard('Gate')
  expect(api.checkEmployeeList).not.toHaveBeenCalled()
  await userEvent.tab()
  await waitFor(() => expect(api.checkEmployeeList).toHaveBeenCalledOnce())
  expect(vi.mocked(api.checkEmployeeList).mock.calls[0][0]).toMatchObject([
    { row: 1, department: 'Security', duty_unit: 'First Company', duty_post: 'Gate' }, { row: 2, department: '', duty_unit: '' },
  ])
  // Passing through a row, or undoing with Escape, sends nothing.
  const other = within(screen.getByRole('group', { name: 'Department, unit and post of Person 2' }))
  await userEvent.type(other.getByLabelText('Home post'), 'x{Escape}')
  await userEvent.tab()
  expect(other.getByLabelText('Home post')).toHaveValue('')
  expect(api.checkEmployeeList).toHaveBeenCalledOnce()
})

it('keeps the newer change when an older check answers late', async () => {
  open()
  await review([person(1), person(2)])
  const answers: (() => void)[] = []
  vi.mocked(api.checkEmployeeList).mockImplementation((rows) => new Promise((resolve) => { answers.push(() => resolve({ rows: [...rows] })) }))
  const unit = (n: number) => within(screen.getByRole('group', { name: `Department, unit and post of Person ${n}` })).getByLabelText('Home unit')
  await userEvent.type(unit(1), 'First{Enter}')
  await userEvent.type(unit(2), 'Second{Enter}')
  await waitFor(() => expect(answers).toHaveLength(2))
  answers[1]()
  await waitFor(() => expect(screen.getByRole('button', { name: 'Add 2 employees' })).toBeEnabled())
  answers[0]()
  await new Promise((resolve) => { setTimeout(resolve, 20) })
  expect(unit(1)).toHaveValue('First')
  expect(unit(2)).toHaveValue('Second')
})

it('shows only the papers a person has, with dates day first', async () => {
  open()
  await review([person(1, { uae_id_no: '784-1990-1234567-1', uae_id_expiry: '2030-02-01' })])
  const table = within(screen.getByRole('table'))
  expect(table.getByText('784-1990-1234567-1')).toBeInTheDocument()
  expect(table.getByText('01/02/2030')).toBeInTheDocument()
  expect(table.queryByText('Passport')).not.toBeInTheDocument()
})

it('keeps a value through a failed check, however often the correction is repeated', async () => {
  open()
  await review([
    person(1, { position: '0501234567', state: 'fix', issues: [issue('position', 'misplaced', { belongs: 'contact', move: 'move' })] }),
    person(2, { site: 'Security', state: 'fix', issues: [issue('site', 'misplaced', { belongs: 'department', move: 'move' })] }),
  ])
  vi.mocked(api.checkEmployeeList).mockRejectedValue(new Error('offline'))
  const [first, second] = screen.getAllByRole('listitem').map((item) => within(item))
  await userEvent.click(first.getByRole('button', { name: 'Move to Phone' }))
  await screen.findByRole('alert')
  expect(first.queryByRole('button', { name: 'Move to Phone' })).not.toBeInTheDocument()
  await userEvent.click(second.getByRole('button', { name: 'Al Wathba 1' }))
  await userEvent.click(second.getByRole('button', { name: 'Save and check' }))
  await userEvent.click(second.getByRole('button', { name: 'Save and check' }))
  vi.mocked(api.checkEmployeeList).mockImplementation(async (rows) => ({ rows: rows.map((row) => ({ ...row, state: 'ready', issues: [] })) }))
  await userEvent.click(await screen.findByRole('button', { name: 'Check again' }))
  expect(await screen.findByRole('button', { name: 'Add 2 employees' })).toBeEnabled()
  expect(vi.mocked(api.checkEmployeeList).mock.lastCall?.[0]).toMatchObject([
    { position: '', contact: '0501234567' }, { site: 'al_wathba_1', department: 'Security' },
  ])
})

it('keeps an open edit while a problem row is saved', async () => {
  open()
  await review([person(1), broken])
  await userEvent.click(screen.getByRole('button', { name: 'Edit Person 1' }))
  await userEvent.type(screen.getByLabelText('English name'), ' Fixed')
  vi.mocked(api.checkEmployeeList).mockImplementation(async (rows) => ({ rows: rows.map((row) => ({ ...row, state: 'ready', issues: [] })) }))
  await userEvent.click(within(screen.getByRole('list')).getByRole('button', { name: 'Save and check' }))
  await screen.findByRole('heading', { name: '2 people ready to add' })
  expect(screen.getByLabelText('English name')).toHaveValue('Person 1 Fixed')
  expect(screen.getByRole('button', { name: 'Add 2 employees' })).toBeDisabled()
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(screen.getByRole('button', { name: 'Edit Person 1' })).toHaveFocus()
  expect(screen.getByRole('button', { name: 'Add 2 employees' })).toBeEnabled()
})

it('sends what was typed on a problem row along with a change to everyone', async () => {
  open()
  const phone = (row: number) => person(row, { position: `050123456${row}`, state: 'fix', issues: [issue('position', 'misplaced', { belongs: 'contact', move: 'move' })] })
  await review([phone(1), phone(3), phone(4)])
  vi.mocked(api.checkEmployeeList).mockImplementation(async (rows) => ({ rows: rows.map((row) => ({ ...row, state: 'ready', issues: [] })) }))
  const title = within(screen.getAllByRole('listitem')[0]).getByLabelText('Job title')
  await userEvent.clear(title)
  await userEvent.type(title, 'Supervisor')
  await userEvent.click(screen.getByRole('button', { name: 'Make all suggested corrections (2 people)' }))
  await waitFor(() => expect(api.checkEmployeeList).toHaveBeenCalled())
  // The typed row was not corrected for the user; their text waits in its open editor.
  expect(vi.mocked(api.checkEmployeeList).mock.calls[0][0].map((row) => [row.position, row.contact])).toEqual([['0501234561', ''], ['', '0501234563'], ['', '0501234564']])
  expect(await screen.findByLabelText('Job title')).toHaveValue('Supervisor')
  expect(screen.getByRole('button', { name: 'Add 3 employees' })).toBeDisabled()
})

it('merges typed boxes when the panel changes everyone', async () => {
  open()
  await review([person(1, { name_en: '', state: 'fix', issues: [issue('name_en', 'missing')] })])
  vi.mocked(api.checkEmployeeList).mockImplementation(async (rows) => ({ rows: [...rows] }))
  await userEvent.type(screen.getByLabelText('English name'), 'Typed Name')
  const panel = within(screen.getByRole('form', { name: 'Set where this person is based' }))
  await userEvent.click(panel.getByRole('button', { name: 'Al Wathba 1' }))
  await userEvent.click(panel.getByRole('button', { name: 'Apply' }))
  await waitFor(() => expect(api.checkEmployeeList).toHaveBeenCalled())
  expect(vi.mocked(api.checkEmployeeList).mock.calls[0][0]).toMatchObject([{ name_en: 'Typed Name', site: 'al_wathba_1' }])
})

it('takes the first press on another row after a quick correction', async () => {
  open()
  await review([person(1), person(2)])
  vi.mocked(api.checkEmployeeList).mockReturnValue(new Promise(() => {}))
  await userEvent.type(within(screen.getByRole('group', { name: 'Department, unit and post of Person 1' })).getByLabelText('Home unit'), 'First')
  await userEvent.click(screen.getByRole('checkbox', { name: 'Select Person 2' }))
  expect(api.checkEmployeeList).toHaveBeenCalledOnce()
  expect(screen.getByRole('checkbox', { name: 'Select Person 2' })).toBeChecked()
})

it('does not send a half-made place when another window is opened', async () => {
  open()
  await review([person(1)])
  const post = within(screen.getByRole('group', { name: 'Department, unit and post of Person 1' })).getByLabelText('Home post')
  await userEvent.type(post, 'Gate')
  // The browser blurs the box but keeps it as the active one.
  fireEvent.blur(post)
  expect(api.checkEmployeeList).not.toHaveBeenCalled()
  expect(post).toHaveValue('Gate')
})

it('says how many were added when the last problem row is removed', async () => {
  open()
  await review([person(1), broken])
  vi.mocked(api.addEmployeeList).mockResolvedValue({ added: ['T0001'], skipped: [] })
  await userEvent.click(screen.getByRole('button', { name: 'Add 1 employee' }))
  await screen.findByText('1 employee added.')
  await userEvent.click(screen.getByRole('button', { name: 'Remove Person 2 from the list' }))
  expect(await screen.findByRole('heading', { name: '1 employee added' })).toBeInTheDocument()
})

it('points out a number that Sentinel has under another name', async () => {
  open()
  await review([person(1), person(3, { state: 'exists', notes: [{ code: 'other_name', detail: null }] })])
  expect(screen.getByText('This number is already in Sentinel and the names do not match. Check the number.')).toBeVisible()
})

it('keeps a typed department over the text in the site box when the panel sets the site', async () => {
  open()
  await review([person(1, { site: 'Security', state: 'fix', issues: [issue('site', 'misplaced', { belongs: 'department', move: 'move' })] })])
  vi.mocked(api.checkEmployeeList).mockImplementation(async (rows) => ({ rows: [...rows] }))
  const department = within(screen.getByRole('list')).getByLabelText('Home department')
  await userEvent.clear(department)
  await userEvent.type(department, 'Admin')
  const panel = within(screen.getByRole('form', { name: 'Set where this person is based' }))
  await userEvent.click(panel.getByRole('button', { name: 'Al Wathba 1' }))
  await userEvent.click(panel.getByRole('button', { name: 'Apply' }))
  await waitFor(() => expect(api.checkEmployeeList).toHaveBeenCalled())
  expect(vi.mocked(api.checkEmployeeList).mock.calls[0][0]).toMatchObject([{ site: 'al_wathba_1', department: 'Admin' }])
})

it('waits for the panel choices to be applied or cleared before adding', async () => {
  open()
  await review([person(1)])
  const panel = within(screen.getByRole('form', { name: 'Set where this person is based' }))
  await userEvent.click(panel.getByRole('button', { name: 'Al Wathba 1' }))
  expect(screen.getByRole('button', { name: 'Add 1 employee' })).toBeDisabled()
  expect(screen.getByText('Apply or clear the choices above before adding.')).toBeInTheDocument()
  await userEvent.click(panel.getByRole('button', { name: 'Al Wathba 1' }))
  expect(screen.getByRole('button', { name: 'Add 1 employee' })).toBeEnabled()
})

it('asks before losing pasted rows that were not checked yet', async () => {
  const { onClose } = open()
  await userEvent.type(screen.getByLabelText('Or paste rows from Excel'), 'T0001')
  await userEvent.click(screen.getByRole('button', { name: 'Back to employees' }))
  await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Stay on this page' }))
  expect(onClose).not.toHaveBeenCalled()
  expect(screen.getByLabelText('Or paste rows from Excel')).toHaveValue('T0001')
})

it.each(['other_name', 'names_not_compared'] as const)('lets a mistyped number of someone new be corrected (%s), also after the others were added', async (code) => {
  open()
  await review([person(1), person(3, { state: 'exists', notes: [{ code, detail: null }] }), person(4, { state: 'exists' })])
  vi.mocked(api.addEmployeeList).mockResolvedValue({ added: ['T0001'], skipped: [] })
  await userEvent.click(screen.getByRole('button', { name: 'Add 1 employee' }))
  await screen.findByText('1 employee added.')
  vi.mocked(api.checkEmployeeList).mockImplementation(async (rows) => ({ rows: rows.map((row) => ({ ...row, state: 'ready', notes: [] })) }))
  const number = screen.getByLabelText('Employee number')
  await userEvent.clear(number)
  await userEvent.type(number, 'T0033')
  await userEvent.click(screen.getByRole('button', { name: 'Save and check' }))
  expect(await screen.findByRole('button', { name: 'Add 1 employee' })).toBeEnabled()
  expect(vi.mocked(api.checkEmployeeList).mock.lastCall?.[0]).toMatchObject([{ row: 3, id: 'T0033' }])
})

it('empties the old post as soon as the row is moved to another unit', async () => {
  open()
  await review([person(1, { duty_unit: 'First', duty_post: 'Gate' })])
  vi.mocked(api.checkEmployeeList).mockImplementation(async (rows) => ({ rows: [...rows] }))
  const place = within(screen.getByRole('group', { name: 'Department, unit and post of Person 1' }))
  await userEvent.type(place.getByLabelText('Home unit'), 's')
  expect(place.getByLabelText('Home post')).toHaveValue('')
  await userEvent.type(place.getByLabelText('Home unit'), '{Backspace}')
  expect(place.getByLabelText('Home post')).toHaveValue('Gate')
  await userEvent.type(place.getByLabelText('Home unit'), ' Company{Enter}')
  await waitFor(() => expect(api.checkEmployeeList).toHaveBeenCalled())
  expect(vi.mocked(api.checkEmployeeList).mock.calls[0][0]).toMatchObject([{ duty_unit: 'First Company', duty_post: '' }])
})

it('names the sheets that were not read', async () => {
  open()
  vi.mocked(api.uploadEmployeeList).mockResolvedValue({ rows: [person(1)], headings_found: true, unused_headings: [], sheet: 'Wathba 1', other_sheets: ['Wathba 2'] })
  await userEvent.upload(document.querySelector<HTMLInputElement>('input[type=file]')!, new File(['x'], 'list.xlsx'))
  expect(await screen.findByText(/Only the sheet .*Wathba 1.* was read/)).toHaveTextContent('Wathba 2')
})

it('keeps posts that only missed their unit when the panel names it', async () => {
  open()
  const post = (row: number, name: string) => person(row, { duty_post: name, state: 'fix', issues: [issue('duty_unit', 'missing')] })
  await review([post(1, 'Gate'), post(2, 'Tower')])
  vi.mocked(api.checkEmployeeList).mockImplementation(async (rows) => ({ rows: [...rows] }))
  const panel = within(screen.getByRole('form', { name: 'Set where all 2 people are based' }))
  await userEvent.type(panel.getByLabelText('Home unit'), 'First')
  await userEvent.click(panel.getByRole('button', { name: 'Apply' }))
  await waitFor(() => expect(api.checkEmployeeList).toHaveBeenCalled())
  expect(vi.mocked(api.checkEmployeeList).mock.calls[0][0].map((row) => [row.duty_unit, row.duty_post])).toEqual([['First', 'Gate'], ['First', 'Tower']])
})

it('keeps someone whose number was taken meanwhile instead of calling them added', async () => {
  open()
  await review([person(1), person(2)])
  vi.mocked(api.addEmployeeList).mockResolvedValue({ added: ['T0001'], skipped: [person(2, { state: 'exists', notes: [{ code: 'other_name', detail: null }] })] })
  await userEvent.click(screen.getByRole('button', { name: 'Add 2 employees' }))
  expect(await screen.findByText('1 employee added.')).toBeInTheDocument()
  expect(screen.getByLabelText('Employee number')).toHaveValue('T0002')
})

it('does not say nobody was added when the answer to Add is lost', async () => {
  open()
  await review([person(1)])
  vi.mocked(api.addEmployeeList).mockRejectedValue(new TypeError('Failed to fetch'))
  await userEvent.click(screen.getByRole('button', { name: 'Add 1 employee' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('some people may already be saved')
  expect(screen.getByRole('button', { name: 'Add 1 employee' })).toBeDisabled()
  vi.mocked(api.checkEmployeeList).mockResolvedValue({ rows: [person(1, { state: 'exists' })] })
  await userEvent.click(screen.getByRole('button', { name: 'Check again' }))
  expect(await screen.findByText('1 person already in Sentinel, left unchanged')).toBeInTheDocument()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})

it('still changes only the ticked person after a check asks for a fix', async () => {
  open()
  await review([person(1), person(2)])
  await userEvent.click(screen.getByRole('checkbox', { name: 'Select Person 1' }))
  vi.mocked(api.checkEmployeeList).mockImplementation(async (rows) => ({ rows: rows.map((row) => row.row === 1 ? { ...row, state: 'fix', issues: [issue('duty_unit', 'missing')] } : row) }))
  await userEvent.type(within(screen.getByRole('group', { name: 'Department, unit and post of Person 1' })).getByLabelText('Home post'), 'Gate{Enter}')
  await screen.findByRole('heading', { name: '1 person needs fixing' })
  const panel = within(screen.getByRole('form', { name: 'Set where the selected person is based' }))
  await userEvent.click(panel.getByRole('button', { name: 'Al Wathba 1' }))
  await userEvent.click(panel.getByRole('button', { name: 'Apply' }))
  await waitFor(() => expect(api.checkEmployeeList).toHaveBeenCalledTimes(2))
  expect(vi.mocked(api.checkEmployeeList).mock.calls[1][0].map((row) => row.site)).toEqual(['al_wathba_1', 'al_wathba_2'])
})

it('keeps a unit typed on the row while a check moves that row to be fixed', async () => {
  open()
  await review([person(1)])
  let answer = (): void => {}
  vi.mocked(api.checkEmployeeList).mockImplementation((rows) => new Promise((resolve) => { answer = () => resolve({ rows: rows.map((row) => ({ ...row, state: 'fix', issues: [issue('duty_unit', 'missing')] })) }) }))
  const place = within(screen.getByRole('group', { name: 'Department, unit and post of Person 1' }))
  await userEvent.type(place.getByLabelText('Home post'), 'Gate{Enter}')
  await userEvent.type(place.getByLabelText('Home unit'), 'First')
  answer()
  await screen.findByRole('heading', { name: '1 person needs fixing' })
  await waitFor(() => expect(within(screen.getByRole('list')).getByLabelText('Home unit')).toHaveValue('First'))
  const unit = within(screen.getByRole('list')).getByLabelText('Home unit')
  await waitFor(() => expect(unit).toHaveFocus())
  await userEvent.keyboard(' company')
  expect(unit).toHaveValue('First company')
})

it('checks the people left after adding, since their problem may be gone', async () => {
  open()
  await review([person(2), person(3, { id: 'T0002', state: 'fix', issues: [issue('id', 'repeated', { detail: '2' })] })])
  vi.mocked(api.addEmployeeList).mockResolvedValue({ added: ['T0002'], skipped: [] })
  vi.mocked(api.checkEmployeeList).mockResolvedValue({ rows: [person(3, { id: 'T0002', state: 'exists' })] })
  await userEvent.click(screen.getByRole('button', { name: 'Add 1 employee' }))
  expect(await screen.findByText('1 person already in Sentinel, left unchanged')).toBeInTheDocument()
  expect(screen.queryByText('Row 2 already has this number.')).not.toBeInTheDocument()
})

it('includes someone listed under a used number when setting everyone', async () => {
  open()
  await review([person(1), person(3, { state: 'exists', notes: [{ code: 'other_name', detail: null }] }), person(4, { state: 'exists' })])
  const panel = within(screen.getByRole('form', { name: 'Set where all 2 people are based' }))
  await userEvent.click(panel.getByRole('button', { name: 'Loaned' }))
  await userEvent.click(panel.getByRole('button', { name: 'Apply' }))
  await waitFor(() => expect(api.checkEmployeeList).toHaveBeenCalled())
  expect(vi.mocked(api.checkEmployeeList).mock.calls[0][0].map((row) => row.site)).toEqual(['loaned', 'loaned', 'al_wathba_2'])
})

it('keeps the number box and its text when the list twin is added first', async () => {
  const { router } = open()
  await review([person(2), person(3, { id: 'T0002', state: 'fix', issues: [issue('id', 'repeated', { detail: '2' })] })])
  const number = screen.getByLabelText('Employee number')
  await userEvent.clear(number)
  await userEvent.type(number, 'T0012')
  vi.mocked(api.addEmployeeList).mockResolvedValue({ added: ['T0002'], skipped: [] })
  vi.mocked(api.checkEmployeeList).mockResolvedValueOnce({ rows: [person(3, { id: 'T0002', state: 'exists' })] })
  await userEvent.click(screen.getByRole('button', { name: 'Add 1 employee' }))
  await screen.findByText('1 person already in Sentinel, left unchanged')
  expect(screen.getByLabelText('Employee number')).toHaveValue('T0012')
  void router.navigate('/elsewhere')
  await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Stay on this page' }))
  vi.mocked(api.checkEmployeeList).mockResolvedValue({ rows: [person(3, { id: 'T0012' })] })
  await userEvent.click(screen.getByRole('button', { name: 'Save and check' }))
  expect(await screen.findByRole('button', { name: 'Add 1 employee' })).toBeEnabled()
  expect(vi.mocked(api.checkEmployeeList).mock.lastCall?.[0]).toMatchObject([{ row: 3, id: 'T0012' }])
})

it('keeps the post when the unit is only spelled differently', async () => {
  open()
  await review([person(1, { duty_unit: 'السرية الأولى', duty_post: 'البوابة' })])
  const panel = within(screen.getByRole('form', { name: 'Set where this person is based' }))
  await userEvent.type(panel.getByLabelText('Home unit'), 'السرية الاولى')
  await userEvent.click(panel.getByRole('button', { name: 'Apply' }))
  await waitFor(() => expect(api.checkEmployeeList).toHaveBeenCalled())
  expect(vi.mocked(api.checkEmployeeList).mock.calls[0][0]).toMatchObject([{ duty_post: 'البوابة' }])
})

it('keeps showing a box with typed text after its own problem is gone', async () => {
  open()
  const twin = person(3, { id: 'T0002', contact: '12', state: 'fix', issues: [issue('id', 'repeated', { detail: '2' }), issue('contact', 'invalid')] })
  await review([person(2), twin])
  const number = screen.getByLabelText('Employee number')
  await userEvent.clear(number)
  await userEvent.type(number, 'T0033')
  vi.mocked(api.checkEmployeeList).mockResolvedValue({ rows: [{ ...twin, issues: [twin.issues[1]] }] })
  await userEvent.click(screen.getByRole('button', { name: 'Remove Person 2 from the list' }))
  await waitFor(() => expect(screen.queryByText('Row 2 already has this number.')).not.toBeInTheDocument())
  expect(screen.getByLabelText('Employee number')).toHaveValue('T0033')
})

it('says that Loaned replaced the site the list gave', async () => {
  open()
  await review([person(1, { site: 'loaned', home_site: 'al_wathba_1', notes: [{ code: 'loaned_from', detail: 'al_wathba_1' }] })])
  expect(screen.getByText('Added as Loaned. Al Wathba 1 is kept as their home site.')).toBeInTheDocument()
})

it('leaves the cursor in the box being typed in when a check makes the row ready', async () => {
  open()
  const twin = person(3, { id: 'T0002', name_en: '', state: 'fix', issues: [issue('id', 'repeated', { detail: '2' }), issue('name_en', 'missing')] })
  await review([person(2), twin])
  let answer = (): void => {}
  vi.mocked(api.checkEmployeeList).mockImplementation(() => new Promise((resolve) => { answer = () => resolve({ rows: [person(3, { id: 'T0002' })] }) }))
  await userEvent.click(screen.getByRole('button', { name: 'Remove Person 2 from the list' }))
  await userEvent.type(screen.getByLabelText('English name'), 'Sal')
  answer()
  await screen.findByRole('heading', { name: '1 person ready to add' })
  expect(screen.getByLabelText('English name')).toHaveFocus()
  await userEvent.keyboard('em')
  expect(screen.getByLabelText('English name')).toHaveValue('Salem')
  expect(screen.getByLabelText('Employee number')).toHaveValue('T0002')
})

it('keeps the site someone comes from when the panel or the row editor sets them as loaned', async () => {
  open()
  await review([person(1, { site: 'al_wathba_1' }), person(2, { site: 'al_wathba_1' })])
  await userEvent.click(screen.getByRole('checkbox', { name: 'Select Person 1' }))
  const panel = within(screen.getByRole('form', { name: 'Set where the selected person is based' }))
  await userEvent.click(panel.getByRole('button', { name: 'Loaned' }))
  await userEvent.click(panel.getByRole('button', { name: 'Apply' }))
  await waitFor(() => expect(api.checkEmployeeList).toHaveBeenCalledTimes(1))
  await userEvent.click(await screen.findByRole('button', { name: 'Edit Person 2' }))
  await userEvent.click(within(screen.getByRole('table')).getByRole('button', { name: 'Loaned' }))
  await userEvent.click(screen.getByRole('button', { name: 'Save and check' }))
  await waitFor(() => expect(api.checkEmployeeList).toHaveBeenCalledTimes(2))
  expect(vi.mocked(api.checkEmployeeList).mock.calls[1][0].map((row) => [row.site, row.home_site])).toEqual([['loaned', 'al_wathba_1'], ['loaned', 'al_wathba_1']])
})

it('can untick someone who moved to the people to fix', async () => {
  open()
  await review([person(1), person(2)])
  await userEvent.click(screen.getByRole('checkbox', { name: 'Select Person 1' }))
  vi.mocked(api.checkEmployeeList).mockImplementation(async (rows) => ({ rows: rows.map((row) => row.row === 1 ? { ...row, state: 'fix', issues: [issue('duty_unit', 'missing')] } : row) }))
  await userEvent.type(within(screen.getByRole('group', { name: 'Department, unit and post of Person 1' })).getByLabelText('Home post'), 'Gate{Enter}')
  await screen.findByRole('heading', { name: '1 person needs fixing' })
  await userEvent.click(screen.getByRole('button', { name: 'Clear selection' }))
  expect(screen.getByRole('form', { name: 'Set where all 2 people are based' })).toBeInTheDocument()
})

it('suggests every place in use for a list, not only those of the staff its reader may choose', async () => {
  vi.mocked(api.listEmployeeSuggestions).mockResolvedValue([
    { department: 'Department X', duty_unit: 'Unit X', duty_post: 'Post X', position: null, position_ar: null },
  ])
  open()
  await review([person(1)])
  await waitFor(() => expect(document.querySelector('option[value="Unit X"]')).toBeInTheDocument())
  expect(document.querySelector('option[value="Department X"]')).toBeInTheDocument()
})
