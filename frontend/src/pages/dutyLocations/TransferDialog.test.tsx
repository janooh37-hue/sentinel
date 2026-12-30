/**
 * TransferDialog destination tests: the operator sets a destination per
 * employee, "apply to all" is a shortcut for the common mass move, and a row
 * without a unit blocks the whole letter.
 *
 * Uses the real English bundle so each row's inputs are labelled
 * "Destination unit for <name>" — unambiguous without index juggling. Note
 * getByLabelText does an exact match, so the bulk row's plain
 * "Destination unit" never collides with a row's longer label.
 */
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import i18n from 'i18next'
import type * as ReactRouter from 'react-router-dom'
import { toast } from '@/lib/toast'

const navigate = vi.hoisted(() => vi.fn())
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactRouter>()),
  useNavigate: () => navigate,
}))

import { api } from '@/lib/api'
import type * as ApiModule from '@/lib/api'
import { TransferDialog } from './TransferDialog'

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof ApiModule>()),
  api: { transferDuty: vi.fn() },
}))
vi.mock('@/lib/toast', () => ({ toast: { loading: vi.fn(() => 'loading-toast-id'), dismiss: vi.fn(), success: vi.fn(), error: vi.fn() } }))
vi.mock('./transferDefaults', () => ({
  loadTransferDefaults: () => ({ recipientId: null, managerId: null, cc: [] }),
  saveTransferDefaults: vi.fn(),
}))
vi.mock('@/components/application/fields/RecipientPickerField', () => ({ RecipientPickerField: () => null }))
vi.mock('@/components/application/fields/ManagerPickerField', () => ({ ManagerPickerField: () => null }))
vi.mock('@/components/application/fields/MultiRecipientPickerField', () => ({ MultiRecipientPickerField: () => null }))

const A = { id: 'G3309', name_en: 'Mohammed Saeed', name_ar: null, site: 'al_wathba_2', duty_unit: 'السرية الأولى', duty_post: 'البوابة الرئيسية' }
const B = { id: 'G4030', name_en: 'Saif Mubarak', name_ar: null, site: 'al_wathba_1', duty_unit: 'السرية الثانية', duty_post: 'التفتيش' }

beforeEach(() => {
  vi.mocked(api.transferDuty).mockResolvedValue({
    moved: ['G3309', 'G4030'], book_id: 7, ref: 'GB-1', document_id: 9,
  } as never)
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

function renderDialog(): void {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={qc}>
      <TransferDialog
        open
        employees={[A, B] as never}
        allEmployees={[A, B] as never}
        onOpenChange={() => {}}
        onTransferred={() => {}}
      />
    </QueryClientProvider>,
  )
}

const generateBtn = () => screen.getByRole('button', { name: /Generate General Book letter/ })

test('a row without a destination unit blocks the letter', async () => {
  const user = userEvent.setup()
  renderDialog()
  expect(generateBtn()).toBeDisabled()
  expect(
    screen.getByText('Choose a destination unit for every employee.'),
  ).toBeInTheDocument()

  // Fill only the first row — still blocked by the second.
  await user.type(screen.getByLabelText('Destination unit for Mohammed Saeed'), 'السرية الرابعة')
  expect(generateBtn()).toBeDisabled()
})

test('apply to all fills every row and a per-row edit overrides it', async () => {
  const user = userEvent.setup()
  renderDialog()

  await user.type(screen.getByLabelText('Destination unit'), 'السرية الرابعة')
  await user.type(screen.getByLabelText('Destination post'), 'البوابة الرئيسية')
  await user.click(screen.getByRole('button', { name: 'Apply to all' }))

  const rowA = screen.getByLabelText('Destination unit for Mohammed Saeed') as HTMLInputElement
  const rowB = screen.getByLabelText('Destination unit for Saif Mubarak') as HTMLInputElement
  expect(rowA.value).toBe('السرية الرابعة')
  expect(rowB.value).toBe('السرية الرابعة')
  expect(generateBtn()).toBeEnabled()

  // Override the second row — a swap into the first employee's old unit.
  await user.clear(rowB)
  await user.type(rowB, 'السرية الأولى')
  await user.type(screen.getByLabelText('Destination post for Saif Mubarak'), 'برج المراقبة')

  await user.click(generateBtn())
  await waitFor(() => expect(api.transferDuty).toHaveBeenCalled())
  expect(vi.mocked(api.transferDuty).mock.calls[0][0]).toEqual({
    moves: [
      { employee_id: 'G3309', to_unit: 'السرية الرابعة', to_post: 'البوابة الرئيسية' },
      { employee_id: 'G4030', to_unit: 'السرية الأولى', to_post: 'برج المراقبة' },
    ],
    recipient_id: null,
    manager_id: null,
    cc: null,
  })
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith(
    i18n.t('dutyLocations.transfer.success'),
    {
      id: 'loading-toast-id',
      duration: 8000,
      reference: 'GB-1',
      action: { label: i18n.t('dutyLocations.transfer.viewRecord'), onClick: expect.any(Function) },
    },
  ))
  expect(toast.loading).toHaveBeenCalledWith(i18n.t('dutyLocations.transfer.generating'))
  vi.mocked(toast.success).mock.calls[0][1]?.action?.onClick()
  expect(navigate).toHaveBeenCalledWith('/books/7')
})

test('one site for everyone moves only those who are elsewhere', async () => {
  const user = userEvent.setup()
  renderDialog()
  await user.selectOptions(screen.getByLabelText('Destination work site'), 'Al Wathba 1')
  await user.type(screen.getByLabelText('Destination unit'), 'السرية الثانية')
  await user.click(screen.getByRole('button', { name: 'Apply to all' }))
  expect(screen.getByLabelText('Destination work site for Mohammed Saeed')).toHaveDisplayValue('Al Wathba 1')
  await user.click(generateBtn())
  await waitFor(() => expect(api.transferDuty).toHaveBeenCalled())
  expect(vi.mocked(api.transferDuty).mock.calls[0][0].moves).toEqual([
    { employee_id: 'G3309', to_unit: 'السرية الثانية', to_post: null, to_site: 'al_wathba_1' },
    { employee_id: 'G4030', to_unit: 'السرية الثانية', to_post: null },
  ])
})

test('posts for everyone come only from the sites they will be at', async () => {
  const user = userEvent.setup()
  const at = (id: string, site: string, duty_post: string): object => ({ ...A, id, name_en: id, site, duty_unit: 'السرية الأولى', duty_post })
  const roster = [at('W1', 'al_wathba_1', 'One only'), at('W2', 'al_wathba_2', 'Two only'), at('S1', 'al_wathba_1', 'Shared'), at('S2', 'al_wathba_2', 'Shared')]
  const show = (moving: object[]): (() => string[]) => {
    cleanup()
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TransferDialog open employees={moving as never} allEmployees={roster as never} onOpenChange={() => {}} onTransferred={() => {}} />
      </QueryClientProvider>,
    )
    return () => [...document.getElementById(screen.getByLabelText('Destination post').getAttribute('list')!)!.children]
      .map((option) => option.getAttribute('value')!)
  }
  const alone = show([roster[0]!])
  await user.type(screen.getByLabelText('Destination unit'), 'السرية الأولى')
  expect(alone()).toEqual(['One only', 'Shared'])
  await user.selectOptions(screen.getByLabelText('Destination work site'), 'Al Wathba 2')
  expect(alone()).toEqual(['Two only', 'Shared'])
  const mixed = show([roster[0]!, roster[1]!])
  await user.type(screen.getByLabelText('Destination unit'), 'السرية الأولى')
  expect(mixed()).toEqual(['Shared'])
})

test('changing a row unit clears that row post', async () => {
  const user = userEvent.setup()
  renderDialog()
  const rowA = screen.getByLabelText('Destination unit for Mohammed Saeed')
  await user.type(rowA, 'السرية الرابعة')
  await user.type(screen.getByLabelText('Destination post for Mohammed Saeed'), 'البوابة الرئيسية')
  await user.clear(rowA)
  await user.type(rowA, 'السرية الثالثة')
  expect(
    (screen.getByLabelText('Destination post for Mohammed Saeed') as HTMLInputElement).value,
  ).toBe('')
})

test('a move without a book resolves the loading toast without a reference or action', async () => {
  vi.mocked(api.transferDuty).mockResolvedValue({
    moved: ['G3309', 'G4030'], book_id: null, ref: null, document_id: null,
  })
  const user = userEvent.setup()
  renderDialog()
  await user.type(screen.getByLabelText('Destination unit'), 'السرية الرابعة')
  await user.click(screen.getByRole('button', { name: 'Apply to all' }))
  await user.click(generateBtn())

  await waitFor(() => expect(toast.success).toHaveBeenCalledWith(
    i18n.t('dutyLocations.transfer.movedNoBook', { count: 2 }), { id: 'loading-toast-id' },
  ))
  expect(toast.loading).toHaveBeenCalledWith(i18n.t('dutyLocations.transfer.generating'))
})

test('a rejected transfer resolves the loading toast with an error', async () => {
  vi.mocked(api.transferDuty).mockRejectedValue(new Error('Transfer failed'))
  const user = userEvent.setup()
  renderDialog()
  await user.type(screen.getByLabelText('Destination unit'), 'السرية الرابعة')
  await user.click(screen.getByRole('button', { name: 'Apply to all' }))
  await user.click(generateBtn())

  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Something went wrong', { id: 'loading-toast-id' }))
  expect(toast.loading).toHaveBeenCalledWith(i18n.t('dutyLocations.transfer.generating'))
  expect(toast.success).not.toHaveBeenCalled()
})
