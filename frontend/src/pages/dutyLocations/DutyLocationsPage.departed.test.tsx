/**
 * Resigned, Terminated and Transferred staff leave the unit structure: they sit
 * in their own rail groups after Unassigned, are not counted as assigned or in
 * any unit, and cannot be selected or posted.
 *
 * Uses the real English and Arabic bundles.
 */
import type { ReactNode } from 'react'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import i18n from 'i18next'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import ar from '@/locales/ar.json'
import { api } from '@/lib/api'
import { DutyLocationsPage } from './DutyLocationsPage'

vi.mock('@/lib/api', () => ({ api: { lookupEmployees: vi.fn() } }))
vi.mock('@/lib/authContext', async (original) => ({
  ...(await original<object>()),
  useAuth: () => ({ user: { id: 7 } }),
}))
const grants = new Set<string>()
vi.mock('@/components/shell/CapabilityGate', () => ({
  CapabilityGate: ({ cap, children }: { cap: string; children: ReactNode }) =>
    grants.has(cap) ? children : null,
}))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ has: (cap: string) => cap === 'documents.generate' || cap === 'documents.duty_transfer' }),
}))
vi.mock('./AssignPopover', () => ({ AssignPopover: () => null }))
vi.mock('./SupervisorDesignations', () => ({ SupervisorDesignations: () => <div data-testid="supervisors" /> }))
vi.mock('./LeaveDigestPanel', () => ({ LeaveDigestPanel: () => <div data-testid="leave-digest" /> }))
vi.mock('./TransferDialog', () => ({ TransferDialog: () => null }))
// The section tabs read the session's capabilities; they have their own suite.
vi.mock('@/components/employees/EmployeesSectionTabs', () => ({ EmployeesSectionTabs: () => null }))
vi.mock('@/components/employees/useAttendanceAttention', () => ({
  useAttendanceAttention: () => ({ attention: null }),
}))

const UNIT = 'السرية الأولى'
const ROSTER = [
  { id: 'G1', name_en: 'Working One', name_ar: null, duty_unit: UNIT, duty_post: 'Gate', status: 'Active' },
  { id: 'G2', name_en: 'Loaned Two', name_ar: null, duty_unit: UNIT, duty_post: 'Gate', status: 'Loaned' },
  { id: 'G3', name_en: 'Unplaced Three', name_ar: null, duty_unit: null, duty_post: null, status: 'Active' },
  // Not yet cleared server-side: the status alone keeps them out of the unit.
  { id: 'G4', name_en: 'Resigned Four', name_ar: null, duty_unit: UNIT, duty_post: 'Gate', status: 'Resigned' },
  { id: 'G5', name_en: 'Terminated Five', name_ar: null, duty_unit: null, duty_post: null, status: 'Terminated' },
  { id: 'G6', name_en: 'Transferred Six', name_ar: null, duty_unit: null, duty_post: null, status: 'Transferred' },
].map((person) => ({ ...person, site: 'al_wathba_2' }))

beforeEach(async () => {
  grants.add('settings.edit')
  await i18n.addResourceBundle('ar', 'translation', ar, true, true)
  await i18n.changeLanguage('en')
  vi.mocked(api.lookupEmployees).mockResolvedValue({ items: ROSTER, total: ROSTER.length } as never)
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  void i18n.changeLanguage('en')
})

function renderPage(): void {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/duty-locations']}>
        <DutyLocationsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

function railLabels(): string[] {
  return within(screen.getByRole('navigation', { name: /^(Units|الوحدات)$/ }))
    .getAllByRole('button')
    .map((button) => button.textContent ?? '')
}

test('people on the second page of the roster are listed too', async () => {
  const firstPage = Array.from({ length: 500 }, (_, index) => ({
    id: `G4${index}`, name_en: `First Page ${index}`, name_ar: null, site: 'al_wathba_2',
    duty_unit: 'السرية الثانية', duty_post: null, status: 'Active',
  }))
  const secondPage = [
    ...Array.from({ length: 41 }, (_, index) => ({
      id: `G5${index}`, name_en: `Second Page ${index}`, name_ar: null, site: 'al_wathba_2',
      duty_unit: UNIT, duty_post: null, status: 'Active',
    })),
    { id: 'G599', name_en: 'Late Forty Two', name_ar: null, site: 'al_wathba_2', duty_unit: UNIT, duty_post: 'Gate', status: 'Active' },
  ]
  vi.mocked(api.lookupEmployees).mockImplementation(async ({ offset = 0 } = {}) =>
    ({ items: offset === 0 ? firstPage : secondPage, total: 542, limit: 500, offset }) as never)
  renderPage()

  const unitButton = await screen.findByRole('button', { name: new RegExp(`${UNIT}42`) })
  await userEvent.click(unitButton)
  expect(await screen.findByLabelText('Select Late Forty Two')).toBeInTheDocument()
  expect(railLabels()).toContain('السرية الثانية500')
  expect(api.lookupEmployees).toHaveBeenCalledWith({ limit: 500, offset: 500 })
})

test('a failed later roster page shows the load error and no partial roster', async () => {
  const firstPage = Array.from({ length: 500 }, (_, index) => ({
    id: `G4${index}`, name_en: `First Page ${index}`, name_ar: null,
    duty_unit: UNIT, duty_post: null, status: 'Active',
  }))
  vi.mocked(api.lookupEmployees)
    .mockResolvedValueOnce({ items: firstPage, total: 542, limit: 500, offset: 0 } as never)
    .mockRejectedValueOnce(new Error('page 2 failed'))
  renderPage()

  expect(await screen.findByRole('alert')).toHaveTextContent(/Couldn't load the roster/)
  expect(screen.queryByLabelText('Select First Page 0')).not.toBeInTheDocument()
  expect(api.lookupEmployees).toHaveBeenCalledWith({ limit: 500, offset: 500 })
})
test('people past the first page of the roster are listed too', async () => {
  const late = { id: 'T0012', name_en: 'Late Seven', name_ar: null, duty_unit: 'العنصر النسائي', duty_post: null, status: 'Active' }
  vi.mocked(api.lookupEmployees).mockImplementation(async ({ offset = 0 } = {}) =>
    ({ items: offset === 0 ? ROSTER : [late], total: ROSTER.length + 1 }) as never)
  renderPage()
  await userEvent.click(await screen.findByRole('tab', { name: 'Female Staff 1' }))
  expect(await screen.findByLabelText('Select Late Seven')).toBeInTheDocument()
})

test('female staff are listed by position, highest first, with their post', async () => {
  const woman = (id: string, position_ar: string | null, duty_post: string | null, position: string | null = null): object =>
    ({ id, name_en: id, name_ar: null, position, position_ar, duty_unit: 'العنصر النسائي', duty_post, status: 'Active' })
  vi.mocked(api.lookupEmployees).mockResolvedValue({
    items: [
      woman('T1', null, 'Gate'), woman('T2', 'حارس امن', 'Gate'), woman('T3', 'كاتبة', null),
      woman('T4', 'مشرفة', 'Desk'), woman('T5', null, null, 'Security Guard'), woman('T6', 'رئيس قسم النزيلات', 'Desk'),
    ],
    total: 6,
  } as never)
  renderPage()
  await screen.findByLabelText('Select T6')
  const order = (): string[] => screen.getAllByRole('checkbox').map((box) => box.getAttribute('aria-label')!.slice(-2))
  expect(order()).toEqual(['T6', 'T4', 'T2', 'T5', 'T3', 'T1'])
  expect(screen.getByText('Head of the Female Inmates Section')).toBeInTheDocument()
  expect(screen.getByText('No position set')).toBeInTheDocument()
  expect(screen.getAllByText('Security Guard')).toHaveLength(1)
  expect(screen.getAllByText('Desk')).toHaveLength(2)
  await act(async () => { await i18n.changeLanguage('ar') })
  expect(screen.getByText('رئيس قسم النزيلات')).toBeInTheDocument()
  expect(screen.getByRole('tab', { name: 'العنصر النسائي 6' })).toBeInTheDocument()
})

test('female staff keep their saved English position, beside others of the same rank', async () => {
  const woman = (id: string, position_ar: string, position: string | null): object =>
    ({ id, name_en: id, name_ar: null, position, position_ar, duty_unit: 'العنصر النسائي', duty_post: null, status: 'Active' })
  vi.mocked(api.lookupEmployees).mockResolvedValue({
    items: [
      woman('T1', 'حارس أمن', 'Security Guard'), woman('T2', 'مشرف', 'Shift Supervisor'), woman('T3', 'مشرف', null),
      woman('T4', 'مشرف', 'shift  supervisor'), woman('T5', 'مشرف', 'Supervisor'),
    ],
    total: 5,
  } as never)
  renderPage()
  await screen.findByLabelText('Select T1')
  const order = (): string[] => screen.getAllByRole('checkbox').map((box) => box.getAttribute('aria-label')!.slice(-2))
  expect(order()).toEqual(['T2', 'T4', 'T3', 'T5', 'T1'])
  for (const title of ['Shift Supervisor', 'Supervisor', 'Security Guard']) expect(screen.getAllByText(title)).toHaveLength(1)
  await act(async () => { await i18n.changeLanguage('ar') })
  expect(order()).toEqual(['T2', 'T3', 'T4', 'T5', 'T1'])
  expect(screen.getAllByText('مشرف')).toHaveLength(1)
})

test('departed staff get their own groups after Unassigned and leave the tallies', async () => {
  renderPage()

  await screen.findByLabelText('Select Working One')
  expect(screen.queryByLabelText('Select Resigned Four')).not.toBeInTheDocument()
  expect(railLabels().slice(-3)).toEqual(['Unassigned1', 'Ended service2', 'Transferred1'])
  expect(railLabels().find((label) => label.startsWith(UNIT))).toBe(`${UNIT}2`)
  expect(screen.getByText('Assigned: 2 / 3')).toBeInTheDocument()
  expect(screen.getByText('Unassigned: 1')).toBeInTheDocument()
})

test('female staff who leave stay in their own section', async () => {
  const left = { id: 'T9', name_en: 'Left Nine', name_ar: null, site: 'al_wathba_2', duty_unit: null, unit_left: 'العنصر النسائي', duty_post: null, status: 'Resigned' }
  vi.mocked(api.lookupEmployees).mockResolvedValue({ items: [...ROSTER, left], total: ROSTER.length + 1 } as never)
  renderPage()
  await userEvent.click(await screen.findByRole('button', { name: /Ended service/ }))
  expect(screen.queryByText('Left Nine')).not.toBeInTheDocument()
  await userEvent.click(screen.getByRole('tab', { name: /Female Staff/ }))
  expect(await screen.findByText('Left Nine')).toBeInTheDocument()
})

test('a duty operator without settings access sees the roster but not supervisor settings', async () => {
  grants.clear()
  renderPage()
  await screen.findByLabelText('Select Working One')
  expect(screen.queryByTestId('leave-digest')).not.toBeInTheDocument()
  expect(screen.queryByTestId('supervisors')).not.toBeInTheDocument()
})

test('a departed group is read-only and has no unit panels', async () => {
  const user = userEvent.setup()
  renderPage()

  expect(await screen.findByTestId('supervisors')).toBeInTheDocument()
  expect(screen.getByTestId('leave-digest')).toBeInTheDocument()
  await user.click(await screen.findByRole('button', { name: /Ended service/ }))
  expect(screen.getByText('Resigned Four')).toBeInTheDocument()
  expect(screen.getByText('Terminated Five')).toBeInTheDocument()
  expect(screen.getByText('Resigned')).toBeInTheDocument()
  expect(screen.getByText('Terminated')).toBeInTheDocument()
  expect(screen.getByText('2 employees')).toBeInTheDocument()
  expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Assign / edit duty location' })).not.toBeInTheDocument()
  expect(screen.queryByTestId('supervisors')).not.toBeInTheDocument()
  expect(screen.queryByTestId('leave-digest')).not.toBeInTheDocument()

  await user.click(screen.getByRole('button', { name: /^Transferred/ }))
  expect(screen.getByText('Transferred Six')).toBeInTheDocument()
  expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
})

test('names the departed groups in Arabic', async () => {
  await i18n.changeLanguage('ar')
  renderPage()

  await screen.findByRole('button', { name: /منتهي الخدمة/ })
  expect(railLabels().slice(-2)).toEqual(['منتهي الخدمة2', 'منقول1'])
})
