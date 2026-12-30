/**
 * The selection is a transfer basket, not a per-unit filter: it must survive
 * walking the unit rail, and the tray must let the operator review and drop
 * people who are no longer on screen.
 *
 * Uses the real English bundle (like DutyLocationsPage.completion.test.tsx), so
 * every row's accessible name is unique — no index juggling.
 */
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { api } from '@/lib/api'
import { DutyLocationsPage } from './DutyLocationsPage'

vi.mock('@/lib/api', () => ({ api: { lookupEmployees: vi.fn() } }))
vi.mock('@/lib/authContext', async (original) => ({
  ...(await original<object>()),
  useAuth: () => ({ user: { id: 7 } }),
}))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ has: (cap: string) => cap === 'documents.generate' || cap === 'documents.duty_transfer' }),
}))
vi.mock('./AssignPopover', () => ({ AssignPopover: () => null }))
vi.mock('./SupervisorDesignations', () => ({ SupervisorDesignations: () => null }))
vi.mock('./LeaveDigestPanel', () => ({ LeaveDigestPanel: () => null }))
vi.mock('./TransferDialog', () => ({ TransferDialog: () => null }))
// The section tabs read the session's capabilities; they have their own suite.
vi.mock('@/components/employees/EmployeesSectionTabs', () => ({ EmployeesSectionTabs: () => null }))
vi.mock('@/components/employees/useAttendanceAttention', () => ({
  useAttendanceAttention: () => ({ attention: null }),
}))

const ROSTER = [
  { id: 'G3309', name_en: 'Mohammed Saeed', name_ar: null, site: 'al_wathba_2', duty_unit: 'السرية الأولى', duty_post: 'البوابة الرئيسية' },
  { id: 'G3318', name_en: 'Omar Abdulrahman', name_ar: null, site: 'al_wathba_2', duty_unit: 'السرية الأولى', duty_post: 'برج المراقبة' },
  { id: 'G4030', name_en: 'Saif Mubarak', name_ar: null, site: 'al_wathba_2', duty_unit: 'السرية الثانية', duty_post: 'التفتيش' },
]

beforeEach(() => {
  vi.mocked(api.lookupEmployees).mockResolvedValue({ items: ROSTER, total: ROSTER.length } as never)
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

function renderPage(): QueryClient {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/duty-locations']}>
        <DutyLocationsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return qc
}

test('keeps the active chip in view in an overflowing RTL rail and names the search scope', async () => {
  const user = userEvent.setup()
  renderPage()
  const target = await screen.findByRole('button', { name: /السرية الثانية/ })
  const rail = target.parentElement!
  rail.dir = 'rtl'
  Object.defineProperties(rail, { scrollWidth: { value: 920 }, clientWidth: { value: 320 } })
  const reveal = vi.spyOn(target, 'scrollIntoView')
  await user.click(target)
  expect(target).toHaveAttribute('aria-pressed', 'true')
  expect(reveal).toHaveBeenCalledWith(expect.objectContaining({ inline: 'nearest' }))
  const search = screen.getByRole('searchbox', { name: /السرية الثانية/ })
  await user.type(search, 'Mohammed')
  expect(screen.getByText('No matching employees.')).toBeVisible()
  expect(screen.queryByText('Mohammed Saeed')).toBeNull()
})

test('selection survives switching units and the tray drops an off-screen pick', async () => {
  const user = userEvent.setup()
  renderPage()

  // Two picks in السرية الأولى (the first populated unit, shown by default).
  await user.click(await screen.findByLabelText('Select Mohammed Saeed'))
  await user.click(screen.getByLabelText('Select Omar Abdulrahman'))
  expect(screen.getByRole('button', { name: /2 selected/ })).toBeInTheDocument()

  // Walk the rail — the basket must NOT be cleared.
  await user.click(screen.getByRole('button', { name: /السرية الثانية/ }))
  await screen.findByLabelText('Select Saif Mubarak')
  expect(screen.getByRole('button', { name: /2 selected/ })).toBeInTheDocument()

  // Add one from this unit: 3 people across 2 units.
  await user.click(screen.getByLabelText('Select Saif Mubarak'))
  const counter = screen.getByRole('button', { name: /3 selected/ })
  expect(counter).toHaveAccessibleName(/2 units/)

  // Review the whole basket, grouped by current unit.
  await user.click(counter)
  const panel = screen.getByTestId('duty-selection-panel')
  expect(within(panel).getByText('G3309')).toBeInTheDocument()
  expect(within(panel).getByText('G4030')).toBeInTheDocument()
  expect(within(panel).getByText('السرية الأولى')).toBeInTheDocument()
  expect(within(panel).getByText('السرية الثانية')).toBeInTheDocument()

  // Drop someone from the unit we are NOT standing in.
  await user.click(
    within(panel).getByRole('button', { name: 'Remove Mohammed Saeed from the selection' }),
  )
  await waitFor(() =>
    expect(within(screen.getByTestId('duty-selection-panel')).queryByText('G3309')).toBeNull(),
  )
  expect(screen.getByRole('button', { name: /2 selected/ })).toBeInTheDocument()
})

test('each site and the female staff list their own people under the same unit names', async () => {
  const at = (id: string, site: string, duty_unit: string | null, more: object = {}): object =>
    ({ id, name_en: id, name_ar: null, site, duty_unit, duty_post: null, status: 'Active', ...more })
  const items = [
    at('W1', 'al_wathba_1', 'السرية الثانية'),
    at('W2', 'al_wathba_2', 'السرية الثانية'),
    at('F1', 'al_wathba_1', 'العنصر النسائي', { works_with: 'السرية الثانية' }),
    at('F2', 'al_wathba_2', 'العنصر النسائي'),
  ]
  vi.mocked(api.lookupEmployees).mockResolvedValue({ items, total: items.length } as never)
  const user = userEvent.setup()
  renderPage()
  const listed = (): string[] => screen.queryAllByRole('checkbox').map((box) => box.getAttribute('aria-label')!.slice(-2))
  const company = (): HTMLElement => screen.getByRole('button', { name: /السرية الثانية/ })

  expect(await screen.findByRole('tab', { name: /Al Wathba 1/ })).toHaveAccessibleName('Al Wathba 1 1')
  expect(listed()).toEqual(['W1'])
  await user.click(screen.getByLabelText('Select W1'))
  await user.click(screen.getByRole('tab', { name: /Al Wathba 2/ }))
  expect(company()).toHaveTextContent('السرية الثانية1')
  expect(listed()).toEqual(['W2'])
  await user.click(screen.getByLabelText('Select W2'))

  await user.click(screen.getByRole('tab', { name: /Female Staff/ }))
  expect(listed()).toEqual(['F2'])
  await user.click(company())
  expect(listed()).toEqual(['F1'])

  // Same company, two sites: two places in the basket.
  await user.click(screen.getByRole('button', { name: /2 selected.*2 units/ }))
  const panel = screen.getByTestId('duty-selection-panel')
  expect(panel).toHaveTextContent(/Al Wathba 1 · السرية الثانيةW1.*Al Wathba 2 · السرية الثانيةW2/)
})

test('moving someone to the other site does not switch the tab', async () => {
  const person = (id: string, site: string): object =>
    ({ id, name_en: id, name_ar: null, site, duty_unit: 'السرية الأولى', duty_post: null, status: 'Active' })
  const roster = (site: string): never => ({ items: [person('P1', site), person('P2', 'al_wathba_2')], total: 2 }) as never
  vi.mocked(api.lookupEmployees).mockResolvedValue(roster('al_wathba_2'))
  const client = renderPage()
  await screen.findByLabelText('Select P1')
  vi.mocked(api.lookupEmployees).mockResolvedValue(roster('al_wathba_1'))
  await act(() => client.invalidateQueries({ queryKey: ['employees'] }))
  await waitFor(() => expect(screen.queryByLabelText('Select P1')).not.toBeInTheDocument())
  expect(screen.getByRole('tab', { name: /Al Wathba 2/ })).toHaveAttribute('aria-selected', 'true')
  expect(screen.getByLabelText('Select P2')).toBeInTheDocument()
})

test('renders mobile roster cards with always-visible 44px edit targets below md', async () => {
  const spy = vi.spyOn(window, 'matchMedia').mockImplementation(
    (query) =>
      ({
        matches: query === '(max-width: 767px)',
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }) as unknown as MediaQueryList,
  )
  try {
    renderPage()
    const checkbox = await screen.findByLabelText('Select Mohammed Saeed')
    expect(checkbox).toBeInTheDocument()
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
    const editButtons = screen.getAllByRole('button', { name: /assign \/ edit duty location/i })
    expect(editButtons.length).toBeGreaterThan(0)
    expect(editButtons[0]).toHaveClass('min-h-[44px]', 'min-w-[44px]')
  } finally {
    spy.mockRestore()
  }
})
