import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const granted = vi.hoisted(() => new Set<string>())
const auth = vi.hoisted(() => ({ role: 'operator' }))
const viewport = vi.hoisted(() => ({ mobile: false }))

vi.mock('@/lib/useIsMobile', () => ({ useIsMobile: () => viewport.mobile }))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/components/shell/CapabilityGate', () => ({
  CapabilityGate: ({ cap, children }: { cap: string; children: ReactNode }) =>
    granted.has(cap) ? children : null,
}))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({
    capabilities: granted,
    isLoading: false,
    has: (cap: string) => granted.has(cap),
  }),
}))
vi.mock('@/lib/authContext', () => ({
  useAuth: () => ({
    user: {
      email: 'operator@gssg.ae',
      name_en: 'Operator',
      name_ar: null,
      employee_id: 'G-0001',
      role: auth.role,
    },
  }),
}))
vi.mock('@/lib/api', () => ({
  api: {
    getSettings: vi.fn().mockResolvedValue({
      stamp_style: 'Header Text (Ref: XX-0000)',
      admin_gate_enabled: false,
      sentry_opt_in: false,
      sms_autosend_enabled: true,
      signature_size_mm: 32,
      signature_boldness: 1,
    }),
    updateSettings: vi.fn(),
    getSystemInfo: vi.fn().mockResolvedValue({
      version: '4.0.0',
      db_path: 'db',
      log_path: 'log',
      data_dir: 'data',
      python_version: '3.12',
      platform: 'Windows',
      uptime_seconds: 60,
    }),
    setAdminKey: vi.fn(),
    listSubmitters: vi.fn().mockResolvedValue([]),
    createSubmitter: vi.fn(),
    deleteSubmitter: vi.fn(),
    listAuthUsers: vi.fn().mockResolvedValue([]),
    listApprovers: vi.fn().mockResolvedValue([]),
    listManagers: vi.fn().mockResolvedValue([]),
  },
}))
vi.mock('./SigningSignatureSection', () => ({
  SigningSignatureSection: () => <div>signing-signature</div>,
}))
vi.mock('./EmailSection', () => ({ EmailSection: () => <div>email-section</div> }))
vi.mock('./ManagersSection', () => ({ ManagersSection: () => <div>managers-section</div> }))
vi.mock('./DesignationCatalog', () => ({
  DesignationCatalog: () => <div>designation-catalog</div>,
}))
vi.mock('@/pages/system/MigrationWizard', () => ({
  MIGRATION_SKIPPED_KEY: 'migration-skipped',
  MigrationWizard: () => null,
}))

import { api } from '@/lib/api'
import { SettingsPage } from './SettingsPage'

function renderPage(initialEntries = ['/settings']) {
  const router = createMemoryRouter([
    { path: '/settings', element: <SettingsPage /> },
    { path: '/leaves', element: <h1>Leaves</h1> },
  ], { initialEntries })
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
  return router
}

beforeEach(() => {
  granted.clear()
  auth.role = 'operator'
  viewport.mobile = false
})

describe('SettingsPage capability alignment', () => {
  it('does not offer backend-gated controls without their capabilities', async () => {
    renderPage()

    expect(await screen.findAllByText('settings.account.title')).not.toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: /settings.signingSignature.title/ }))
    expect(screen.getByText('signing-signature')).toBeInTheDocument()
    expect(screen.queryByText('settings.appearance.title')).not.toBeInTheDocument()
    expect(screen.queryByText('settings.defaults.title')).not.toBeInTheDocument()
    expect(screen.queryByText('settings.submitters.title')).not.toBeInTheDocument()
    expect(screen.queryByText('migration.buttons.runMigration')).not.toBeInTheDocument()
    expect(screen.queryByText('settings.advanced.title')).not.toBeInTheDocument()
  })

  it('shows each control when the matching backend capability is present', async () => {
    granted.add('settings.edit')
    granted.add('submitters.manage')
    granted.add('system.admin')
    auth.role = 'admin'
    renderPage()

    expect(screen.getByRole('button', { name: 'settings.defaults.title' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'settings.submitters.title' })).toBeVisible()
    expect(screen.queryByText('settings.navigation.application')).not.toBeInTheDocument()
    expect(screen.queryByText('settings.appearance.title')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'settings.system.title' }))
    expect(screen.getByText('migration.buttons.runMigration')).toBeInTheDocument()
    expect(screen.getByText('settings.advanced.title')).toBeInTheDocument()
  })

  it('withholds the admin-only Defaults panel from a non-admin settings editor', () => {
    granted.add('settings.edit')
    renderPage()

    expect(screen.getByRole('button', { name: 'settings.managers.title' })).toBeVisible()
    expect(screen.queryByText('settings.defaults.title')).not.toBeInTheDocument()
  })

  it('finds an individual control without exposing restricted settings or empty groups', async () => {
    granted.add('settings.edit')
    auth.role = 'admin'
    renderPage()
    const search = screen.getByRole('searchbox')
    fireEvent.change(search, { target: { value: 'migration.buttons.runMigration' } })
    expect(screen.getByRole('status')).toBeVisible()
    expect(screen.queryByText('settings.navigation.administration')).not.toBeInTheDocument()
    fireEvent.change(search, { target: { value: 'inmateReportApprovalManager' } })
    fireEvent.click(screen.getByRole('button', { name: /settings.defaults.title/ }))
    expect(
      await screen.findByRole('combobox', { name: 'settings.defaults.inmateReportApprovalManager' }),
    ).toBeVisible()
  })

  it('does not change the admin key until the operator confirms', async () => {
    granted.add('system.admin')
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'settings.advanced.title' }))
    const gate = await screen.findByRole('checkbox', { name: 'settings.advanced.adminGate' })
    fireEvent.click(gate)
    expect(screen.getByRole('dialog')).toHaveTextContent('settings.advanced.createKey')
    expect(api.setAdminKey).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }))
    expect(gate).not.toBeChecked()
  })

  it('opens email settings from the communications rail', async () => {
    granted.add('email.manage')
    renderPage()

    fireEvent.click(screen.getByRole('button', { name: /settings.email.heading/ }))
    expect(await screen.findByText('email-section')).toBeInTheDocument()
  })

  it('withholds email settings without email.manage', () => {
    granted.add('settings.edit')
    renderPage()
    expect(screen.queryByRole('button', { name: /settings.email.heading/ })).not.toBeInTheDocument()
  })

  // Amendment A3: `timesheet.view` is the operator capability, `timesheet.edit`
  // the manager one. Reordering the printed catalog re-ranks rows on a
  // deliverable already in circulation, so it is an editor's panel — and the
  // registration is where that is enforced, not inside the panel.
  it('withholds the designation catalog from a read-only time-sheet holder', async () => {
    granted.add('timesheet.view')
    granted.add('settings.edit')
    renderPage()

    expect(screen.queryByText('timesheet.designations.title')).not.toBeInTheDocument()
    expect(screen.queryByText('designation-catalog')).not.toBeInTheDocument()
  })

  it('offers the designation catalog to a time-sheet editor', async () => {
    granted.add('timesheet.edit')
    renderPage()

    fireEvent.click(screen.getByRole('button', { name: /timesheet.designations.title/ }))
    expect(await screen.findByText('designation-catalog')).toBeInTheDocument()
  })

  it('uses mobile history and restores the Settings row and scroll position on Back', async () => {
    viewport.mobile = true
    const router = renderPage(['/leaves', '/settings'])
    const signingRow = () => screen.getByRole('button', { name: /settings.signingSignature.title/ })
    const indexScroller = () => screen.getByRole('searchbox').closest<HTMLElement>('.overflow-y-auto')!

    expect(screen.queryByText('signing-signature')).not.toBeInTheDocument()
    indexScroller().scrollTop = 125
    fireEvent.click(signingRow())
    expect(await screen.findByText('signing-signature')).toBeInTheDocument()
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()

    await act(() => router.navigate(-1))
    expect(signingRow()).toHaveFocus()
    expect(indexScroller().scrollTop).toBe(125)

    await act(() => router.navigate(1))
    expect(await screen.findByText('signing-signature')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'ledger.outlook.back' }))
    expect(await screen.findByRole('searchbox')).toBeVisible()
    expect(signingRow()).toHaveFocus()
    expect(indexScroller().scrollTop).toBe(125)

    await act(() => router.navigate(-1))
    expect(screen.getByRole('heading', { name: 'Leaves' })).toBeVisible()
  })

  it('restores the latest mobile index search and scroll after Forward reopens an old panel', async () => {
    viewport.mobile = true
    const router = renderPage(['/leaves', '/settings'])
    const search = () => screen.getByRole('searchbox')
    const indexScroller = () => search().closest<HTMLElement>('.overflow-y-auto')!

    fireEvent.change(search(), { target: { value: 'signing' } })
    indexScroller().scrollTop = 125
    fireEvent.click(screen.getByRole('button', { name: /settings.signingSignature.title/ }))
    expect(await screen.findByText('signing-signature')).toBeVisible()

    await act(() => router.navigate(-1))
    expect(search()).toHaveValue('signing')
    expect(indexScroller().scrollTop).toBe(125)

    const indexKey = router.state.location.key
    fireEvent.change(search(), { target: { value: 'account' } })
    expect(router.state.location.key).toBe(indexKey)
    indexScroller().scrollTop = 35

    await act(() => router.navigate(1))
    expect(screen.getByText('signing-signature')).toBeVisible()
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()

    await act(() => router.navigate(-1))
    expect(search()).toHaveValue('account')
    expect(indexScroller().scrollTop).toBe(35)
    expect(screen.getByRole('button', { name: /settings.account.title/ })).toBeVisible()
    expect(screen.queryByRole('button', { name: /settings.signingSignature.title/ })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'settings.title' })).toHaveFocus()

    await act(() => router.navigate(-1))
    expect(screen.getByRole('heading', { name: 'Leaves' })).toBeVisible()
  })

  it('keeps filters and scroll separate for two mobile Settings entries', async () => {
    viewport.mobile = true
    const router = renderPage(['/settings?from=first'])
    const search = () => screen.getByRole('searchbox')
    const indexScroller = () => search().closest<HTMLElement>('.overflow-y-auto')!

    fireEvent.change(search(), { target: { value: 'signing' } })
    indexScroller().scrollTop = 125
    fireEvent.click(screen.getByRole('button', { name: /settings.signingSignature.title/ }))
    expect(await screen.findByText('signing-signature')).toBeVisible()

    await act(() => router.navigate('/settings?from=second'))
    expect(search()).toHaveValue('')
    expect(indexScroller().scrollTop).toBe(0)
    fireEvent.change(search(), { target: { value: 'account' } })
    indexScroller().scrollTop = 35

    await act(() => router.navigate(-1))
    expect(screen.getByText('signing-signature')).toBeVisible()
    await act(() => router.navigate(-1))
    expect(search()).toHaveValue('signing')
    expect(indexScroller().scrollTop).toBe(125)

    await act(() => router.navigate(2))
    expect(search()).toHaveValue('account')
    expect(indexScroller().scrollTop).toBe(35)
  })

  it.each([
    { edit: 'search and scroll', newSearch: 'account' },
    { edit: 'scroll alone', newSearch: 'signing' },
  ])('restores the latest mobile index after editing $edit and leaving Settings', async ({ newSearch }) => {
    viewport.mobile = true
    const router = renderPage(['/settings'])
    const search = () => screen.getByRole('searchbox')
    const indexScroller = () => search().closest<HTMLElement>('.overflow-y-auto')!

    fireEvent.change(search(), { target: { value: 'signing' } })
    indexScroller().scrollTop = 125
    fireEvent.click(screen.getByRole('button', { name: /settings.signingSignature.title/ }))
    expect(await screen.findByText('signing-signature')).toBeVisible()

    await act(() => router.navigate(-1))
    expect(search()).toHaveValue('signing')
    expect(indexScroller().scrollTop).toBe(125)
    if (newSearch !== 'signing') fireEvent.change(search(), { target: { value: newSearch } })
    indexScroller().scrollTop = 35

    await act(() => router.navigate(1))
    expect(screen.getByText('signing-signature')).toBeVisible()
    await act(() => router.navigate('/leaves'))
    expect(screen.getByRole('heading', { name: 'Leaves' })).toBeVisible()
    await act(() => router.navigate(-1))
    expect(await screen.findByText('signing-signature')).toBeVisible()
    await act(() => router.navigate(-1))

    expect(search()).toHaveValue(newSearch)
    expect(indexScroller().scrollTop).toBe(35)
  })

  it('returns direct mobile links to the Settings list instead of the previous page', async () => {
    viewport.mobile = true
    const router = renderPage(['/leaves', '/settings?panel=signing&from=help'])
    expect(await screen.findByText('signing-signature')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'ledger.outlook.back' }))
    expect(await screen.findByRole('searchbox')).toBeVisible()
    expect(screen.getByRole('heading', { name: 'settings.title' })).toHaveFocus()
    expect(router.state.location.search).toBe('?from=help')
    await act(() => router.navigate(-1))
    expect(screen.getByRole('heading', { name: 'Leaves' })).toBeVisible()
  })

  it('does not open a restricted Settings panel from its mobile URL', () => {
    viewport.mobile = true
    renderPage(['/settings?panel=advanced'])
    expect(screen.getByRole('searchbox')).toBeVisible()
    expect(screen.queryByRole('heading', { name: 'settings.advanced.title' })).not.toBeInTheDocument()
  })
})
