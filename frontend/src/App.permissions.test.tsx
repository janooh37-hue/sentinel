import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Link } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const capabilityState = vi.hoisted(() => ({
  allowed: new Set<string>(),
  isLoading: false,
  revision: 0,
  listeners: new Set<() => void>(),
}))
const booksPage = vi.hoisted(() => ({ broken: false }))
const sessionState = vi.hoisted(() => ({ scoped_role: null as 'inmate_reporter' | 'fleet_reporter' | null }))

vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => {
    React.useSyncExternalStore((listener) => {
      capabilityState.listeners.add(listener)
      return () => capabilityState.listeners.delete(listener)
    }, () => capabilityState.revision)
    return {
      capabilities: capabilityState.allowed,
      isLoading: capabilityState.isLoading,
      has: (capability: string) => capabilityState.allowed.has(capability),
    }
  },
}))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  api: {
    listCapabilities: vi.fn().mockResolvedValue([
      {
        id: 'users.manage',
        domain: 'users',
        label_en: 'Manage users and permissions',
        label_ar: 'إدارة المستخدمين والصلاحيات',
        description_en: 'Manage user accounts and effective permissions.',
        description_ar: 'إدارة حسابات المستخدمين وصلاحياتهم الفعلية.',
        sensitive: true,
        requestable: false,
        default_roles: ['admin'],
      },
      {
        id: 'feedback.manage',
        domain: 'feedback',
        label_en: 'Manage app feedback',
        label_ar: 'إدارة ملاحظات التطبيق',
        description_en: 'Read and answer every Feedback submission in the Feedback inbox.',
        description_ar: 'قراءة جميع الملاحظات في صندوق الملاحظات والرد عليها.',
        sensitive: true,
        requestable: false,
        default_roles: [],
      },
      ...['store.view', 'uniform.view', 'armory.view', 'portal.manage'].map((id) => ({
        id,
        domain: id.split('.')[0],
        label_en: id,
        label_ar: null,
        description_en: '',
        description_ar: null,
        sensitive: id === 'portal.manage',
        requestable: id !== 'armory.view' && id !== 'portal.manage',
        default_roles: ['admin'],
      })),
    ]),
    postCrashReport: vi.fn().mockResolvedValue(undefined),
    requestPermission: vi.fn().mockResolvedValue({}),
    listArmorySafes: vi.fn(),
    listArmoryItems: vi.fn(),
    listArmoryPapers: vi.fn(),
    getArmoryPaper: vi.fn(),
    createArmorySafe: vi.fn(),
  },
}))
vi.mock('@/lib/AuthProvider', () => ({ AuthProvider: ({ children }: { children: React.ReactNode }) => children }))
vi.mock('@/lib/authContext', () => ({
  useAuth: () => ({ status: 'authed', user: { id: 999, scoped_role: sessionState.scoped_role }, logout: vi.fn() }),
}))
vi.mock('@/lib/useIsMobile', () => ({ useIsMobile: () => false }))
vi.mock('@/lib/useLockState', () => ({
  DEFAULT_IDLE_LOCK_SECONDS: 1800,
  useLockState: () => ({ locked: false, lock: vi.fn(), unlock: vi.fn() }),
}))
vi.mock('@/hooks/useNotificationStream', () => ({ useNotificationStream: vi.fn() }))
vi.mock('@/hooks/useRefreshHotkeys', () => ({ useRefreshHotkeys: vi.fn() }))
vi.mock('@/components/shell/BottomTabBar', () => ({ BottomTabBar: () => null }))
vi.mock('@/components/shell/LockOverlay', () => ({ LockOverlay: () => null }))
vi.mock('@/components/shell/MobileTopBar', () => ({ MobileTopBar: () => null }))
vi.mock('@/components/shell/NavDrawer', () => ({ NavDrawer: () => null }))
vi.mock('@/components/shell/TopNav', () => ({ TopNav: () => null }))
vi.mock('@/components/ui/shortcuts-help', () => ({ ShortcutsHelpDialog: () => null }))
vi.mock('@/pages/employees/EmployeeLookupPage', () => ({ EmployeeLookupPage: () => <div>employees-page</div> }))
vi.mock('@/pages/auth/LoginPage', () => ({ LoginPage: () => null }))
vi.mock('@/pages/system/MigrationWizard', () => ({ MigrationGate: ({ children }: { children: React.ReactNode }) => children }))
vi.mock('./components/refresh/TopProgressBar', () => ({ TopProgressBar: () => null }))
vi.mock('./pages/scanBack/ScanBackDock', () => ({ ScanBackDock: () => null }))
vi.mock('./pages/scanBack/ScanBackGate', () => ({ ScanBackGate: () => null }))
vi.mock('@/lib/keyboardShortcuts', () => ({ KeyboardShortcutsProvider: ({ children }: { children: React.ReactNode }) => children }))

vi.mock('@/pages/books/WordSessionPage', () => ({ WordSessionPage: () => <div>word-session-page</div> }))
vi.mock('@/pages/books/WordTemplateSessionPage', () => ({ WordTemplateSessionPage: () => <div>word-template-session-page</div> }))
vi.mock('@/pages/assets/uniform/UniformPage', () => ({
  UniformPage: () => <div>uniform-page</div>,
}))
vi.mock('@/lib/routeLoaders', async () => {
  const { useLocation } = await import('react-router-dom')
  function EmailPageProbe(): React.JSX.Element {
    const location = useLocation()
    return <>
      <div>email-page</div>
      <output data-testid="email-state">{JSON.stringify(location.state ?? null)}</output>
    </>
  }
  return {
  loadAbsencesPage: () => Promise.resolve({ default: () => <div>absences-page</div> }),
  // The Armory route cases below render the real page.
  loadArmoryPage: () =>
    import('@/pages/assets/armory/ArmoryPage').then((m) => ({ default: m.ArmoryPage })),
  loadAccessRequestsPage: () => Promise.resolve({ default: () => <div>access-page</div> }),
  loadApplicationPage: () => Promise.resolve({ default: () => <>
    <div>application-page</div>
    <input aria-label="Service draft" />
    <Link to="/services">Catalog</Link>
    <Link to="/services/general_book">General Book</Link>
  </> }),
  loadApprovalsPage: () => Promise.resolve({ default: () => <div>approvals-page</div> }),
  loadSignRunPage: () => Promise.resolve({ default: () => <div>sign-run-page</div> }),
  loadAttendancePage: () => Promise.resolve({ default: () => <div>attendance-page</div> }),
  loadCompanyStatsPage: () => Promise.resolve({ default: () => <div>company-stats-page</div> }),
  loadDebugConsolePage: () => Promise.resolve({ default: () => <div>debug-console-page</div> }),
  loadBookRecordPage: () => Promise.resolve({ default: () => <div>book-record-page</div> }),
  loadBooksPage: () => Promise.resolve({ default: () => {
    if (booksPage.broken) throw new Error('synthetic page crash')
    return <div>books-page</div>
  } }),
  loadDashboardPage: () => Promise.resolve({ default: () => <div>dashboard-page</div> }),
  loadDutyLocationsPage: () => Promise.resolve({ default: () => <div>duty-page</div> }),
  loadFridayDutyPage: () => Promise.resolve({ default: () => <div>friday-duty-page</div> }),
  loadEmployeeDetailPage: () => Promise.resolve({ default: () => <div>employee-detail-page</div> }),
  loadEmployeeEditPage: () => Promise.resolve({ default: () => <div>employee-edit-page</div> }),
  loadActivityPrintPage: () => Promise.resolve({ default: () => <div>activity-print-page</div> }),
  loadAttendancePrintPage: () => Promise.resolve({ default: () => <div>attendance-print-page</div> }),
  loadEmployeesOrgTreePage: () => Promise.resolve({ default: () => <div>org-tree-page</div> }),
  loadExpiryPage: () => Promise.resolve({ default: () => <div>expiry-page</div> }),
  loadIntakePage: () => Promise.resolve({ default: () => <div>intake-page</div> }),
  loadLeavesPage: () => Promise.resolve({ default: () => <div>leaves-page</div> }),
  loadLedgerPage: () => Promise.resolve({ default: () => <div>ledger-page</div> }),
  loadEmailPage: () => Promise.resolve({ default: EmailPageProbe }),
  loadPermissionsPage: () => Promise.resolve({ default: () => <div>permissions-page</div> }),
  loadFeedbackInboxPage: () => Promise.resolve({ default: () => <div>feedback-inbox-page</div> }),
  loadPermitsPage: () => Promise.resolve({ default: () => <div>permits-page</div> }),
  loadVehicleAccidentLetterPage: () => Promise.resolve({ default: () => <div>vehicle-accident-letter-page</div> }),
  loadVehicleAccidentsPage: () => Promise.resolve({ default: () => <div>vehicle-accidents-page</div> }),
  loadVehicleDetailPage: () => Promise.resolve({ default: () => <div>vehicle-detail-page</div> }),
  loadVehicleEditPage: () => Promise.resolve({ default: () => <div>vehicle-edit-page</div> }),
  loadVehicleImportPage: () => Promise.resolve({ default: () => <div>vehicle-import-page</div> }),
  loadVehicleFinesLetterPage: () => Promise.resolve({ default: () => <div>vehicle-fines-letter-page</div> }),
  loadVehicleFinesPage: () => Promise.resolve({ default: () => <div>vehicle-fines-page</div> }),
  loadVehicleFinesReportPage: () => Promise.resolve({ default: () => <div>vehicle-fines-report-page</div> }),
  loadVehicleMaintenancePage: () => Promise.resolve({ default: () => <div>vehicle-maintenance-page</div> }),
  loadVehicleMovementsPage: () => Promise.resolve({ default: () => <div>vehicle-movements-page</div> }),
  loadVehicleRenewalsPage: () => Promise.resolve({ default: () => <div>vehicle-renewals-page</div> }),
  loadVehiclesHubPage: () => Promise.resolve({ default: () => <div>vehicles-hub-page</div> }),
  loadStoreDashboardPage: () => Promise.resolve({ default: () => <div>store-dashboard-page</div> }),
  loadStoreItemsPage: () => Promise.resolve({ default: () => <div>store-items-page</div> }),
  loadStoreDeliveriesPage: () => Promise.resolve({ default: () => <div>store-deliveries-page</div> }),
  loadStoreDeliveryScanPage: () => Promise.resolve({ default: () => <div>store-delivery-scan-page</div> }),
  loadStoreCountsPage: () => Promise.resolve({ default: () => <div>store-counts-page</div> }),
  loadStoreCountPage: () => Promise.resolve({ default: () => <div>store-count-page</div> }),
  loadStoreDisposalsPage: () => Promise.resolve({ default: () => <div>store-disposals-page</div> }),
  loadStoreMovementsPage: () => Promise.resolve({ default: () => <div>store-movements-page</div> }),
  loadScanBackPage: () => Promise.resolve({ default: () => <div>scanback-page</div> }),
  loadSignaturePlacementPage: () =>
    Promise.resolve({ default: () => <div>signature-placement-page</div> }),
  loadScanInboxPage: () => Promise.resolve({ default: () => <div>scan-inbox-page</div> }),
  loadTodayPage: () => Promise.resolve({ default: () => <div>today-page</div> }),
  loadEmployeeRequestsPage: () => Promise.resolve({ default: () => <div>employee-requests-page</div> }),
  loadSendToGroupPage: () => Promise.resolve({ default: () => <div>send-page</div> }),
  loadSettingsPage: () => Promise.resolve({ default: () => <div>settings-page</div> }),
  loadTimesheetPage: () => Promise.resolve({ default: () => <div>timesheet-page</div> }),
  loadTemporaryDutyServicePage: () => Promise.resolve({ default: () => <div>temporary-duty-service-page</div> }),
  }
})

import App from './App'
import { api } from '@/lib/api'
import i18n from '@/lib/i18n'
import { useNotificationStream } from '@/hooks/useNotificationStream'
import { holder, handing, safeOne } from '@/pages/assets/armory/armoryFixtures'

const routes = [
  ['/employees', ['employees.view'], 'employees-page'],
  ['/employees/attendance', ['workforce.people.view', 'workforce.attendance.review'], 'attendance-page'],
  ['/employees/company-stats', ['workforce.people.view', 'workforce.attendance.review'], 'company-stats-page'],
  ['/duty-locations', ['documents.generate', 'documents.duty_transfer'], 'duty-page'],
  ['/employees/G-1', ['employees.view'], 'employee-detail-page'],
  ['/employees/G100/edit', ['employees.edit'], 'employee-edit-page'],
  ['/employees/G100/edit', ['employees.change_id'], 'employee-edit-page'],
  ['/services', ['documents.generate', 'books.view'], 'application-page'],
  ['/services', ['documents.generate', 'books.ledger'], 'application-page'],
  ['/services/general_book', ['documents.generate', 'books.view'], 'application-page'],
  ['/friday-duty?day=2026-12-18', ['friday_duty.manage'], 'friday-duty-page'],
  ['/friday-duty?day=2026-12-18', ['friday_duty.view'], 'friday-duty-page'],
  ['/services/temporary-duty-cover', ['workforce.duty_cover.manage'], 'temporary-duty-service-page'],
  ['/books', ['books.view'], 'books-page'],
  ['/books/42/word', ['books.edit'], 'word-session-page'],
  ['/books/word-templates/17', ['books.templates'], 'word-template-session-page'],
  ['/scan-back', ['books.view', 'books.edit'], 'scanback-page'],
  ['/leaves', ['leaves.view'], 'leaves-page'],
  ['/ledger', ['books.ledger'], 'ledger-page'],
  ['/ledger/email', ['ledger.view'], 'email-page'],
  ['/settings', ['settings.view'], 'settings-page'],
  ['/expiry', ['expiry.view'], 'expiry-page'],
  ['/permissions', ['users.manage'], 'permissions-page'],
  ['/feedback-inbox', ['feedback.manage'], 'feedback-inbox-page'],
  ['/employee-requests', ['portal.manage'], 'employee-requests-page'],
  ['/feedback-inbox/7', ['feedback.manage'], 'feedback-inbox-page'],
  ['/vehicles', ['vehicles.view'], 'vehicles-hub-page'],
  ['/vehicles/fines', ['vehicles.view'], 'vehicle-fines-page'],
  ['/vehicles/fines-report', ['vehicles.view'], 'vehicle-fines-report-page'],
  ['/vehicles/accidents', ['vehicles.view'], 'vehicle-accidents-page'],
  ['/vehicles/accidents/17/letter', ['vehicles.view'], 'vehicle-accident-letter-page'],
  ['/vehicles/maintenance', ['vehicles.view'], 'vehicle-maintenance-page'],
  ['/vehicles/movements', ['vehicles.view'], 'vehicle-movements-page'],
  ['/vehicles/renewals', ['vehicles.view'], 'vehicle-renewals-page'],
  ['/vehicles/42', ['vehicles.view'], 'vehicle-detail-page'],
  ['/vehicles/42/fines-letter', ['vehicles.view'], 'vehicle-fines-letter-page'],
  ['/vehicles/edit', ['vehicles.view', 'vehicles.edit'], 'vehicle-edit-page'],
  ['/vehicles/edit/42', ['vehicles.view', 'vehicles.edit'], 'vehicle-edit-page'],
  ['/vehicles/import', ['vehicles.view', 'vehicles.edit'], 'vehicle-import-page'],
  ['/holdings', ['store.view'], 'store-dashboard-page'],
  ['/holdings/store', ['store.view'], 'store-dashboard-page'],
  ['/holdings/uniform', ['uniform.view'], 'uniform-page'],
  ['/holdings/store/movements', ['store.view'], 'store-movements-page'],
  ['/holdings/store/items', ['store.view'], 'store-items-page'],
  ['/holdings/store/deliveries', ['store.view'], 'store-deliveries-page'],
  ['/holdings/store/deliveries/scan', ['store.view', 'store.edit'], 'store-delivery-scan-page'],
  ['/holdings/store/counts', ['store.view'], 'store-counts-page'],
  ['/holdings/store/counts/new', ['store.view', 'store.edit'], 'store-count-page'],
  ['/holdings/store/counts/7', ['store.view', 'store.edit'], 'store-count-page'],
  ['/holdings/store/disposals', ['store.view'], 'store-disposals-page'],
] as const

beforeEach(() => {
  capabilityState.allowed = new Set()
  capabilityState.isLoading = false
  sessionState.scoped_role = null
  booksPage.broken = false
  vi.mocked(api.requestPermission).mockClear()
  vi.mocked(useNotificationStream).mockClear()
  vi.mocked(api.listArmorySafes).mockReset().mockResolvedValue([])
})

afterEach(() => {
  cleanup()
  window.history.pushState({}, '', '/')
})

it('shows and reports the app crash screen when a page crashes, not the router one', async () => {
  const printed = vi.spyOn(console, 'error').mockImplementation(() => {})
  booksPage.broken = true
  capabilityState.allowed = new Set(['books.view'])
  window.history.pushState({}, '', '/books')
  render(<App />)

  expect(await screen.findByRole('button', { name: i18n.t('errors.boundary.reload') })).toBeVisible()
  expect(screen.queryByText(/Unexpected Application Error/)).not.toBeInTheDocument()
  expect(api.postCrashReport).toHaveBeenCalledWith(expect.objectContaining({ message: 'synthetic page crash' }))
  printed.mockRestore()
})

describe('App route capability gates', () => {
  it.each(routes)('denies %s without its required capabilities', async (path) => {
    window.history.pushState({}, '', path)
    render(<App />)

    const denialCopy =
      path === '/permissions' || path === '/employee-requests' || path.startsWith('/feedback-inbox')
        ? 'Access to this area is managed by administrators and cannot be requested.'
        : "You don't have access to this page"
    expect(await screen.findByText(denialCopy)).toBeVisible()
  })

  it.each([
    ['/employees', "You don't have access to this page"],
    ['/permissions', 'Access to this area is managed by administrators and cannot be requested.'],
    ['/feedback-inbox/7', 'Access to this area is managed by administrators and cannot be requested.'],
    ['/employee-requests', 'Access to this area is managed by administrators and cannot be requested.'],
  ] as const)('offers no request action for the %s route denial state', async (path, copy) => {
    window.history.pushState({}, '', path)
    render(<App />)

    expect(await screen.findByText(copy)).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Request access' })).not.toBeInTheDocument()
  })

  it.each(routes)('renders %s with all required capabilities', async (path, capabilities, pageText) => {
    capabilityState.allowed = new Set(capabilities)
    window.history.pushState({}, '', path)
    render(<App />)

    expect(await screen.findByText(pageText)).toBeVisible()
  })

  it('preserves in-progress service input across the catalog for Friday managers with document access', async () => {
    capabilityState.allowed = new Set(['friday_duty.manage', 'documents.generate', 'books.view'])
    window.history.pushState({}, '', '/services/general_book')
    const user = userEvent.setup()
    render(<App />)
    await user.type(await screen.findByLabelText('Service draft'), 'In progress')
    await user.click(screen.getByRole('link', { name: 'Catalog' }))
    await waitFor(() => expect(window.location.pathname).toBe('/services'))
    await user.click(screen.getByRole('link', { name: 'General Book' }))
    await waitFor(() => expect(window.location.pathname).toBe('/services/general_book'))
    expect(screen.getByLabelText('Service draft')).toHaveValue('In progress')
  })

  it.each([
    ['fleet_reporter', 'friday_duty.manage'],
    ['fleet_reporter', 'friday_duty.view'],
    ['inmate_reporter', 'friday_duty.manage'],
    ['inmate_reporter', 'friday_duty.view'],
  ] as const)('ignores a stale Friday grant on the %s catalog (%s)', async (role, capability) => {
    sessionState.scoped_role = role
    capabilityState.allowed = new Set([capability])
    window.history.pushState({}, '', '/services')
    render(<App />)
    expect(await screen.findByText("You don't have access to this page")).toBeVisible()
    expect(screen.queryByText('application-page')).not.toBeInTheDocument()
  })

  it.each([
    ['friday_duty.manage', '/services?group=leave', true],
    ['friday_duty.manage', '/services/general_book', false],
    ['friday_duty.view', '/services?group=leave', true],
    ['friday_duty.view', '/services/general_book', false],
  ] as const)(
    'lets the roster-only grant enter the catalog, not document forms (%s %s)',
    async (capability, path, allowed) => {
      capabilityState.allowed = new Set([capability])
      window.history.pushState({}, '', path)
      render(<App />)

      if (allowed) expect(await screen.findByText('application-page')).toBeVisible()
      else expect(await screen.findByText("You don't have access to this page")).toBeVisible()
    },
  )

  it.each(['workforce.people.view', 'workforce.duty_cover.manage'])(
    'denies Duty Locations with %s alone and opens the temporary cover service instead',
    async (capability) => {
      capabilityState.allowed = new Set([capability])
      window.history.pushState({}, '', '/duty-locations')
      const { unmount } = render(<App />)
      expect(await screen.findByText("You don't have access to this page")).toBeVisible()
      expect(screen.queryByText('duty-page')).not.toBeInTheDocument()
      unmount()

      window.history.pushState({}, '', '/services/temporary-duty-cover')
      render(<App />)
      expect(await screen.findByText('temporary-duty-service-page')).toBeVisible()
    },
  )

  it.each(['workforce.people.view', 'workforce.attendance.review'])(
    'denies /employees/attendance when %s is the only granted capability',
    async (capability) => {
      capabilityState.allowed = new Set([capability])
      window.history.pushState({}, '', '/employees/attendance')
      render(<App />)

      expect(await screen.findByText("You don't have access to this page")).toBeVisible()
      expect(screen.queryByText('attendance-page')).not.toBeInTheDocument()
    },
  )

  it.each(['workforce.people.view', 'workforce.attendance.review'])(
    'denies /employees/company-stats when %s is the only granted capability',
    async (capability) => {
      capabilityState.allowed = new Set([capability])
      window.history.pushState({}, '', '/employees/company-stats')
      render(<App />)

      expect(await screen.findByText("You don't have access to this page")).toBeVisible()
      expect(screen.queryByText('company-stats-page')).not.toBeInTheDocument()
    },
  )

  it.each(['documents.generate', 'books.view'])(
    'denies /services when %s is the only granted capability',
    async (capability) => {
      capabilityState.allowed = new Set([capability])
      window.history.pushState({}, '', '/services')
      render(<App />)

      expect(await screen.findByText("You don't have access to this page")).toBeVisible()
      expect(screen.queryByText('application-page')).not.toBeInTheDocument()
    },
  )

  it('opens the Leave & Attendance catalog for a cover manager with no document or directory permissions', async () => {
    capabilityState.allowed = new Set(['workforce.duty_cover.manage'])
    window.history.pushState({}, '', '/services?group=leave')
    render(<App />)

    expect(await screen.findByText('application-page')).toBeVisible()
  })

  it('does not grant document form access to a cover-only manager', async () => {
    capabilityState.allowed = new Set(['workforce.duty_cover.manage'])
    window.history.pushState({}, '', '/services/general_book')
    render(<App />)

    expect(await screen.findByText("You don't have access to this page")).toBeVisible()
    expect(screen.queryByText('application-page')).not.toBeInTheDocument()
  })

  it('opens the cover service for a read-only workforce viewer even without manage permission', async () => {
    capabilityState.allowed = new Set(['workforce.people.view'])
    window.history.pushState({}, '', '/services/temporary-duty-cover')
    render(<App />)

    expect(await screen.findByText('temporary-duty-service-page')).toBeVisible()
    expect(screen.queryByText('application-page')).not.toBeInTheDocument()
  })

  it.each(['books.view', 'books.edit'])(
    'denies /scan-back when %s is the only granted capability',
    async (capability) => {
      capabilityState.allowed = new Set([capability])
      window.history.pushState({}, '', '/scan-back')
      render(<App />)

      expect(await screen.findByText("You don't have access to this page")).toBeVisible()
      expect(screen.queryByText('scanback-page')).not.toBeInTheDocument()
    },
  )

  it.each(['vehicles.view', 'vehicles.edit'])(
    'denies /vehicles/edit when %s is the only granted capability',
    async (capability) => {
      capabilityState.allowed = new Set([capability])
      window.history.pushState({}, '', '/vehicles/edit')
      render(<App />)

      expect(await screen.findByText("You don't have access to this page")).toBeVisible()
      expect(screen.queryByText('vehicle-edit-page')).not.toBeInTheDocument()
    },
  )

  it.each(['store.view', 'store.edit', 'documents.generate'])(
    'denies delivery scan when %s is the only granted capability',
    async (capability) => {
      capabilityState.allowed = new Set([capability])
      window.history.pushState({}, '', '/holdings/store/deliveries/scan')
      render(<App />)

      expect(await screen.findByText("You don't have access to this page")).toBeVisible()
      expect(screen.queryByText('store-delivery-scan-page')).not.toBeInTheDocument()
    },
  )

  it.each(['store.view', 'store.edit'])(
    'denies /assets/store/counts/new when %s is the only granted capability',
    async (capability) => {
      capabilityState.allowed = new Set([capability])
      window.history.pushState({}, '', '/holdings/store/counts/new')
      render(<App />)

      expect(await screen.findByText("You don't have access to this page")).toBeVisible()
      expect(screen.queryByText('store-count-page')).not.toBeInTheDocument()
    },
  )

  it('renders /books/approvals for an authenticated user with no capabilities — plain authenticated, not capability-gated', async () => {
    window.history.pushState({}, '', '/books/approvals')
    render(<App />)

    expect(await screen.findByText('approvals-page')).toBeVisible()
  })

  it('renders /books/approvals/run for an authenticated user with no capabilities — same rule as approvals', async () => {
    window.history.pushState({}, '', '/books/approvals/run')
    render(<App />)

    expect(await screen.findByText('sign-run-page')).toBeVisible()
    expect(screen.queryByText("You don't have access to this page")).not.toBeInTheDocument()
  })

  it('renders an assigned-record route for an authenticated user without book capabilities', async () => {
    window.history.pushState({}, '', '/books/42')
    render(<App />)

    expect(await screen.findByText('book-record-page')).toBeVisible()
    expect(screen.queryByText("You don't have access to this page")).not.toBeInTheDocument()
  })

  it('renders the signature-placement route for an authenticated user without book capabilities', async () => {
    window.history.pushState({}, '', '/documents/9/signature-placement')
    render(<App />)

    expect(await screen.findByText('signature-placement-page')).toBeVisible()
    expect(screen.queryByText("You don't have access to this page")).not.toBeInTheDocument()
  })

  it.each([
    ['/ledger?mail=42', '/ledger/email', '?mail=42'],
    ['/ledger?tab=email&view=followups', '/ledger/email', '?view=followups'],
  ] as const)('redirects legacy email link %s to %s keeping other params and navigation state', async (legacy, pathname, search) => {
    capabilityState.allowed = new Set(['ledger.view', 'books.ledger'])
    const state = { composePrefill: { subject: 'Private draft' } }
    window.history.pushState({ usr: state, key: 'legacy', idx: 0 }, '', legacy)
    render(<App />)

    expect(await screen.findByText('email-page')).toBeVisible()
    expect(window.location.pathname).toBe(pathname)
    expect(window.location.search).toBe(search)
    expect(JSON.parse(screen.getByTestId('email-state').textContent ?? 'null')).toEqual(state)
  })

  it('sends an email-only user from /ledger to /email', async () => {
    capabilityState.allowed = new Set(['ledger.view'])
    window.history.pushState({}, '', '/ledger')
    render(<App />)

    expect(await screen.findByText('email-page')).toBeVisible()
    expect(window.location.pathname).toBe('/ledger/email')
  })

  it('keeps a Books link on /ledger for a user with both capabilities', async () => {
    capabilityState.allowed = new Set(['ledger.view', 'books.ledger'])
    window.history.pushState({}, '', '/ledger?tab=books&box=inbox')
    render(<App />)

    expect(await screen.findByText('ledger-page')).toBeVisible()
    expect(window.location.pathname).toBe('/ledger')
  })

  it('denies /email to a Books Ledger user without ledger.view', async () => {
    capabilityState.allowed = new Set(['books.ledger'])
    window.history.pushState({}, '', '/ledger/email')
    render(<App />)

    expect(await screen.findByText("You don't have access to this page")).toBeVisible()
    expect(screen.queryByText('email-page')).not.toBeInTheDocument()
  })

  it('keeps the global books register denied with books.approve alone', async () => {
    capabilityState.allowed = new Set(['books.approve'])
    window.history.pushState({}, '', '/books')
    render(<App />)

    expect(await screen.findByText("You don't have access to this page")).toBeVisible()
    expect(screen.queryByText('books-page')).not.toBeInTheDocument()
  })
})

describe('App Assets landing route', () => {
  it.each([
    { caps: ['uniform.view'], pathname: '/holdings/uniform', page: 'uniform-page' },
    { caps: ['store.view'], pathname: '/holdings/store', page: 'store-dashboard-page' },
    { caps: ['store.view', 'uniform.view'], pathname: '/holdings/store', page: 'store-dashboard-page' },
    { caps: ['store.view', 'uniform.view', 'armory.view'], pathname: '/holdings/store', page: 'store-dashboard-page' },
    { caps: ['uniform.view', 'armory.view'], pathname: '/holdings/uniform', page: 'uniform-page' },
    { caps: ['armory.view'], pathname: '/holdings/armory', page: 'Armory store' },
    { caps: ['armory.edit'], pathname: '/holdings/store', page: "You don't have access to this page" },
    { caps: [], pathname: '/holdings/store', page: "You don't have access to this page" },
  ])('chooses the viewable default section for $caps', async ({ caps, pathname, page }) => {
    capabilityState.allowed = new Set(caps)
    window.history.pushState({}, '', '/holdings')
    render(<App />)

    expect(await screen.findByText(page)).toBeVisible()
    expect(window.location.pathname).toBe(pathname)
    if (!caps.some(cap => cap.endsWith('.view'))) {
      expect(screen.queryByText('store-dashboard-page')).not.toBeInTheDocument()
      expect(screen.queryByText('uniform-page')).not.toBeInTheDocument()
    } else {
      expect(screen.queryByRole('button', { name: 'Request access' })).not.toBeInTheDocument()
    }
  })

  it('waits for capabilities before choosing the Uniform-only destination', async () => {
    capabilityState.isLoading = true
    window.history.pushState({}, '', '/holdings')
    render(<App />)

    expect(window.location.pathname).toBe('/holdings')
    act(() => {
      capabilityState.allowed = new Set(['uniform.view'])
      capabilityState.isLoading = false
      capabilityState.revision += 1
      capabilityState.listeners.forEach((listener) => listener())
    })

    expect(await screen.findByText('uniform-page')).toBeVisible()
    expect(window.location.pathname).toBe('/holdings/uniform')
  })

  it.each([
    { caps: ['uniform.view'], pathname: '/holdings/store', page: 'store-dashboard-page' },
    { caps: ['store.view'], pathname: '/holdings/uniform', page: 'uniform-page' },
  ])('keeps the other child protected for $caps', async ({ caps, pathname, page }) => {
    capabilityState.allowed = new Set(caps)
    window.history.pushState({}, '', pathname)
    render(<App />)

    expect(await screen.findByText("You don't have access to this page")).toBeVisible()
    expect(screen.queryByText(page)).not.toBeInTheDocument()
    expect(window.location.pathname).toBe(pathname)
  })

  it('preserves the default Store access request when neither section is viewable', async () => {
    window.history.pushState({}, '', '/holdings')
    render(<App />)

    fireEvent.click(await screen.findByRole('button', { name: 'Request access' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Request' }))

    await waitFor(() => expect(api.requestPermission).toHaveBeenCalledExactlyOnceWith('store.view'))
    expect(window.location.pathname).toBe('/holdings/store')
    expect(screen.queryByText('store-dashboard-page')).not.toBeInTheDocument()
    expect(screen.queryByText('uniform-page')).not.toBeInTheDocument()
  })
})

describe('App Armory route', () => {
  beforeEach(() => {
    vi.mocked(api.listArmorySafes).mockResolvedValue([safeOne])
    vi.mocked(api.listArmoryItems).mockReset().mockResolvedValue([])
    vi.mocked(api.listArmoryPapers).mockReset().mockResolvedValue({ items: [handing], page: 1, page_size: 50, total: 1 })
    vi.mocked(api.getArmoryPaper).mockReset().mockResolvedValue(handing)
  })
  afterEach(() => { vi.restoreAllMocks() })

  it.each([[], ['armory.edit']].map(caps => ({ caps })))('blocks a paper deep link with $caps', async ({ caps }) => {
    capabilityState.allowed = new Set(caps)
    window.history.pushState({}, '', `/holdings/armory?tab=papers&paper=${handing.id}&print=1`)
    render(<App />)

    expect(await screen.findByText('Access to this area is managed by administrators and cannot be requested.')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Request access' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Print' })).not.toBeInTheDocument()
    expect(api.listArmorySafes).not.toHaveBeenCalled()
    expect(api.getArmoryPaper).not.toHaveBeenCalled()
  })

  it('lets a viewer open and print a paper without write controls', async () => {
    const user = userEvent.setup()
    const print = vi.spyOn(window, 'print').mockImplementation(() => {})
    capabilityState.allowed = new Set(['armory.view'])
    window.history.pushState({}, '', `/holdings/armory?tab=papers&paper=${handing.id}`)
    render(<App />)

    expect(await screen.findByRole('heading', { name: `Handed out: ${holder.name_en}` })).toBeVisible()
    for (const name of ['Hand out', 'Receive stock', 'Receive back', 'Cancel paper', 'Upload signed paper']) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
    }
    await user.click(screen.getByRole('button', { name: 'Print handing paper' }))
    await user.click(await screen.findByRole('button', { name: 'Print' }))
    expect(print).toHaveBeenCalledOnce()
  })

  it('lets an editor add the first safe', async () => {
    const user = userEvent.setup()
    capabilityState.allowed = new Set(['armory.view', 'armory.edit'])
    vi.mocked(api.listArmorySafes).mockResolvedValueOnce([])
    vi.mocked(api.createArmorySafe).mockResolvedValue(safeOne)
    window.history.pushState({}, '', '/holdings/armory')
    render(<App />)

    await user.click(await screen.findByRole('button', { name: 'Add safe' }))
    fireEvent.change(screen.getByLabelText(/^Safe name/), { target: { value: safeOne.name } })
    fireEvent.change(screen.getByLabelText(/^Work site/), { target: { value: 'Wathbah 1' } })
    await user.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByRole('button', { name: /Wathbah 1/, pressed: true })).toBeInTheDocument()
    expect(api.createArmorySafe).toHaveBeenCalledExactlyOnceWith({ name: safeOne.name, work_site: 'Wathbah 1' })
  })
})

describe('App legacy links', () => {
  it.each([
    ['/application', '/services', ''],
    [
      '/application?form=Inmate%20Conduct%20Violations&mode=stats&stats_month=2026-08',
      '/services/inmate_conduct_violations',
      '?mode=stats&stats_month=2026-08',
    ],
  ] as const)('sends the delivered link %s to its service URL', async (legacy, pathname, search) => {
    capabilityState.allowed = new Set(['documents.generate', 'books.view'])
    window.history.pushState({}, '', legacy)
    render(<App />)

    expect(await screen.findByText('application-page')).toBeVisible()
    expect(window.location.pathname).toBe(pathname)
    expect(window.location.search).toBe(search)
  })
})

describe('App unknown paths', () => {
  it('shows Not found at the requested URL instead of the dashboard', async () => {
    window.history.pushState({}, '', '/nope')
    render(<App />)

    expect(await screen.findByRole('heading', { level: 1, name: /page not found/i })).toBeVisible()
    expect(screen.queryByText('dashboard-page')).not.toBeInTheDocument()
    expect(window.location.pathname).toBe('/nope')
  })
})

describe('App scoped role routes', () => {
  it.each([
    { role: 'fleet_reporter', stream: false, push: true },
    { role: 'inmate_reporter', stream: false, push: true },
    { role: null, stream: true, push: true },
  ] as const)('sets stream=$stream and push=$push for $role', async ({ role, stream, push }) => {
    sessionState.scoped_role = role
    render(<App />)
    expect(await screen.findByText('dashboard-page')).toBeVisible()
    expect(useNotificationStream).toHaveBeenLastCalledWith(stream, { pushEnabled: push })
  })

  it.each(['/employees', '/settings', '/vehicles/42', '/ledger', '/books/approvals', '/books/approvals/run'])('redirects a fleet reporter away from %s', async (path) => {
    sessionState.scoped_role = 'fleet_reporter'
    // Even stale/broader capability data cannot widen the scoped shell.
    capabilityState.allowed = new Set(['employees.view', 'settings.view', 'ledger.view', 'books.view'])
    window.history.pushState({}, '', path)
    render(<App />)

    expect(await screen.findByText('dashboard-page')).toBeVisible()
    expect(window.location.pathname).toBe('/')
  })

  it('waits for capabilities before deciding whether a fleet vehicle link is allowed', async () => {
    sessionState.scoped_role = 'fleet_reporter'
    capabilityState.isLoading = true
    window.history.pushState({}, '', '/vehicles/42')
    render(<App />)

    expect(window.location.pathname).toBe('/vehicles/42')
    expect(screen.queryByText('dashboard-page')).not.toBeInTheDocument()
    expect(screen.queryByText('vehicle-detail-page')).not.toBeInTheDocument()
    act(() => {
      capabilityState.allowed.add('vehicles.view')
      capabilityState.isLoading = false
      capabilityState.revision += 1
      capabilityState.listeners.forEach((listener) => listener())
    })

    expect(await screen.findByText('vehicle-detail-page')).toBeVisible()
    expect(window.location.pathname).toBe('/vehicles/42')
  })

  it('redirects a fleet vehicle link once resolved capabilities deny it', async () => {
    sessionState.scoped_role = 'fleet_reporter'
    capabilityState.isLoading = true
    window.history.pushState({}, '', '/vehicles/42')
    render(<App />)

    expect(window.location.pathname).toBe('/vehicles/42')
    act(() => {
      capabilityState.isLoading = false
      capabilityState.revision += 1
      capabilityState.listeners.forEach((listener) => listener())
    })

    expect(await screen.findByText('dashboard-page')).toBeVisible()
    expect(window.location.pathname).toBe('/')
  })
})
