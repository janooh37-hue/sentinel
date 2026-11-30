import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'
import { useEffect, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError, api } from '@/lib/api'
import { ARMORY_EDIT_CAP, ARMORY_VIEW_CAP } from '@/lib/armory'
import i18n from '@/lib/i18n'
import { AuditPane } from './AuditPane'
import { renderAudit, testAccessory, testCandidate, testCount, testDiscrepancy, testSafe, testWitness } from './auditTestFixtures'

const caps = vi.hoisted(() => ({ view: true, edit: true }))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ has: (cap: string) => (
    (cap === ARMORY_VIEW_CAP && caps.view) || (cap === ARMORY_EDIT_CAP && caps.edit)
  ) }),
}))
vi.mock(import('@/lib/api'), async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    api: {
      ...actual.api,
      listArmoryDiscrepancies: vi.fn(),
      listArmoryCounts: vi.fn(),
      getArmoryCount: vi.fn(),
      listArmoryMovements: vi.fn(),
      listArmorySafes: vi.fn(),
      getArmoryMonthlyCountDraft: vi.fn(),
      listArmoryPeople: vi.fn(),
    },
  }
})

function LocationSearch() {
  const { search } = useLocation()
  return <output data-testid="search">{search}</output>
}

function mountDecisionAudit(href?: string) {
  let client!: QueryClient
  let rerender!: () => void
  function Harness() {
    const queryClient = useQueryClient()
    useEffect(() => { client = queryClient }, [queryClient])
    const [, setRevision] = useState(0)
    useEffect(() => { rerender = () => setRevision((revision) => revision + 1) }, [])
    return <AuditPane safeId={7} />
  }
  renderAudit(<Harness />, href)
  return { client, rerender }
}

async function openDecisionDraft(user: UserEvent) {
  await user.click(await screen.findByRole('button', { name: 'Record decision' }))
  const dialog = screen.getByRole('dialog')
  await user.click(screen.getByRole('radio', { name: 'Found' }))
  fireEvent.change(screen.getByLabelText('Decision note'), { target: { value: 'Unsaved decision' } })
  await user.click(await screen.findByRole('button', { name: /Test Witness/ }))
  expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
  return dialog
}

beforeEach(async () => {
  vi.resetAllMocks()
  caps.view = true
  caps.edit = true
  await i18n.changeLanguage('en')
  vi.mocked(api.listArmoryDiscrepancies).mockResolvedValue({
    items: [testDiscrepancy()], page: 1, page_size: 50, total: 1,
  })
  vi.mocked(api.listArmoryCounts).mockResolvedValue({ items: [], page: 1, page_size: 50, total: 0 })
  vi.mocked(api.listArmoryMovements).mockResolvedValue({ items: [], page: 1, page_size: 50, total: 0 })
  vi.mocked(api.getArmoryCount).mockResolvedValue(testCount)
  vi.mocked(api.listArmorySafes).mockResolvedValue([testSafe])
  vi.mocked(api.getArmoryMonthlyCountDraft).mockResolvedValue({
    safe: testSafe, month: '2025-02', snapshot_token: 'test-count-draft', items: [testAccessory],
  })
  vi.mocked(api.listArmoryPeople).mockResolvedValue([])
})

describe('AuditPane', () => {
  it('selects audit tabs with the keyboard and preserves unrelated URL parameters', async () => {
    const user = userEvent.setup()
    renderAudit(<><AuditPane safeId={7} /><LocationSearch /></>, '/holdings/armory?tab=audit&safe=7&extra=kept')

    const decisions = screen.getByRole('tab', { name: 'Decisions' })
    expect(decisions).toHaveAttribute('aria-selected', 'true')
    decisions.focus()
    await user.keyboard('{ArrowRight}')

    const counts = screen.getByRole('tab', { name: 'Counts' })
    expect(counts).toHaveFocus()
    expect(counts).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByTestId('search')).toHaveTextContent('tab=audit&safe=7&extra=kept&pane=counts')
    await waitFor(() => expect(api.listArmoryCounts).toHaveBeenCalledWith({ safe_id: 7, page: 1 }))

    await user.click(screen.getByRole('tab', { name: 'Movements' }))
    expect(screen.getByRole('tab', { name: 'Movements' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByTestId('search')).toHaveTextContent('pane=movements')
  })

  it('looks up a decision deep link regardless of the list status or safe', async () => {
    caps.edit = false
    vi.mocked(api.listArmoryDiscrepancies).mockImplementation(async (filters) => ({
      items: filters?.discrepancy_id === 51 ? [testDiscrepancy({ status: 'resolved' })] : [],
      page: 1, page_size: 50, total: filters?.discrepancy_id === 51 ? 1 : 0,
    }))
    renderAudit(<AuditPane safeId={8} />, '/holdings/armory?tab=audit&status=open&decision=51&safe=8')

    expect(await screen.findByText('TEST-A-01')).toBeVisible()
    expect(api.listArmoryDiscrepancies).toHaveBeenCalledWith({ discrepancy_id: 51, status: 'all' })
    expect(screen.getByRole('link', { name: 'TEST-CHECK-01' })).toHaveAttribute(
      'href', '/holdings/armory?tab=audit&pane=counts&count=42',
    )
  })

  it.each([
    ['list', '/holdings/armory?tab=audit'],
    ['detail', '/holdings/armory?tab=audit&decision=51'],
  ])('closes the decision draft when the discrepancies %s refresh returns 403', async (_, href) => {
    const user = userEvent.setup()
    vi.mocked(api.listArmoryPeople).mockResolvedValue([testCandidate(testWitness)])
    const { client, rerender } = mountDecisionAudit(href)
    const dialog = await openDecisionDraft(user)

    vi.mocked(api.listArmoryDiscrepancies).mockRejectedValueOnce(new ApiError(403, 'forbidden', 'Untranslated backend message'))
    void client.invalidateQueries({ queryKey: ['armory'] })

    expect(await screen.findByRole('alert', { hidden: true })).toHaveTextContent(/^Something went wrong$/)
    expect(dialog).not.toBeInTheDocument()
    act(rerender)
    expect(screen.getByRole('alert')).toHaveTextContent(/^Something went wrong$/)
    expect(screen.queryByLabelText('Decision note')).not.toBeInTheDocument()
    expect(screen.queryByText('Test Witness')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('button', { name: 'Record decision' })).toBeVisible()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('keeps the decision draft when the discrepancies list refresh returns 500', async () => {
    const user = userEvent.setup()
    vi.mocked(api.listArmoryPeople).mockResolvedValue([testCandidate(testWitness)])
    const { client, rerender } = mountDecisionAudit()
    client.setQueryDefaults(['armory'], { retryDelay: 0 })
    act(rerender)
    const dialog = await openDecisionDraft(user)

    vi.mocked(api.listArmoryDiscrepancies).mockRejectedValue(new ApiError(500, 'server_error', 'Untranslated backend message'))
    void client.invalidateQueries({ queryKey: ['armory'] })

    expect(await screen.findByRole('alert', { hidden: true })).toHaveTextContent(/^Something went wrong$/)
    expect(dialog).toBeVisible()
    expect(screen.getByLabelText('Decision note')).toHaveValue('Unsaved decision')
    expect(screen.getByText('Test Witness')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
  })

  it('shows open evidence but no decision action to a viewer', async () => {
    caps.edit = false
    renderAudit(<AuditPane safeId={null} />)

    expect(await screen.findByText('TEST-A-01')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Record decision' })).not.toBeInTheDocument()
  })

  it('explains why an editor cannot decide without rendering a decision action', async () => {
    vi.mocked(api.listArmoryDiscrepancies).mockResolvedValue({
      items: [testDiscrepancy({ can_decide: false })], page: 1, page_size: 50, total: 1,
    })
    renderAudit(<AuditPane safeId={null} />)

    expect(await screen.findByText('Needs a decision by a second authorised person.')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Record decision' })).not.toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('uses the requested decision status and keeps the safe filter', async () => {
    const user = userEvent.setup()
    renderAudit(<AuditPane safeId={7} />)

    expect(screen.getByRole('button', { name: 'Open' })).toHaveAttribute('aria-pressed', 'true')
    await user.click(screen.getByRole('button', { name: 'Resolved' }))
    await waitFor(() => expect(api.listArmoryDiscrepancies).toHaveBeenCalledWith({
      safe_id: 7, status: 'resolved', page: 1,
    }))
  })

  it('opens count details independently and links to the resulting finding', async () => {
    renderAudit(<AuditPane safeId={8} />, '/holdings/armory?tab=audit&pane=counts&count=43&safe=8')

    expect(await screen.findByText('Test Accessory')).toBeVisible()
    expect(api.getArmoryCount).toHaveBeenCalledWith(43)
    expect(screen.getByRole('link', { name: 'Discrepancy 51' })).toHaveAttribute(
      'href', '/holdings/armory?tab=audit&pane=decisions&decision=51',
    )
  })

  it('requires choosing a concrete safe before reading a count draft from All safes', async () => {
    const user = userEvent.setup()
    renderAudit(<AuditPane safeId={null} />, '/holdings/armory?tab=audit&pane=counts&safe=all')

    await user.click(screen.getByRole('button', { name: 'New monthly count' }))
    const chooser = await screen.findByRole('combobox', { name: 'Safe' })
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
    expect(api.getArmoryMonthlyCountDraft).not.toHaveBeenCalled()
    await user.selectOptions(chooser, '7')
    await user.click(screen.getByRole('button', { name: 'Next' }))

    expect(await screen.findByLabelText('Counted quantity')).toBeVisible()
    expect(api.getArmoryMonthlyCountDraft).toHaveBeenCalledExactlyOnceWith(7)
  })

  it('does not render a pane or fetch evidence for edit-only users', () => {
    caps.view = false
    renderAudit(<AuditPane safeId={7} />)

    expect(screen.queryByRole('tablist')).not.toBeInTheDocument()
    expect(api.listArmoryDiscrepancies).not.toHaveBeenCalled()
  })
})
