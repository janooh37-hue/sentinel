import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const granted = vi.hoisted(() => new Set<string>())
const auth = vi.hoisted(() => ({ role: 'operator' }))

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
    checkForUpdates: vi.fn(),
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

function renderPage(): void {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <SettingsPage />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  granted.clear()
  auth.role = 'operator'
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

  it('uses a full-screen drill-down list with sticky Back bar on mobile', async () => {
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
      // Initially shows the full-screen panel list without rendering the panel content.
      expect(screen.queryByText('signing-signature')).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: /settings.signingSignature.title/ }))
      // Drilled into the panel with a Back button; category list is hidden.
      expect(await screen.findByText('signing-signature')).toBeInTheDocument()
      expect(screen.queryByRole('navigation', { name: 'settings.navigation.categories' })).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: /ledger.outlook.back/ }))
      // Returns to the full-screen list.
      expect(screen.getByRole('navigation', { name: 'settings.navigation.categories' })).toBeInTheDocument()
      expect(screen.queryByText('signing-signature')).not.toBeInTheDocument()
    } finally {
      spy.mockRestore()
    }
  })
})
