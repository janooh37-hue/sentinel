/**
 * EmployeeDetailPage — structural tests for the profile-as-file layout.
 *
 *  - Edit wiring: clicking the ID-card edit button navigates to the edit page
 *  - Default tab: the chip row starts on 'profile'
 *  - Search only leaves the profile on activation or Ctrl+K
 *  - Gaps card: missing_fields from the detail response are passed through
 *  - Time sheet: the ID card's own span reaches the per-employee export
 *
 * Children are stubbed — component internals are covered by their own suites.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { afterEach, beforeEach, vi, test, expect } from 'vitest'
import { AuthContext } from '@/lib/authContext'
import userEvent from '@testing-library/user-event'
import { KeyboardShortcutsProvider } from '@/lib/keyboardShortcuts'

const { mockHasCapability, mockLanguage } = vi.hoisted(() => ({
  mockHasCapability: vi.fn<(cap: string) => boolean>(() => true),
  mockLanguage: { current: 'en' },
}))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ has: mockHasCapability }),
}))

function LocationProbe() {
  const location = useLocation()
  const navigate = useNavigate()
  return (
    <>
      <output data-testid="location">{location.pathname}{location.search}</output>
      <button type="button" onClick={() => navigate(-1)}>back</button>
    </>
  )
}
 



vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: mockLanguage.current } }),
}))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), loading: vi.fn() } }))
vi.mock('@/lib/api', () => ({
  ApiError: class ApiError extends Error {
    readonly status: number
    constructor(status: number) {
      super()
      this.status = status
    }
  },
  api: {
    getEmployeeDetail: vi.fn(),
    listEmployeeNotes: vi.fn().mockResolvedValue({ items: [] }),
    createEmployeeNote: vi.fn(),
    listEmployeeAbsenceEpisodes: vi.fn(),
    getVault: vi.fn(),
    updateEmployee: vi.fn(),
    fetchTimesheetEmployeeExport: vi.fn(),
    documentDownloadUrl: vi.fn(
      (documentId: number, format: 'docx' | 'pdf') =>
        `/api/v1/documents/${documentId}/download?format=${format}`,
    ),
  },
  apiErrorMessage: (e: unknown) => String(e),
}))
vi.mock('@/lib/employeeRecents', () => ({
  recordRecentEmployee: vi.fn(),
}))
vi.mock('./EmployeeIdCard', () => ({
  EmployeeIdCard: ({
    onEdit,
    onChangeStatus,
    onTimesheet,
  }: {
    onEdit: () => void
    onChangeStatus?: () => void
    onTimesheet: (args: { year: number; month: number; months: 1 | 2 }) => void
  }) => (
    <>
      <button onClick={onEdit}>employee.card.edit</button>
      <button onClick={onChangeStatus}>employee.status</button>
      <button onClick={() => onTimesheet({ year: 2026, month: 3, months: 2 })}>card-timesheet</button>
    </>
  ),
}))
vi.mock('./EmployeeGapsCard', () => ({
  EmployeeGapsCard: ({ missing, onFix }: { missing: string[]; onFix: () => void }) => (
    <><ul>{missing.map((f) => <li key={f}>employee.field.{f}</li>)}</ul>
      <button type="button" onClick={() => onFix()}>complete-now</button></>
  ),
}))
vi.mock('./EmployeeTabChips', () => ({
  EmployeeTabChips: ({ active, counts, onChange }: {
    active: string
    counts: { documents: number | null; leaves: string; absences: number | null }
    onChange: (tab: string) => void
  }) => (
    <>
      <div
        data-testid="tab-chips"
        data-active={active}
        data-documents={counts.documents === null ? '' : String(counts.documents)}
        data-leaves={counts.leaves}
        data-absences={counts.absences}
      />
      <button type="button" onClick={() => onChange('documents')}>change-tab</button>
    </>
  ),
}))
vi.mock('./tabs/DocumentsTab', () => ({
  DocumentsTab: ({
    onPreviewDocs,
  }: {
    onPreviewDocs: (docs: { id: number; name: string }[], index?: number) => void
  }) => (
    <button
      type="button"
      onClick={() => onPreviewDocs([{ id: 73, name: 'Leave application' }])}
    >
      open-document-preview
    </button>
  ),
}))
vi.mock('./tabs/ProfileTab', () => ({ ProfileTab: () => null }))
vi.mock('./tabs/LeavesTab', () => ({ LeavesTab: () => null }))
vi.mock('./tabs/ViolationsTab', () => ({
  ViolationsTab: ({
    openId,
    onOpenConsumed,
  }: {
    openId?: number | null
    onOpenConsumed?: () => void
  }) => (
    <button data-testid="violations-tab" data-open-id={openId ?? ''} onClick={onOpenConsumed}>
      violation-target
    </button>
  ),
}))
vi.mock('./tabs/ActivityTab', () => ({ ActivityTab: () => null }))
vi.mock('./tabs/AttendanceTab', () => ({
  AttendanceTab: ({ employeeId, isSelf = false }: { employeeId: string; isSelf?: boolean }) => (
    <div data-testid="attendance-tab" data-employee-id={employeeId} data-is-self={String(isSelf)} />
  ),
}))
vi.mock('./tabs/UniformTab', () => ({ UniformTab: () => <div data-testid="uniform-tab" /> }))
vi.mock('@/components/ui/document-viewer-dialog', () => ({
  DocumentViewerDialog: ({
    items,
    startIndex,
    onClose,
  }: {
    items: Array<{
      name: string
      kind: string
      pdfBase64Url?: string
      openUrl?: string
      downloadUrl: string
    }>
    startIndex?: number
    onClose: () => void
  }) => (
    <section
      data-testid="document-viewer"
      data-name={items[0]?.name}
      data-kind={items[0]?.kind}
      data-pdf-base64-url={items[0]?.pdfBase64Url}
      data-open-url={items[0]?.openUrl}
      data-download-url={items[0]?.downloadUrl}
      data-start-index={startIndex}
    >
      <button type="button" onClick={onClose}>close-preview</button>
    </section>
  ),
}))
vi.mock('./tabs/MessagesTab', () => ({ MessagesTab: () => null }))

import { ApiError, api } from '@/lib/api'
import { EmployeeDetailPage } from './EmployeeDetailPage'

const detail = {
  employee: { id: 'G100', name_en: 'John Doe', name_ar: 'جون دو', status: 'Active', has_photo: false },
  stats: { documents: 3, leaves_taken_days: 5, violations: 0, ledger_count: 2 },
  recent_documents: [],
  recent_leaves: [],
  recent_violations: [],
  recent_activity: [],
  recent_sms: [],
  missing_fields: [],
  completeness: { filled: 10, tracked: 14 },
}

function renderPage(initialEntry = '/employees/G100', previous: string[] = [], linkedEmployeeId: string | null = null,
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  return render(
    <QueryClientProvider client={client}>
      <AuthContext.Provider value={{
        user: linkedEmployeeId ? {
          id: 1, email: 'self@example.com', employee_id: linkedEmployeeId, name_en: 'Omar Ali',
          name_ar: null, position: null, department: null, photo_url: null, role: 'operator',
          status: 'active', is_admin: false, is_manager: false, has_signature: false,
          idle_lock_seconds: 300, lock_layout: 'default', scoped_role: null,
        } : null,
        status: linkedEmployeeId ? 'authed' : 'anon',
        login: vi.fn(), logout: vi.fn(), refetch: vi.fn(), setUser: vi.fn(),
      }}>
      <MemoryRouter initialEntries={[...previous, initialEntry]} initialIndex={previous.length}>
        <Routes>
          <Route path="/employees/:id" element={<KeyboardShortcutsProvider><EmployeeDetailPage /></KeyboardShortcutsProvider>} />
          <Route path="/employees" element={<div>lookup-page</div>} />
          <Route path="/employees/:id/edit" element={<div>employee-edit-page</div>} />
        </Routes>
        <LocationProbe />
      </MemoryRouter>
      </AuthContext.Provider>
    </QueryClientProvider>
  )
}

// FILE-LEVEL hooks: vitest registers these at collection, so they wrap every
// test below whatever their position in the file. They are here, above the
// first one, so that is visible rather than inferred.
//
// The save-as path builds an object URL and clicks a real anchor; jsdom has
// neither, and a real anchor click navigates.
beforeEach(() => {
  mockLanguage.current = 'en'
  mockHasCapability.mockReturnValue(true)
  vi.mocked(api.getVault).mockResolvedValue({
    employee_id: 'G100',
    folders: { uae_id: [], passport: [], other: [], leaves: [], violations: [], profile_pdfs: [] },
  } as never)

  URL.createObjectURL = vi.fn(() => 'blob:sheet') as unknown as typeof URL.createObjectURL
  URL.revokeObjectURL = vi.fn()
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

test('changing tabs replaces history instead of adding an entry', async () => {
  vi.mocked(api.getEmployeeDetail).mockResolvedValue(detail as never)
  renderPage('/employees/G100', ['/employees'])
  await screen.findByTestId('tab-chips')
  fireEvent.click(screen.getByRole('button', { name: 'change-tab' }))
  expect(screen.getByTestId('location')).toHaveTextContent('/employees/G100?tab=documents')
  fireEvent.click(screen.getByRole('button', { name: 'back' }))
  expect(await screen.findByText('lookup-page')).toBeInTheDocument()
})

test('Tab stays on the profile until the directory link is activated', async () => {
  const user = userEvent.setup()
  vi.mocked(api.getEmployeeDetail).mockResolvedValue(detail as never)
  renderPage()
  const link = await screen.findByRole('link', { name: 'employees.lookup.searchDirectory' })
  await user.tab()
  expect(link).toHaveFocus()
  expect(screen.getByTestId('location')).toHaveTextContent('/employees/G100')
  await user.keyboard('{Enter}')
  expect(await screen.findByText('lookup-page')).toBeInTheDocument()
})

test('the note and pin survive a failed save, directory search and Back until a successful retry', async () => {
  const user = userEvent.setup()
  vi.mocked(api.getEmployeeDetail).mockResolvedValue(detail as never)
  const save = vi.mocked(api.createEmployeeNote).mockRejectedValueOnce(new ApiError(503, 'OFFLINE', ''))
    .mockResolvedValueOnce({
      id: 1, employee_id: 'G100', body: 'Call after 4', pinned: true, author_name: 'Staff',
      created_at: '2026-01-01T12:00:00Z', updated_at: '2026-01-01T12:00:00Z', can_delete: true,
    })
  renderPage()
  const field = () => screen.findByRole('textbox', { name: 'employees.notes.title' })
  await user.type(await field(), 'Call after 4')
  await user.click(screen.getByRole('checkbox', { name: 'employees.notes.pinNew' }))
  await user.click(screen.getByRole('button', { name: 'employees.notes.add' }))
  await user.click(screen.getByRole('link', { name: 'employees.lookup.searchDirectory' }))
  await screen.findByText('lookup-page')
  await user.click(screen.getByRole('button', { name: 'back' }))
  expect(await field()).toHaveValue('Call after 4')
  expect(screen.getByRole('checkbox', { name: 'employees.notes.pinNew' })).toBeChecked()
  await user.click(screen.getByRole('button', { name: 'employees.notes.add' }))
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
  expect(save).toHaveBeenLastCalledWith('G100', { body: 'Call after 4', pinned: true })
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'employees.notes.title' })).toHaveValue(''))
})

test('a refused profile refresh removes the unfinished note and its unload warning', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  vi.mocked(api.getEmployeeDetail).mockResolvedValue(detail as never)
  renderPage('/employees/G100', [], null, client)
  try {
    await userEvent.type(await screen.findByRole('textbox', { name: 'employees.notes.title' }), 'Private')
    vi.mocked(api.getEmployeeDetail).mockRejectedValueOnce(new ApiError(403, 'FORBIDDEN', ''))
    await client.invalidateQueries({ queryKey: ['employee-detail'] })
    await waitFor(() => expect(screen.queryByDisplayValue('Private')).toBeNull())
    const leave = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(leave)
    expect(leave.defaultPrevented).toBe(false)
    await client.invalidateQueries({ queryKey: ['employee-detail'] })
    expect(await screen.findByRole('textbox', { name: 'employees.notes.title' })).toHaveValue('')
  } finally {
    client.clear()
  }
})

test('Ctrl+K opens the directory without having to focus the link', async () => {
  vi.mocked(api.getEmployeeDetail).mockResolvedValue(detail as never)
  renderPage()
  await screen.findByTestId('tab-chips')
  fireEvent.keyDown(document, { key: 'k', ctrlKey: true })
  expect(await screen.findByText('lookup-page')).toBeInTheDocument()
})

test('a 503 offers retry on the requested tab rather than claiming the file is missing', async () => {
  vi.mocked(api.getEmployeeDetail).mockRejectedValueOnce(new ApiError(503, 'UNAVAILABLE', ''))
    .mockResolvedValueOnce(detail as never)
  renderPage('/employees/G100?tab=documents')
  expect(await screen.findByRole('alert')).toHaveTextContent('employees.activity.employeeLoadError')
  fireEvent.click(screen.getByRole('button', { name: 'common.retry' }))
  expect(await screen.findByTestId('tab-chips')).toHaveAttribute('data-active', 'documents')
})

test('a missing employee gets the not-found page', async () => {
  vi.mocked(api.getEmployeeDetail).mockRejectedValueOnce(new ApiError(404, 'NOT_FOUND', ''))
  renderPage()
  expect(await screen.findByRole('heading', { name: 'notFound.title' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'common.retry' })).not.toBeInTheDocument()
})

test('a viewer cannot start editing from the gaps sidebar', async () => {
  mockHasCapability.mockImplementation((cap) => cap === 'employees.view')
  vi.mocked(api.getEmployeeDetail).mockResolvedValue({ ...detail, missing_fields: ['nationality'] } as never)
  renderPage()
  await screen.findByTestId('tab-chips')
  expect(screen.queryByText('complete-now')).not.toBeInTheDocument()
})

test('default tab is profile', async () => {
  vi.mocked(api.getEmployeeDetail).mockResolvedValue(detail as never)
  renderPage()
  await screen.findByTestId('tab-chips')
  expect(screen.getByTestId('tab-chips').dataset.active).toBe('profile')
})

test('clicking Edit navigates to the dedicated edit page', async () => {
  vi.mocked(api.getEmployeeDetail).mockResolvedValue(detail as never)
  renderPage()
  fireEvent.click(await screen.findByText('employee.card.edit'))
  expect(screen.getByText('employee-edit-page')).toBeInTheDocument()
  expect(screen.getByTestId('location')).toHaveTextContent('/employees/G100/edit')
})

test('bulk complete now navigates to the dedicated edit page', async () => {
  vi.mocked(api.getEmployeeDetail).mockResolvedValue(detail as never)
  renderPage()
  fireEvent.click(await screen.findByRole('button', { name: 'complete-now' }))
  expect(screen.getByTestId('location')).toHaveTextContent('/employees/G100/edit')
})
test('gaps card lists missing_fields labels', async () => {
  vi.mocked(api.getEmployeeDetail).mockResolvedValue({
    ...detail,
    missing_fields: ['nationality'],
    completeness: { filled: 9, tracked: 14 },
  } as never)
  renderPage()
  expect(await screen.findByText('employee.field.nationality')).toBeInTheDocument()
})

test('violation deep link activates the tab and forwards the exact row id', async () => {
  vi.mocked(api.getEmployeeDetail).mockResolvedValue(detail as never)
  renderPage('/employees/G100?tab=violations&open=42')
  expect(await screen.findByTestId('tab-chips')).toHaveAttribute('data-active', 'violations')
  expect(screen.getByTestId('violations-tab')).toHaveAttribute('data-open-id', '42')
})

test('does not show a previous visit’s absence count before a fresh detail response', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } })
  vi.mocked(api.getEmployeeDetail)
    .mockResolvedValueOnce({ ...detail, stats: { ...detail.stats, absence_days: 8 } } as never)
    .mockResolvedValueOnce({ ...detail, stats: { ...detail.stats, absence_days: null } } as never)
  const first = renderPage(undefined, [], null, client)
  expect(await screen.findByTestId('tab-chips')).toHaveAttribute('data-absences', '8')
  first.unmount()
  renderPage(undefined, [], null, client)
  expect(screen.queryByTestId('tab-chips')?.getAttribute('data-absences')).not.toBe('8')
  expect(await screen.findByTestId('tab-chips')).not.toHaveAttribute('data-absences')
})

test('episode denial removes the mounted file’s count and cached absence history', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  vi.mocked(api.getEmployeeDetail).mockResolvedValue({
    ...detail, stats: { ...detail.stats, absence_days: 8 },
    recent_absences: [{ note: 'Sensitive' }],
    recent_activity: [{ kind: 'absence', summary: 'Sensitive' }],
  } as never)
  vi.mocked(api.listEmployeeAbsenceEpisodes).mockRejectedValueOnce(new ApiError(403, 'ABSENCE_OUTSIDE_SCOPE', ''))
  renderPage('/employees/G100?tab=absences', [], null, client)
  await screen.findByTestId('tab-chips')
  await waitFor(() => expect(screen.getByTestId('tab-chips')).not.toHaveAttribute('data-absences'))
  expect(JSON.stringify(client.getQueriesData({ queryKey: ['employee-detail'] }))).not.toContain('Sensitive')
})

test('absence deep link without leaves.view falls back to profile even with edit access', async () => {
  mockHasCapability.mockImplementation((cap) => cap !== 'leaves.view')
  vi.mocked(api.getEmployeeDetail).mockResolvedValue(detail as never)
  renderPage('/employees/G100?tab=absences')
  expect(await screen.findByTestId('tab-chips')).toHaveAttribute('data-active', 'profile')
})

test('uniform deep link without uniform.view falls back to the profile tab', async () => {
  mockHasCapability.mockImplementation((cap: string) => cap !== 'uniform.view')
  vi.mocked(api.getEmployeeDetail).mockResolvedValue(detail as never)
  renderPage('/employees/G100?tab=uniform')
  expect(await screen.findByTestId('tab-chips')).toHaveAttribute('data-active', 'profile')
  expect(screen.queryByTestId('uniform-tab')).not.toBeInTheDocument()
})

test('uniform deep link with uniform.view opens the Uniform tab', async () => {
  vi.mocked(api.getEmployeeDetail).mockResolvedValue(detail as never)
  renderPage('/employees/G100?tab=uniform')
  expect(await screen.findByTestId('uniform-tab')).toBeInTheDocument()
})

test.each([
  { linkedEmployeeId: 'G100', expectedSelf: 'true' },
  { linkedEmployeeId: 'G200', expectedSelf: 'false' },
  { linkedEmployeeId: null, expectedSelf: 'false' },
])('attendance tab receives self identity for linked employee $linkedEmployeeId', async ({ linkedEmployeeId, expectedSelf }) => {
  mockHasCapability.mockImplementation((cap) => cap === 'workforce.self.view')
  vi.mocked(api.getEmployeeDetail).mockResolvedValue(detail as never)
  renderPage('/employees/G100?tab=attendance', [], linkedEmployeeId)
  expect(await screen.findByTestId('tab-chips')).toHaveAttribute('data-active', 'attendance')
  expect(screen.getByTestId('attendance-tab')).toHaveAttribute('data-is-self', expectedSelf)
  expect(screen.getByTestId('attendance-tab')).toHaveAttribute('data-employee-id', 'G100')
})
test('document tab callback opens and closes the shared generated-PDF viewer', async () => {
  vi.mocked(api.getEmployeeDetail).mockResolvedValue(detail as never)
  renderPage('/employees/G100?tab=documents')

  fireEvent.click(await screen.findByRole('button', { name: 'open-document-preview' }))

  const viewer = screen.getByTestId('document-viewer')
  expect(viewer).toHaveAttribute('data-name', 'Leave application')
  expect(viewer).toHaveAttribute('data-kind', 'pdf')
  expect(viewer).toHaveAttribute(
    'data-pdf-base64-url',
    '/api/v1/documents/73/download?format=pdf&encoding=base64',
  )
  expect(viewer).toHaveAttribute(
    'data-open-url',
    '/api/v1/documents/73/download?format=pdf',
  )
  expect(viewer).toHaveAttribute(
    'data-download-url',
    '/api/v1/documents/73/download?format=pdf',
  )
  expect(viewer).toHaveAttribute('data-start-index', '0')

  fireEvent.click(screen.getByRole('button', { name: 'close-preview' }))
  expect(screen.queryByTestId('document-viewer')).not.toBeInTheDocument()
})

test('the card time-sheet action exports that employee, with the span the card chose', async () => {
  vi.mocked(api.getEmployeeDetail).mockResolvedValue(detail as never)
  vi.mocked(api.fetchTimesheetEmployeeExport).mockResolvedValue({
    blob: new Blob(['x']),
    filename: 'sheet.xlsx',
  } as never)
  renderPage()

  fireEvent.click(await screen.findByText('card-timesheet'))

  // Employee id from the route, span from the card, fallback name from the one
  // exported template — the page adds nothing of its own.
  await waitFor(() =>
    expect(api.fetchTimesheetEmployeeExport).toHaveBeenCalledWith(
      { employeeId: 'G100', year: 2026, month: 3, months: 2 },
      expect.stringContaining('G100'),
    ),
  )
})

test('uses a localized Arabic day unit for the leaves tab count instead of English d', async () => {
  mockLanguage.current = 'ar'
  vi.mocked(api.getEmployeeDetail).mockResolvedValue(detail as never)
  renderPage()

  const chips = await screen.findByTestId('tab-chips')
  // Latin digit, then an Arabic day unit (CLDR's narrow form, e.g. "5 ي").
  expect(chips.dataset.leaves).toMatch(/^5\s*[\u0600-\u06FF]+$/u)
})

function mockBelowLg() {
  return vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
    matches: query === '(width < 64rem)',
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: () => false,
  }))
}

test('below lg shows a compact mobile identity strip and expands full ID and gaps details on tap', async () => {
  const matchMedia = mockBelowLg()
  try {
    vi.mocked(api.getEmployeeDetail).mockResolvedValue({
      ...detail,
      missing_fields: ['nationality'],
    } as never)
    renderPage()

    expect(await screen.findByTestId('employee-mobile-identity')).toBeInTheDocument()
    expect(screen.queryByText('card-timesheet')).not.toBeInTheDocument()
    expect(screen.queryByText('employee.field.nationality')).not.toBeInTheDocument()

    const expandButton = screen.getByRole('button', { name: 'activityStatement.expand' })
    expect(expandButton).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(expandButton)

    expect(screen.getByText('card-timesheet')).toBeInTheDocument()
    expect(screen.getByText('employee.field.nationality')).toBeInTheDocument()
  } finally {
    matchMedia.mockRestore()
  }
})

test('mobile collapsed identity card hides document and leave actions and empty wrapper when user only has employees.view', async () => {
  const matchMedia = mockBelowLg()
  const granted = new Set(['employees.view'])
  mockHasCapability.mockImplementation((cap) => granted.has(cap))
  try {
    vi.mocked(api.getEmployeeDetail).mockResolvedValue(detail as never)
    renderPage()

    expect(await screen.findByTestId('employee-mobile-identity')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'employee.card.createDoc' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'employee.card.addLeave' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('employee-mobile-actions')).not.toBeInTheDocument()
  } finally {
    matchMedia.mockRestore()
  }
})

test('mobile collapsed identity card requires both documents.generate and books.view for Create document', async () => {
  const matchMedia = mockBelowLg()
  const granted = new Set(['employees.view', 'documents.generate'])
  mockHasCapability.mockImplementation((cap) => granted.has(cap))
  try {
    vi.mocked(api.getEmployeeDetail).mockResolvedValue(detail as never)
    renderPage()

    expect(await screen.findByTestId('employee-mobile-identity')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'employee.card.createDoc' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'employee.card.addLeave' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('employee-mobile-actions')).not.toBeInTheDocument()
  } finally {
    matchMedia.mockRestore()
  }
})

test('mobile collapsed identity card shows Create document without Add leave when Leave Application Form service cap is missing', async () => {
  const matchMedia = mockBelowLg()
  const granted = new Set(['employees.view', 'documents.generate', 'books.view'])
  mockHasCapability.mockImplementation((cap) => granted.has(cap))
  try {
    vi.mocked(api.getEmployeeDetail).mockResolvedValue(detail as never)
    renderPage()

    expect(await screen.findByTestId('employee-mobile-actions')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'employee.card.createDoc' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'employee.card.addLeave' })).not.toBeInTheDocument()
  } finally {
    matchMedia.mockRestore()
  }
})

test('mobile collapsed identity card shows both Create document and Add leave when all required capabilities are granted', async () => {
  const matchMedia = mockBelowLg()
  const granted = new Set([
    'employees.view',
    'documents.generate',
    'books.view',
    'books.service.Leave Application Form',
  ])
  mockHasCapability.mockImplementation((cap) => granted.has(cap))
  try {
    vi.mocked(api.getEmployeeDetail).mockResolvedValue(detail as never)
    renderPage()

    expect(await screen.findByTestId('employee-mobile-actions')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'employee.card.createDoc' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'employee.card.addLeave' })).toBeInTheDocument()
  } finally {
    matchMedia.mockRestore()
  }
})

test('documents chip count sums authorized book total and eligible profile_pdfs only', async () => {
  vi.mocked(api.getEmployeeDetail).mockResolvedValue(detail as never)
  vi.mocked(api.getVault).mockResolvedValue({
    employee_id: 'G100',
    folders: {
      uae_id: [{ filename: 'id.pdf', kind: 'uae_id', size_bytes: 100, modified: '2026-12-01T00:00:00', is_pdf: true }],
      passport: [],
      other: [{ filename: 'legacy.pdf', kind: 'other', size_bytes: 100, modified: '2026-12-01T00:00:00', is_pdf: true }],
      leaves: [],
      violations: [],
      profile_pdfs: [
        { filename: 'Training certificate.pdf', kind: 'profile_pdfs', size_bytes: 500, modified: '2026-12-08T10:00:00', is_pdf: true },
        { filename: 'تعهد موقّع.pdf', kind: 'profile_pdfs', size_bytes: 600, modified: '2026-12-07T10:00:00', is_pdf: true },
      ],
    },
  } as never)

  renderPage()

  await waitFor(() => {
    // 3 authorized books + 2 profile_pdfs = 5 (legacy other/uae_id excluded).
    expect(screen.getByTestId('tab-chips')).toHaveAttribute('data-documents', '5')
  })
})

test('documents chip hides count when vault response belongs to a different employee', async () => {
  vi.mocked(api.getEmployeeDetail).mockResolvedValue(detail as never)
  vi.mocked(api.getVault).mockResolvedValue({
    employee_id: 'G999',
    folders: {
      uae_id: [],
      passport: [],
      other: [],
      leaves: [],
      violations: [],
      profile_pdfs: [
        { filename: 'Wrong person.pdf', kind: 'profile_pdfs', size_bytes: 500, modified: '2026-12-08T10:00:00', is_pdf: true },
      ],
    },
  } as never)

  renderPage()

  await waitFor(() => {
    expect(screen.getByTestId('tab-chips')).toHaveAttribute('data-documents', '')
  })
})

test('documents chip hides count while vault is loading or errored on desktop and mobile', async () => {
  vi.mocked(api.getEmployeeDetail).mockResolvedValue(detail as never)
  vi.mocked(api.getVault).mockReturnValue(new Promise(() => {}) as never)

  const matchMedia = mockBelowLg()
  try {
    const { unmount } = renderPage()
    const mobileChips = await screen.findByTestId('tab-chips')
    expect(screen.getByTestId('employee-mobile-identity')).toBeInTheDocument()
    expect(mobileChips).toHaveAttribute('data-documents', '')
    unmount()
  } finally {
    matchMedia.mockRestore()
  }

  vi.mocked(api.getVault).mockRejectedValue(new Error('vault unavailable'))
  renderPage()
  await waitFor(() => {
    expect(screen.getByTestId('tab-chips')).toHaveAttribute('data-documents', '')
  })
})
