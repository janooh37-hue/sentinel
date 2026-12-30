import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import i18n from 'i18next'

import ar from '@/locales/ar.json'

import { api } from '@/lib/api'
import type { DutyTransferResult } from '@/lib/api'
import { DutyLocationsPage } from './DutyLocationsPage'

vi.mock('@/lib/authContext', async (original) => ({
  ...(await original<object>()),
  useAuth: () => ({ user: { id: 7 } }),
}))

const DOCUMENT_RESULT = {
  book_id: 42,
  ref: '1/12/GSSG/106',
  document_id: 9,
  moved: ['G3309'],
}
const TWO_PERSON_DOCUMENT_RESULT = {
  ...DOCUMENT_RESULT,
  moved: ['G3309', 'G3310'],
}
const NO_BOOK_RESULT = {
  book_id: null,
  ref: null,
  document_id: null,
  moved: ['G3309'],
}
const REPLACEMENT_RESULT = {
  book_id: 84,
  ref: '2/13/GSSG/107',
  document_id: 10,
  moved: ['G3309'],
}

vi.mock('@/lib/api', () => ({
  api: {
    lookupEmployees: vi.fn(),
  },
}))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ has: (cap: string) => cap === 'documents.generate' || cap === 'documents.duty_transfer' }),
}))
vi.mock('./UnitRail', () => ({ UnitRail: () => <div data-testid="unit-rail" /> }))
// The section tabs read the session's capabilities; they have their own suite.
vi.mock('@/components/employees/EmployeesSectionTabs', () => ({ EmployeesSectionTabs: () => null }))
vi.mock('@/components/employees/useAttendanceAttention', () => ({
  useAttendanceAttention: () => ({ attention: null }),
}))
vi.mock('./AssignPopover', () => ({ AssignPopover: () => null }))
vi.mock('./SupervisorDesignations', () => ({ SupervisorDesignations: () => null }))
vi.mock('./LeaveDigestPanel', () => ({ LeaveDigestPanel: () => null }))
vi.mock('./RosterTable', () => ({
  RosterTable: ({ onToggle }: { onToggle: (id: string, on: boolean) => void }) => (
    <button type="button" onClick={() => onToggle('G3309', true)}>
      Select employee
    </button>
  ),
}))
vi.mock('./TransferDialog', () => ({
  TransferDialog: ({
    open,
    onOpenChange,
    onTransferred,
  }: {
    open: boolean
    onOpenChange: (open: boolean) => void
    onTransferred: (result: DutyTransferResult) => void
  }) =>
    open ? (
      <div data-testid="transfer-dialog">
        <button type="button" onClick={() => onTransferred(DOCUMENT_RESULT)}>
          Complete document transfer
        </button>
        <button type="button" onClick={() => onTransferred(TWO_PERSON_DOCUMENT_RESULT)}>
          Complete two-person transfer
        </button>
        <button type="button" onClick={() => onTransferred(NO_BOOK_RESULT)}>
          Complete no-book transfer
        </button>
        <button type="button" onClick={() => onTransferred(REPLACEMENT_RESULT)}>
          Complete replacement transfer
        </button>
        <button type="button" onClick={() => onOpenChange(false)}>
          Cancel transfer
        </button>
      </div>
    ) : null,
}))
vi.mock('@/components/books/SavedRecordActions', () => ({
  SavedRecordActions: ({
    bookId,
    refNumber,
    detail,
  }: {
    bookId: number
    refNumber: string
    detail?: string
  }) => (
    <div data-testid="saved-actions">
      saved:{bookId}:{refNumber}
      {detail && <span data-testid="saved-detail">{detail}</span>}
    </div>
  ),
}))

const mockedApi = vi.mocked(api)

function renderPage(): void {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/duty-locations']}>
        <DutyLocationsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

async function openTransfer(): Promise<void> {
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: 'Select employee' }))
  await user.click(screen.getByRole('button', { name: /^(Transfer selected|نقل المحدد)/ }))
}

beforeEach(async () => {
  await i18n.addResourceBundle('ar', 'translation', ar, true, true)
  await i18n.changeLanguage('en')
  mockedApi.lookupEmployees.mockResolvedValue({
    items: [{ id: 'G3309', name_en: 'Employee One', name_ar: null, site: 'al_wathba_2', duty_unit: 'GSSG', duty_post: null }],
    total: 1,
  } as never)
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  void i18n.changeLanguage('en')
})

describe('DutyLocationsPage transfer completion', () => {
  it('clears selection and renders saved actions for a document result', async () => {
    renderPage()
    await openTransfer()

    await userEvent.click(screen.getByRole('button', { name: 'Complete document transfer' }))

    expect(screen.queryByRole('button', { name: /transfer/i })).not.toBeInTheDocument()
    expect(screen.getByTestId('saved-actions')).toHaveTextContent('saved:42:1/12/GSSG/106')
  })

  it('clears selection and actions for a no-book result', async () => {
    renderPage()
    await openTransfer()

    await userEvent.click(screen.getByRole('button', { name: 'Complete document transfer' }))
    expect(screen.getByTestId('saved-actions')).toBeInTheDocument()

    await openTransfer()
    await userEvent.click(screen.getByRole('button', { name: 'Complete no-book transfer' }))

    expect(screen.queryByRole('button', { name: /transfer/i })).not.toBeInTheDocument()
    expect(screen.queryByTestId('saved-actions')).not.toBeInTheDocument()
  })

  it('replaces prior actions with a later document result and preserves them on cancel', async () => {
    renderPage()
    await openTransfer()
    await userEvent.click(screen.getByRole('button', { name: 'Complete document transfer' }))

    await openTransfer()
    await userEvent.click(screen.getByRole('button', { name: 'Complete replacement transfer' }))
    expect(screen.getByTestId('saved-actions')).toHaveTextContent('saved:84:2/13/GSSG/107')

    await openTransfer()
    await userEvent.click(screen.getByRole('button', { name: 'Cancel transfer' }))
    expect(screen.getByTestId('saved-actions')).toHaveTextContent('saved:84:2/13/GSSG/107')
  })
  it('renders the Arabic dual completion detail for a two-person transfer', async () => {
    await i18n.changeLanguage('ar')
    renderPage()
    await openTransfer()

    await userEvent.click(screen.getByRole('button', { name: 'Complete two-person transfer' }))

    expect(screen.getByTestId('saved-detail')).toHaveTextContent('تم نقل موظفين اثنين')
  })

})
