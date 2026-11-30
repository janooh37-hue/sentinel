import { act, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useRef, useState } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'

import { api, ApiError } from '@/lib/api'
import i18n from '@/lib/i18n'
import { BulkReturnDialog } from './BulkReturnDialog'
import { candidates, firearmLine, issue, otherIssue, otherSafe, renderArmory, returnPosting, roundsLine, slingLine, testSafe, testShift } from './shiftFixtures'

const caps = vi.hoisted(() => ({ view: true, edit: true }))
vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({
  has: (cap: string) => cap === 'armory.view' ? caps.view : caps.edit,
  isLoading: false,
}) }))
vi.mock('@/lib/authContext', () => ({ useAuth: () => ({ user: { id: 1, email: 'armorer@example.test', employee_id: 'T-0001' }, status: 'authed' }) }))

const saved = [{ posting: returnPosting, assignment: issue }]

beforeEach(async () => {
  vi.restoreAllMocks()
  caps.view = true
  caps.edit = true
  await i18n.changeLanguage('en')
  vi.spyOn(api, 'getArmoryShift').mockResolvedValue(testShift)
  vi.spyOn(api, 'listArmoryPeople').mockResolvedValue(candidates)
})

function mount() {
  const onSaved = vi.fn()
  function ReturnHost() {
    const [open, setOpen] = useState(true)
    const opener = useRef<HTMLButtonElement>(null)
    return <>
      <button ref={opener} type="button" onClick={() => setOpen(true)}>Open test return</button>
      <BulkReturnDialog open={open} safeId={testSafe.id} onOpenChange={setOpen} onSaved={onSaved} returnFocusRef={opener} />
    </>
  }
  const { client } = renderArmory(<ReturnHost />)
  return { onSaved, client }
}

it('rejects ambiguous suffixes and posts just the explicitly scanned line in a ready record', async () => {
  const post = vi.spyOn(api, 'createArmoryBulkReturn').mockResolvedValue(saved)
  const { onSaved } = mount()
  const user = userEvent.setup()
  const scanner = await screen.findByRole('textbox', { name: 'Scan or type a return serial' })
  const first = screen.getByRole('checkbox', { name: /TEST-R-0001/ })
  const second = screen.getByRole('checkbox', { name: /TEST-S-0001/ })
  expect(first).not.toBeChecked()
  expect(second).not.toBeChecked()
  expect(screen.getByRole('spinbutton', { name: 'Rounds returned' })).toHaveValue(null)
  await user.type(scanner, '0001{Enter}')
  expect(screen.getByRole('alert')).toHaveTextContent('More than one match. Enter the full serial.')
  expect(first).not.toBeChecked()
  expect(second).not.toBeChecked()
  expect(post).not.toHaveBeenCalled()
  await user.clear(scanner)
  await user.type(scanner, 'test-r-0001{Enter}')
  expect(first).toBeChecked()
  expect(second).not.toBeChecked()
  expect(screen.getByText('of', { exact: false, selector: 'p[role=status]' })).toHaveTextContent('1 of 2 records ready. Unconfirmed items stay out.')
  await user.click(screen.getByRole('button', { name: 'Record 1 return' }))
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith(saved))
  expect(post).toHaveBeenCalledExactlyOnceWith({ safe_id: 1, records: [{
    assignment_id: 10, witness_employee_id: null,
    lines: [{ assignment_line_id: 101, expected_remaining_qty: 1, returned_qty: 1, condition: 'ok', shortfall: null }],
  }] })
})

it('holds zero rounds until the shortfall and independent witness are fully recorded', async () => {
  const post = vi.spyOn(api, 'createArmoryBulkReturn').mockResolvedValue(saved)
  mount()
  const user = userEvent.setup()
  const amount = await screen.findByRole('spinbutton', { name: 'Rounds returned' })
  await user.type(amount, '0')
  expect(amount).toHaveValue(0)
  expect(screen.getByRole('button', { name: 'Record returns' })).toBeDisabled()
  await user.selectOptions(screen.getByRole('combobox', { name: 'Reason' }), 'other')
  const reference = screen.getByRole('textbox', { name: 'Reference' })
  await user.type(reference, 'A--')
  await user.type(screen.getByRole('textbox', { name: 'Describe the reason' }), 'Test note')
  const witness = await screen.findByRole('button', { name: /Test Witness/ })
  expect(screen.queryByRole('button', { name: /Test Armorer|Test Guard One/ })).not.toBeInTheDocument()
  await user.click(witness)
  expect(screen.getByRole('button', { name: 'Record returns' })).toBeDisabled()
  expect(post).not.toHaveBeenCalled()
  await user.clear(reference)
  await user.type(reference, 'TEST-A1')
  await user.click(screen.getByRole('button', { name: 'Record 1 return' }))
  await waitFor(() => expect(post).toHaveBeenCalledExactlyOnceWith({ safe_id: 1, records: [{
    assignment_id: 10, witness_employee_id: 'T-0003', lines: [{
      assignment_line_id: 102, expected_remaining_qty: 9, returned_qty: 0, condition: null,
      shortfall: { reason: 'other', reference: 'TEST-A1', note: 'Test note' },
    }],
  }] }))
})

it('keeps shortfall evidence while the rounds count is cleared and holds the record until the count is entered again', async () => {
  const post = vi.spyOn(api, 'createArmoryBulkReturn').mockResolvedValue(saved)
  mount()
  const user = userEvent.setup()
  await user.click(await screen.findByRole('checkbox', { name: /TEST-R-0001/ }))
  const amount = screen.getByRole('spinbutton', { name: 'Rounds returned' })
  await user.type(amount, '2')
  await user.selectOptions(screen.getByRole('combobox', { name: 'Reason' }), 'other')
  await user.type(screen.getByRole('textbox', { name: 'Reference' }), 'TEST-INC-42')
  await user.type(screen.getByRole('textbox', { name: 'Describe the reason' }), 'Test note')
  await user.clear(amount)

  expect(screen.getByRole('combobox', { name: 'Reason' })).toHaveValue('other')
  expect(screen.getByRole('textbox', { name: 'Reference' })).toHaveValue('TEST-INC-42')
  expect(screen.getByRole('textbox', { name: 'Describe the reason' })).toHaveValue('Test note')
  expect(screen.getByRole('button', { name: 'Record returns' })).toBeDisabled()
  expect(post).not.toHaveBeenCalled()

  await user.type(amount, '3')
  await user.click(await screen.findByRole('button', { name: /Test Witness/ }))
  await user.click(screen.getByRole('button', { name: 'Record 1 return' }))
  await waitFor(() => expect(post).toHaveBeenCalledExactlyOnceWith({ safe_id: 1, records: [{
    assignment_id: 10, witness_employee_id: 'T-0003', lines: [
      { assignment_line_id: 101, expected_remaining_qty: 1, returned_qty: 1, condition: 'ok', shortfall: null },
      { assignment_line_id: 102, expected_remaining_qty: 9, returned_qty: 3, condition: null, shortfall: { reason: 'other', reference: 'TEST-INC-42', note: 'Test note' } },
    ],
  }] }))
})

it('records only the ready return and keeps the unfinished shortfall open after refresh', async () => {
  const load = vi.mocked(api.getArmoryShift)
  load.mockResolvedValueOnce(testShift).mockResolvedValue({ ...testShift, safes: [{
    ...testShift.safes[0], out: [issue],
  }] })
  const [readyLine] = otherIssue.lines
  const post = vi.spyOn(api, 'createArmoryBulkReturn').mockResolvedValue([{
    assignment: { ...otherIssue, state: 'ended', lines: [{ ...readyLine, remaining_qty: 0 }] },
    posting: {
      ...returnPosting, related_posting_id: otherIssue.id, witness: null, person: otherIssue.holder.employee, discrepancy_ids: [],
      lines: [{
        ...returnPosting.lines[0], item: readyLine.item, qty: 1, stock_delta: 1, serial_id: readyLine.serial_id,
        serial_code: readyLine.serial_code, before_on_hand: 0, after_on_hand: 1, assignment_line_id: readyLine.id,
        remaining_before: 1, condition: 'ok',
      }],
    },
  }])
  const { onSaved } = mount()
  const user = userEvent.setup()
  await user.click(await screen.findByRole('checkbox', { name: /TEST-S-0001/ }))
  await user.click(screen.getByRole('checkbox', { name: /TEST-R-0001/ }))
  await user.type(screen.getByRole('spinbutton', { name: 'Rounds returned' }), '2')
  await user.selectOptions(screen.getByRole('combobox', { name: 'Reason' }), 'incident')
  await user.type(screen.getByRole('textbox', { name: 'Reference' }), 'TEST-INC-42')
  await user.click(screen.getByRole('button', { name: 'Record 1 return' }))
  await waitFor(() => expect(screen.queryByRole('checkbox', { name: /TEST-S-0001/ })).not.toBeInTheDocument())
  expect(post).toHaveBeenCalledExactlyOnceWith({ safe_id: 1, records: [{
    assignment_id: 11, witness_employee_id: null,
    lines: [{ assignment_line_id: 111, expected_remaining_qty: 1, returned_qty: 1, condition: 'ok', shortfall: null }],
  }] })
  expect(screen.queryByRole('dialog', { name: 'Bulk return' })).toBeInTheDocument()
  expect(screen.getByRole('spinbutton', { name: 'Rounds returned' })).toHaveValue(2)
  expect(screen.getByRole('textbox', { name: 'Reference' })).toHaveValue('TEST-INC-42')
  expect(screen.getByRole('checkbox', { name: /TEST-R-0001/ })).toBeChecked()
  expect(screen.getByText('Confirmed returns recorded.', { selector: '[role=status]' })).toBeInTheDocument()
  expect(onSaved).not.toHaveBeenCalled()
})

it('refetches on 409 and retains only the still-matching confirmation without auto retry', async () => {
  const load = vi.mocked(api.getArmoryShift)
  load.mockResolvedValueOnce(testShift).mockResolvedValue({ ...testShift, safes: [{
    ...testShift.safes[0],
    out: [{ ...issue, lines: [firearmLine, { ...roundsLine, remaining_qty: 0 }, slingLine] }],
  }] })
  const post = vi.spyOn(api, 'createArmoryBulkReturn')
    .mockRejectedValueOnce(new ApiError(409, 'armory_stale_return', 'Backend-only message'))
    .mockResolvedValueOnce(saved)
  mount()
  const user = userEvent.setup()
  await user.click(await screen.findByRole('checkbox', { name: /TEST-R-0001/ }))
  await user.click(screen.getByRole('button', { name: 'All 9' }))
  await user.click(screen.getByRole('button', { name: 'Record 1 return' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('This record changed since you opened it.')
  await waitFor(() => expect(screen.queryByRole('spinbutton', { name: 'Rounds returned' })).not.toBeInTheDocument())
  expect(load).toHaveBeenCalledTimes(2)
  expect(post).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('checkbox', { name: /TEST-R-0001/ })).toBeChecked()
  await user.click(screen.getByRole('button', { name: 'Record 1 return' }))
  await waitFor(() => expect(post).toHaveBeenLastCalledWith({ safe_id: 1, records: [{
    assignment_id: 10, witness_employee_id: null,
    lines: [{ assignment_line_id: 101, expected_remaining_qty: 1, returned_qty: 1, condition: 'ok', shortfall: null }],
  }] }))
})

it('keeps staged shortfall evidence for review when the outstanding rounds change and posts it only after reconfirmation', async () => {
  const staged = { ...issue, lines: [{ ...roundsLine, remaining_qty: 3 }] }
  const refreshed = { ...staged, lines: [{ ...roundsLine, remaining_qty: 2 }] }
  vi.mocked(api.getArmoryShift)
    .mockResolvedValueOnce({ ...testShift, safes: [{ ...testShift.safes[0], out: [staged] }] })
    .mockResolvedValue({ ...testShift, safes: [{ ...testShift.safes[0], out: [refreshed] }] })
  const post = vi.spyOn(api, 'createArmoryBulkReturn')
    .mockRejectedValueOnce(new ApiError(409, 'armory_stale_return', 'Backend-only message'))
    .mockResolvedValueOnce(saved)
  const { onSaved } = mount()
  const user = userEvent.setup()
  await user.type(await screen.findByRole('spinbutton', { name: 'Rounds returned' }), '1')
  await user.selectOptions(screen.getByRole('combobox', { name: 'Reason' }), 'other')
  await user.type(screen.getByRole('textbox', { name: 'Reference' }), 'TEST-INCIDENT')
  await user.type(screen.getByRole('textbox', { name: 'Describe the reason' }), 'Test count verified')
  await user.click(await screen.findByRole('button', { name: /Test Witness/ }))
  await user.click(screen.getByRole('button', { name: 'Record 1 return' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('This record changed since you opened it.')
  await screen.findByRole('button', { name: 'All 2' })

  expect(screen.getByRole('spinbutton', { name: 'Rounds returned' })).toHaveValue(1)
  expect(screen.getByRole('combobox', { name: 'Reason' })).toHaveValue('other')
  expect(screen.getByRole('textbox', { name: 'Reference' })).toHaveValue('TEST-INCIDENT')
  expect(screen.getByRole('textbox', { name: 'Describe the reason' })).toHaveValue('Test count verified')
  expect(screen.getByRole('spinbutton', { name: 'Rounds returned' })).toHaveAccessibleDescription(/confirm this line again/i)
  expect(screen.getByText('A line changed. Review it and confirm it again.')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Record returns' })).toBeDisabled()
  expect(post).toHaveBeenCalledTimes(1)

  await user.click(screen.getByRole('button', { name: 'Confirm this count' }))
  await user.click(await screen.findByRole('button', { name: 'Record 1 return' }))
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith(saved))
  expect(post).toHaveBeenCalledTimes(2)
  expect(post).toHaveBeenLastCalledWith({ safe_id: 1, records: [{
    assignment_id: 10, witness_employee_id: 'T-0003', lines: [{
      assignment_line_id: 102, expected_remaining_qty: 2, returned_qty: 1, condition: null,
      shortfall: { reason: 'other', reference: 'TEST-INCIDENT', note: 'Test count verified' },
    }],
  }] })
})

it('cannot scan active returns from a different safe', async () => {
  vi.mocked(api.getArmoryShift).mockResolvedValue({ ...testShift, safes: [testShift.safes[0], {
    ...testShift.safes[0], safe: otherSafe, out: [{ ...issue, id: 12, safe: otherSafe, lines: [{ ...firearmLine, id: 112, serial_id: 3, serial_code: 'TEST-B-0001' }] }],
  }] })
  mount()
  const user = userEvent.setup()
  const scanner = await screen.findByRole('textbox', { name: 'Scan or type a return serial' })
  await user.type(scanner, 'TEST-B-0001{Enter}')
  expect(screen.getByRole('alert')).toHaveTextContent('That serial is not in these return records.')
  expect(screen.queryByRole('checkbox', { name: /TEST-B-0001/ })).not.toBeInTheDocument()
  expect(api.getArmoryShift).toHaveBeenCalledWith(1)
})

it('does not open or fetch for an edit-only principal', () => {
  caps.view = false
  mount()
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(api.getArmoryShift).not.toHaveBeenCalled()
})

it('drops the draft and the chosen witness when the witness list refresh returns 403', async () => {
  const people = vi.mocked(api.listArmoryPeople)
  const post = vi.spyOn(api, 'createArmoryBulkReturn')
  let deny: (error: Error) => void = () => {}
  const { client } = mount()
  const user = userEvent.setup()
  await user.type(await screen.findByRole('spinbutton', { name: 'Rounds returned' }), '0')
  await user.selectOptions(screen.getByRole('combobox', { name: 'Reason' }), 'other')
  await user.type(screen.getByRole('textbox', { name: 'Reference' }), 'TEST-A1')
  await user.type(screen.getByRole('textbox', { name: 'Describe the reason' }), 'Test note')
  const witness = await screen.findByRole('button', { name: /Test Witness/ })
  // A background refresh of the cached witness list is still open when the witness is chosen.
  const calls = people.mock.calls.length
  people.mockReturnValueOnce(new Promise((_, reject) => { deny = reject }))
  void client.invalidateQueries({ predicate: query => query.queryKey[2] === 'people' })
  await waitFor(() => expect(people).toHaveBeenCalledTimes(calls + 1))
  await user.click(witness)
  deny(new ApiError(403, 'forbidden', 'Untranslated backend message'))

  expect(await screen.findByRole('alert')).toHaveTextContent(/^Something went wrong$/)
  expect(screen.queryByText('Test Witness')).not.toBeInTheDocument()
  expect(screen.queryByRole('spinbutton', { name: 'Rounds returned' })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /Record/ })).not.toBeInTheDocument()
  expect(post).not.toHaveBeenCalled()
})

it('requires reconfirmation when an unposted line changes after a successful partial return', async () => {
  const refreshed = { ...issue, lines: [firearmLine, { ...roundsLine, remaining_qty: 8 }, slingLine] }
  const returned = [{
    assignment: { ...refreshed, lines: [firearmLine, { ...roundsLine, remaining_qty: 0 }, slingLine] },
    posting: { ...returnPosting, lines: [{ ...returnPosting.lines[0], remaining_before: 8 }] },
  }]
  let finishRefresh!: (shift: typeof testShift) => void
  const refresh = new Promise<typeof testShift>(resolve => { finishRefresh = resolve })
  const load = vi.mocked(api.getArmoryShift)
    .mockResolvedValueOnce(testShift)
    .mockReturnValueOnce(refresh)
    .mockResolvedValue({ ...testShift, safes: [{ ...testShift.safes[0], out: [returned[0].assignment] }] })
  const [readyLine] = otherIssue.lines
  const post = vi.spyOn(api, 'createArmoryBulkReturn').mockResolvedValueOnce([{
    assignment: { ...otherIssue, state: 'ended', lines: [{ ...readyLine, remaining_qty: 0 }] },
    posting: {
      ...returnPosting, related_posting_id: otherIssue.id, witness: null, person: otherIssue.holder.employee, discrepancy_ids: [],
      lines: [{
        ...returnPosting.lines[0], item: readyLine.item, qty: 1, stock_delta: 1, serial_id: readyLine.serial_id,
        serial_code: readyLine.serial_code, before_on_hand: 0, after_on_hand: 1, assignment_line_id: readyLine.id,
        remaining_before: 1, condition: 'ok',
      }],
    },
  }]).mockResolvedValueOnce(returned)
  const { onSaved } = mount()
  const user = userEvent.setup()
  await user.click(await screen.findByRole('checkbox', { name: /TEST-S-0001/ }))
  await user.type(screen.getByRole('spinbutton', { name: 'Rounds returned' }), '2')
  await user.selectOptions(screen.getByRole('combobox', { name: 'Reason' }), 'incident')
  await user.click(await screen.findByRole('button', { name: /Test Witness/ }))

  // The rounds have a witness but are not ready without a shortfall reference.
  const partialPost = screen.getByRole('button', { name: 'Record 1 return' })
  await user.click(partialPost)
  await waitFor(() => expect(load).toHaveBeenCalledTimes(2))
  expect(partialPost).toBeDisabled()
  expect(screen.queryByText('Confirmed returns recorded.')).not.toBeInTheDocument()
  expect(post).toHaveBeenCalledExactlyOnceWith({ safe_id: 1, records: [{
    assignment_id: 11, witness_employee_id: null,
    lines: [{ assignment_line_id: 111, expected_remaining_qty: 1, returned_qty: 1, condition: 'ok', shortfall: null }],
  }] })

  await act(async () => finishRefresh({ ...testShift, safes: [{ ...testShift.safes[0], out: [refreshed] }] }))
  await screen.findByText('Confirmed returns recorded.', { selector: '[role=status]' })
  expect(screen.getByRole('dialog', { name: 'Bulk return' })).toBeVisible()
  expect(screen.getByRole('spinbutton', { name: 'Rounds returned' })).toHaveValue(2)
  await user.type(screen.getByRole('textbox', { name: 'Reference' }), 'TEST-INC-42')
  expect(screen.queryByText('A line changed. Review it and confirm it again.')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Record returns' })).toBeDisabled()
  expect(post).toHaveBeenCalledTimes(1)
  expect(onSaved).not.toHaveBeenCalled()

  await user.click(screen.getByRole('button', { name: 'Confirm this count' }))
  await user.click(screen.getByRole('button', { name: 'Record 1 return' }))
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith(returned))
  expect(post).toHaveBeenCalledTimes(2)
  expect(post).toHaveBeenNthCalledWith(2, { safe_id: 1, records: [{
    assignment_id: 10, witness_employee_id: 'T-0003', lines: [{
      assignment_line_id: 102, expected_remaining_qty: 8, returned_qty: 2, condition: null,
      shortfall: { reason: 'incident', reference: 'TEST-INC-42', note: null },
    }],
  }] })
})
