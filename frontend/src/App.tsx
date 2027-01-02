import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createBrowserRouter, Navigate, Route, RouterProvider, Routes, useLocation, useNavigate, useParams } from 'react-router-dom'

import { FeedbackFormHost } from '@/components/feedback/FeedbackFormHost'
import { AppToaster } from '@/components/shell/AppToaster'
import { CommandPalette } from '@/components/shell/CommandPalette'
import { BottomTabBar } from '@/components/shell/BottomTabBar'
import { HomeScreenIconNotice } from '@/components/shell/HomeScreenIconNotice'
import { LockOverlay } from '@/components/shell/LockOverlay'
import { MobileTopBar } from '@/components/shell/MobileTopBar'
import { NavDrawer } from '@/components/shell/NavDrawer'
import { RequireAnyCapability, RequireCapability } from '@/components/shell/RequireCapability'
import { TopNav } from '@/components/shell/TopNav'
import { ErrorBoundary } from '@/components/ui/error-boundary'
import { NotFoundPage } from '@/pages/NotFoundPage'
import { PageError, SessionError } from '@/pages/PageError'
import { ShortcutsHelpDialog } from '@/components/ui/shortcuts-help'
import { EmployeeLookupPage } from '@/pages/employees/EmployeeLookupPage'
import { LoginPage } from '@/pages/auth/LoginPage'
import { MigrationGate } from '@/pages/system/MigrationWizard'
import { RecordDeleteProvider } from '@/pages/books/RecordDeleteProvider'
import { ARMORY_PATH } from '@/pages/assets/armory/armoryUrl'
import { TooltipProvider } from '@/components/ui/tooltip'
import { KeyboardShortcutsProvider } from '@/lib/keyboardShortcuts'
import { useShortcutAction } from '@/lib/useKeyboardShortcuts'
import { AuthProvider } from '@/lib/AuthProvider'
import { useAuth } from '@/lib/authContext'
import { AppLockContext } from '@/lib/appLockContext'
import { ARMORY_VIEW_CAP } from '@/lib/armory'
import { TRAINING_PATH, TRAINING_VIEW_CAP } from '@/lib/training'
import { FEEDBACK_MANAGE_CAP } from '@/lib/feedback'
import { FRIDAY_DUTY_READ_CAPS } from '@/lib/fridayDutyAccess'
import { DUTY_COVER_READ_CAPS, DUTY_COVER_SERVICE_PATH, DUTY_LOCATIONS_PATH, DUTY_TRANSFER_CAPS } from '@/lib/dutyCover'
import { useCapabilities } from '@/lib/useCapabilities'
import { useHomeScreenIconNotice } from '@/lib/useHomeScreenIconNotice'
import { useIsMobile } from '@/lib/useIsMobile'
import { ATTENDANCE_ROSTER_CAPS } from '@/lib/workforceAttendance'
import { DEFAULT_IDLE_LOCK_SECONDS, useLockState } from '@/lib/useLockState'
import { type Page, PAGE_PATHS, buildPagePath } from '@/lib/pageNav'
import { BOOKS_LEDGER_CAP, EMAIL_CAP, RECORDS_CAP } from '@/lib/paperAccess'
import { serviceHref } from '@/lib/quickActions'
import { scopedRoleOf, scopedRouteAllowed } from '@/lib/scopedRole'
import { canOpenServiceCatalog, canUseDocumentServices } from '@/lib/servicePermissions'
import {
  loadAbsencesPage,
  loadArmoryPage,
  loadAccessRequestsPage,
  loadActivityPrintPage,
  loadApplicationPage,
  loadApprovalsPage,
  loadSignRunPage,
  loadAttendancePage,
  loadAttendancePrintPage,
  loadBookRecordPage,
  loadBooksPage,
  loadCompanyStatsPage,
  loadDashboardPage,
  loadDutyLocationsPage,
  loadEmailPage,
  loadFridayDutyPage,
  loadEmployeeDetailPage,
  loadEmployeeEditPage,
  loadDebugConsolePage,
  loadEmployeesOrgTreePage,
  loadExpiryPage,
  loadFeedbackInboxPage,
  loadPermissionsPage,
  loadIntakePage,
  loadLeavesPage,
  loadLedgerPage,
  loadPermitsPage,
  loadStoreCountPage,
  loadStoreCountsPage,
  loadStoreDashboardPage,
  loadStoreDeliveriesPage,
  loadStoreDeliveryScanPage,
  loadStoreDisposalsPage,
  loadStoreMovementsPage,
  loadStoreItemsPage,
  loadVehicleAccidentLetterPage,
  loadVehicleAccidentsPage,
  loadVehicleEditPage,
  loadVehicleImportPage,
  loadVehicleDetailPage,
  loadVehicleFinesLetterPage,
  loadVehicleFinesPage,
  loadVehicleFinesReportPage,
  loadVehicleMaintenancePage,
  loadVehicleMovementsPage,
  loadVehicleRenewalsPage,
  loadVehiclesHubPage,
  loadScanBackPage,
  loadScanInboxPage,
  loadTodayPage,
  loadEmployeeRequestsPage,
  loadSendToGroupPage,
  loadSignaturePlacementPage,
  loadSettingsPage,
  loadTemporaryDutyServicePage,
  loadTimesheetPage,
} from '@/lib/routeLoaders'
import { useNotificationStream } from '@/hooks/useNotificationStream'
import { useReportClientErrors } from '@/lib/reportClientErrors'
import { createQueryCache } from '@/lib/deviceCache'
import { TopProgressBar } from './components/refresh/TopProgressBar'
import { useRefreshHotkeys } from './hooks/useRefreshHotkeys'
import { ScanBackDock } from './pages/scanBack/ScanBackDock'
import { ScanBackGate } from './pages/scanBack/ScanBackGate'
import '@/lib/i18n'

// Code-split the HugeRTE-using pages (Application, Ledger) and the larger
// list pages — each carries its own ~30-80 KB of feature code that doesn't
// belong in the initial bundle. The import functions live in routeLoaders.ts
// so nav surfaces can prefetch a chunk on hover/focus before lazy() needs it.
const ApplicationPage = lazy(loadApplicationPage)
const BooksPage = lazy(loadBooksPage)
const ApprovalsPage = lazy(loadApprovalsPage)
const SignRunPage = lazy(loadSignRunPage)
const BookRecordPage = lazy(loadBookRecordPage)
const WordSessionPage = lazy(() => import('@/pages/books/WordSessionPage').then((m) => ({ default: m.WordSessionPage })))
const WordTemplateSessionPage = lazy(() => import('@/pages/books/WordTemplateSessionPage').then((m) => ({ default: m.WordTemplateSessionPage })))
const LeavesPage = lazy(loadLeavesPage)
const PermitsPage = lazy(loadPermitsPage)
const VehiclesHubPage = lazy(loadVehiclesHubPage)
const VehicleDetailPage = lazy(loadVehicleDetailPage)
const VehicleEditPage = lazy(loadVehicleEditPage)
const VehicleImportPage = lazy(loadVehicleImportPage)
const VehicleFinesLetterPage = lazy(loadVehicleFinesLetterPage)
const VehicleFinesPage = lazy(loadVehicleFinesPage)
const VehicleFinesReportPage = lazy(loadVehicleFinesReportPage)
const VehicleAccidentsPage = lazy(loadVehicleAccidentsPage)
const VehicleAccidentLetterPage = lazy(loadVehicleAccidentLetterPage)
const VehicleMaintenancePage = lazy(loadVehicleMaintenancePage)
const VehicleMovementsPage = lazy(loadVehicleMovementsPage)
const VehicleRenewalsPage = lazy(loadVehicleRenewalsPage)
const StoreDashboardPage = lazy(loadStoreDashboardPage)
const StoreItemsPage = lazy(loadStoreItemsPage)
const StoreDeliveriesPage = lazy(loadStoreDeliveriesPage)
const StoreDeliveryScanPage = lazy(loadStoreDeliveryScanPage)
const StoreCountsPage = lazy(loadStoreCountsPage)
const StoreCountPage = lazy(loadStoreCountPage)
const StoreDisposalsPage = lazy(loadStoreDisposalsPage)
const StoreMovementsPage = lazy(loadStoreMovementsPage)
const UniformPage = lazy(() => import('@/pages/assets/uniform/UniformPage').then(m => ({ default: m.UniformPage })))
const ArmoryPage = lazy(loadArmoryPage)
const LedgerPage = lazy(loadLedgerPage)
const EmailPage = lazy(loadEmailPage)
const SettingsPage = lazy(loadSettingsPage)
const DashboardPage = lazy(loadDashboardPage)
const AttendancePage = lazy(loadAttendancePage)
const CompanyStatsPage = lazy(loadCompanyStatsPage)
const AbsencesPage = lazy(loadAbsencesPage)
const TrainingPage = lazy(() =>
  import('@/pages/training/TrainingPage').then((m) => ({ default: m.TrainingPage })),
)
const CoursePage = lazy(() =>
  import('@/pages/training/CoursePage').then((m) => ({ default: m.CoursePage })),
)
const EmployeesOrgTreePage = lazy(loadEmployeesOrgTreePage)
const EmployeeDetailPage = lazy(loadEmployeeDetailPage)
const EmployeeEditPage = lazy(loadEmployeeEditPage)
// Statement print setups: full pages beside the file, so Back leaves the preview.
const ActivityPrintPage = lazy(loadActivityPrintPage)
const AttendancePrintPage = lazy(loadAttendancePrintPage)
// The monthly time sheet is a subpage of Employees, not a top-nav entry, so it
// is code-split here and routed beside the employee routes below.
const TimesheetPage = lazy(loadTimesheetPage)
const AccessRequestsPage = lazy(loadAccessRequestsPage)
const PermissionsPage = lazy(loadPermissionsPage)
const SecretClearancePage = lazy(() => import('@/pages/access/SecretClearancePage').then((m) => ({ default: m.SecretClearancePage })))
const DebugConsolePage = lazy(loadDebugConsolePage)
const ExpiryPage = lazy(loadExpiryPage)
const FeedbackInboxPage = lazy(loadFeedbackInboxPage)
const IntakePage = lazy(loadIntakePage)
const DutyLocationsPage = lazy(loadDutyLocationsPage)
const FridayDutyPage = lazy(loadFridayDutyPage)
const TemporaryDutyServicePage = lazy(loadTemporaryDutyServicePage)
const ScanInboxPage = lazy(loadScanInboxPage)
const TodayPage = lazy(loadTodayPage)
const EmployeeRequestsPage = lazy(loadEmployeeRequestsPage)
const SendToGroupPage = lazy(loadSendToGroupPage)
const ScanBackPage = lazy(loadScanBackPage)
const SignaturePlacementPage = lazy(loadSignaturePlacementPage)
const MyFeedbackPage = lazy(() => import('@/pages/feedback/MyFeedbackPage').then((m) => ({ default: m.MyFeedbackPage })))
const FeedbackFaqPage = lazy(() => import('@/pages/feedback/FeedbackFaqPage').then((m) => ({ default: m.FeedbackFaqPage })))
const MyFeedbackDetailPage = lazy(() => import('@/pages/feedback/MyFeedbackDetailPage').then((m) => ({ default: m.MyFeedbackDetailPage })))

export const DEFAULT_QUERY_STALE_TIME = 60_000

const queryClient = new QueryClient({
  queryCache: createQueryCache(),
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: true,   // return-to-app => silently fresh (if stale)
      refetchOnReconnect: true,     // after a gap, refetch only what is stale
      staleTime: DEFAULT_QUERY_STALE_TIME, // SSE + mutations keep data fresh; gates focus/remount refetches
      gcTime: 5 * 60_000,
    },
  },
})

function PageSuspenseFallback(): React.JSX.Element {
  return (
    <div className="flex flex-1 items-center justify-center">
      <div className="h-6 w-6 animate-spin rounded-full border-2 border-muted border-t-foreground" />
    </div>
  )
}

function RefreshShellHost() {
  useRefreshHotkeys()
  return null
}

/**
 * Maps the legacy page-id navigation prop onto react-router's `useNavigate`
 * so DashboardPage / LedgerPage keep working without a sweeping rewrite.
 */
function useNavigatePage(): (page: Page, id?: string) => void {
  const navigate = useNavigate()
  return (page, id) => navigate(buildPagePath(page, id))
}

function DashboardRoute(): React.JSX.Element {
  const navigatePage = useNavigatePage()
  return <DashboardPage onNavigate={navigatePage} />
}

function EmailRoute(): React.JSX.Element {
  const navigatePage = useNavigatePage()
  return <EmailPage onNavigate={navigatePage} />
}

/** Legacy Ledger links and email-only users land on `/ledger/email` before the Books Ledger gate. */
function LedgerRoute(): React.JSX.Element {
  const location = useLocation()
  const { has, isLoading } = useCapabilities()
  const params = new URLSearchParams(location.search)
  const tab = params.get('tab')
  const wantsEmail = tab === 'email' || (tab !== 'books' && (params.has('mail') || params.has('action')))
  const emailOnly = !isLoading && has(EMAIL_CAP) && !has(BOOKS_LEDGER_CAP)
  if (wantsEmail || emailOnly) {
    params.delete('tab')
    const search = params.toString()
    return (
      <Navigate
        replace
        to={{ pathname: '/ledger/email', search: search ? `?${search}` : '', hash: location.hash }}
        state={location.state}
      />
    )
  }
  return (
    <RequireCapability cap={BOOKS_LEDGER_CAP}>
      <LedgerPage />
    </RequireCapability>
  )
}

function DutyLocationsRoute(): React.JSX.Element {
  return (
    <RequireCapability cap={DUTY_TRANSFER_CAPS[0]}>
      <RequireCapability cap={DUTY_TRANSFER_CAPS[1]}>
        <DutyLocationsPage />
      </RequireCapability>
    </RequireCapability>
  )
}

function ServicesRoute({ scoped }: { scoped: boolean }): React.JSX.Element {
  const { slug } = useParams<{ slug?: string }>()
  const { has, isLoading } = useCapabilities()
  if (isLoading) return <PageSuspenseFallback />
  // Scoped roles keep document-only catalog access; standalone Friday and
  // cover grants are not part of their fixed route ceiling.
  const allowed = canUseDocumentServices(has) || (!scoped && !slug && canOpenServiceCatalog(has))
  if (allowed) return <ApplicationPage />

  return (
    <RequireCapability cap="documents.generate">
      <RequireAnyCapability caps={[RECORDS_CAP, BOOKS_LEDGER_CAP]}>
        <ApplicationPage />
      </RequireAnyCapability>
    </RequireCapability>
  )
}

export function AssetsRedirect(): React.JSX.Element {
  const { has, isLoading } = useCapabilities()
  if (isLoading) return <PageSuspenseFallback />

  // Store's route shows the unavailable page when no section is viewable.
  const destination = has('store.view') ? '/holdings/store'
    : has('uniform.view') ? '/holdings/uniform'
    : has(ARMORY_VIEW_CAP) ? ARMORY_PATH
    : '/holdings/store'
  return <Navigate to={destination} replace />
}

/** `/application?form=x&…` links already went out by SMS/push/bookmark. */
function LegacyApplicationRedirect(): React.JSX.Element {
  const params = new URLSearchParams(useLocation().search)
  const form = params.get('form')
  params.delete('form')
  const search = params.toString()
  return (
    <Navigate replace to={{ pathname: form ? serviceHref(form) : '/services', search: search ? `?${search}` : '' }} />
  )
}

function PaletteShortcut({ onSearch }: { onSearch?: () => void }): null {
  useShortcutAction('focusSearch', () => {
    if (!onSearch || document.querySelector('[role="dialog"], [role="alertdialog"]')) return false
    onSearch()
  })
  return null
}

function Shell(): React.JSX.Element {
  const { t } = useTranslation()
  const { status, logout, user, refetch } = useAuth()
  const dismissIconNotice = useHomeScreenIconNotice()
  const lockTimeoutMs = (user?.idle_lock_seconds ?? DEFAULT_IDLE_LOCK_SECONDS) * 1000
  const { locked, lock, unlock } = useLockState(status === 'authed', lockTimeoutMs)
  const navigate = useNavigate()
  const location = useLocation()
  const isMobile = useIsMobile()
  const [drawerOpen, setDrawerOpen] = useState(false)
  // The phone bar's menu button: the drawer hands focus back to it on close (see NavDrawer.returnFocusRef).
  const menuButtonRef = useRef<HTMLButtonElement>(null)
  const role = scopedRoleOf(user)
  const scoped = role !== null
  const { capabilities, has, isLoading: capabilitiesLoading, retry: retryCapabilities } = useCapabilities()
  const normalizedPath = location.pathname.replace(/\/+$/, '') || '/'
  const waitingForScopedCapabilities = role === 'fleet_reporter' && capabilitiesLoading
  const routeAllowed = role === null || scopedRouteAllowed(role, normalizedPath, has)
  // Scoped roles receive their permitted pushes without opening counts/SSE.
  useNotificationStream(status === 'authed' && !scoped, {
    pushEnabled: status === 'authed',
  })
  useReportClientErrors(status === 'authed' && !scoped)
  const [palette, setPalette] = useState<{ owner: number; grants: string[] } | null>(null)
  const canSearch = status === 'authed' && !scoped && has('app.access')
  const onSearch = canSearch && !locked && user
    ? () => setPalette({ owner: user.id, grants: [...capabilities] })
    : undefined
  // The shell survives sign-in changes in other tabs. Drop the dialog and its
  // local results before rendering for a new account or changed permissions.
  if (palette && (
    !onSearch || palette.owner !== user?.id ||
    palette.grants.length !== capabilities.size || !palette.grants.every(has)
  )) {
    setPalette(null)
  }

  // Web Push deep-link: the service worker postMessages the target path when a
  // notification is clicked; route client-side (React Router) so an already-open
  // app — notably iOS standalone PWAs — navigates to the item instead of doing a
  // blank full reload.
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
    const onMessage = (e: MessageEvent): void => {
      const data = e.data as { type?: string; url?: string } | null
      if (data?.type === 'notification-navigate' && typeof data.url === 'string') {
        navigate(data.url)
      }
    }
    navigator.serviceWorker.addEventListener('message', onMessage)
    return () => navigator.serviceWorker.removeEventListener('message', onMessage)
  }, [navigate])

  // Auth gate: resolve the session before showing the app chrome.
  if (status === 'loading') {
    return (
      <div className="flex h-dvh items-center justify-center bg-background">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-muted border-t-foreground" />
      </div>
    )
  }
  if (status === 'unknown') return <SessionError retry={() => void refetch()} />
  if (status === 'anon') {
    return (
      <>
        {dismissIconNotice && <HomeScreenIconNotice onDismiss={dismissIconNotice} />}
        <LoginPage />
        <AppToaster />
      </>
    )
  }

  return (
    <AppLockContext.Provider value={locked}>
      {canSearch && <PaletteShortcut onSearch={onSearch} />}
      {/* h-dvh, not h-screen: per the CSS spec 100vh is the LARGE viewport (iOS Safari with retracted toolbars),
          taller than the visible area while the toolbars show, so the shell could out-grow the screen and give the
          document a scroll range. dvh follows the visible viewport and equals vh on desktop. Not verified on a
          real iPhone (see DESIGN.md). */}
      <div className="flex h-dvh flex-col bg-background">
        <TopProgressBar />
        <a
          href="#main-content"
          data-print-hide
          className="sr-only focus:not-sr-only focus:absolute focus:inset-inline-start-4 focus:top-4 focus:z-[100] focus:rounded-md focus:bg-primary focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-primary-foreground focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2"
        >
          {t('a11y.skipToContent')}
        </a>
        {isMobile ? (
          <>
            <MobileTopBar
              onBurger={() => setDrawerOpen(true)}
              menuButtonRef={menuButtonRef}
              onLock={lock}
              onOpenSettings={() => navigate(PAGE_PATHS.settings)}
              onSignOut={() => void logout()}
              onSearch={onSearch}
            />
            <NavDrawer open={drawerOpen} onOpenChange={setDrawerOpen} returnFocusRef={menuButtonRef} />
          </>
        ) : (
          <TopNav
            onLock={lock}
            onOpenSettings={() => navigate(PAGE_PATHS.settings)}
            onSignOut={() => void logout()}
          />
        )}
        {dismissIconNotice && <HomeScreenIconNotice onDismiss={dismissIconNotice} />}
        <div className="flex flex-1 overflow-hidden">
          <Suspense fallback={<PageSuspenseFallback />}>
            {/* Route-keyed entrance: remounting on pathname change replays the
                shared fade-up so every page gets a consistent enter motion
                (reduced-motion guarded in index.css). /services/* shares one key
                so the catalog stays mounted under its forms. */}
            <main id="main-content" tabIndex={-1} key={normalizedPath.startsWith('/services/') ? '/services' : location.pathname} className="anim-fade-up flex flex-1 overflow-hidden pb-[var(--mobile-dock-clearance)]">
            {/* Inside the shell, so a page that fails leaves the menu working. Another account
                signing in clears it too: a report may hold what the first one typed. */}
            <ErrorBoundary inShell resetKey={`${user?.id}:${location.pathname}`}>
            {waitingForScopedCapabilities ? <PageSuspenseFallback /> : !routeAllowed ? (
              retryCapabilities ? <PageError error={null} retry={retryCapabilities} /> : <NotFoundPage />
            ) : (
              <Routes>
              <Route path="/" element={<DashboardRoute />} />
              <Route
                path="/employees"
                element={
                  <RequireCapability cap="employees.view">
                    <EmployeeLookupPage />
                  </RequireCapability>
                }
              />
              {/* A static segment outranks a dynamic one in React Router's route
                  ranking, so this is not swallowed by `/employees/:id`. */}
              <Route
                path="/employees/timesheet"
                element={
                  <RequireCapability cap="timesheet.view">
                    <TimesheetPage />
                  </RequireCapability>
                }
              />
              {/* Static segment: react-router ranks it above /employees/:id
                  regardless of order, and employee ids are G-numbers anyway. */}
              <Route
                path="/employees/attendance"
                element={
                  <RequireCapability cap={ATTENDANCE_ROSTER_CAPS[0]}>
                    <RequireCapability cap={ATTENDANCE_ROSTER_CAPS[1]}>
                      <AttendancePage />
                    </RequireCapability>
                  </RequireCapability>
                }
              />
              <Route
                path="/employees/company-stats"
                element={
                  <RequireCapability cap={ATTENDANCE_ROSTER_CAPS[0]}>
                    <RequireCapability cap={ATTENDANCE_ROSTER_CAPS[1]}>
                      <CompanyStatsPage />
                    </RequireCapability>
                  </RequireCapability>
                }
              />
              <Route
                path="/employees/org-tree"
                element={
                  <RequireCapability cap="employees.view">
                    <EmployeesOrgTreePage />
                  </RequireCapability>
                }
              />
              <Route
                path="/employees/:id"
                element={
                  <RequireCapability cap="employees.view">
                    <EmployeeDetailPage />
                  </RequireCapability>
                }
              />
              <Route
                path="/employees/:id/edit"
                element={
                  <RequireAnyCapability caps={['employees.edit', 'employees.change_id']}>
                    <EmployeeEditPage />
                  </RequireAnyCapability>
                }
              />
              <Route
                path="/employees/:id/activity/print"
                element={
                  <RequireCapability cap="employees.view">
                    <ActivityPrintPage />
                  </RequireCapability>
                }
              />
              <Route
                path="/employees/:id/attendance/print"
                element={
                  <RequireCapability cap="employees.view">
                    <AttendancePrintPage />
                  </RequireCapability>
                }
              />
              <Route
                path={DUTY_COVER_SERVICE_PATH}
                element={
                  <RequireAnyCapability caps={DUTY_COVER_READ_CAPS}>
                    <TemporaryDutyServicePage />
                  </RequireAnyCapability>
                }
              />
              {/* The catalog and its document forms share one mounted page. */}
              <Route path="/services/:slug?" element={<ServicesRoute scoped={scoped} />} />
              <Route path="/application" element={<LegacyApplicationRedirect />} />
              <Route
                path="/friday-duty"
                element={
                  <RequireAnyCapability caps={FRIDAY_DUTY_READ_CAPS}>
                    <FridayDutyPage />
                  </RequireAnyCapability>
                }
              />
              <Route
                path="/books"
                element={
                  <RequireCapability cap="books.view">
                    <BooksPage />
                  </RequireCapability>
                }
              />
              {/* Static segment outranks /books/:id in react-router's ranking —
                  same pattern as /employees/timesheet. Authenticated only: a
                  pending signature/review assignment grants worklist access
                  without books.view/books.approve — the API owns that decision,
                  same as /books/:id below. */}
              <Route path="/books/approvals" element={<ApprovalsPage />} />
              <Route path="/books/approvals/run" element={<SignRunPage />} />
              <Route
                path="/books/word-templates/:sessionId"
                element={<RequireCapability cap="books.templates"><WordTemplateSessionPage /></RequireCapability>}
              />
              <Route
                path="/books/:id/word"
                element={<RequireAnyCapability caps={['books.edit', 'books.author']}><WordSessionPage /></RequireAnyCapability>}
              />
              {/* Pending approval/reviewer assignment is row authority even
                  without global book caps; the API owns that decision. */}
              <Route path="/books/:id" element={<BookRecordPage />} />
              {/* Reached only via `AdjustSignatureAction` — the same
                  row-authority gate as `/books/:id`, not a top-nav capability
                  route (approval-signature-placement plan §9.1). */}
              <Route
                path="/documents/:documentId/signature-placement"
                element={<SignaturePlacementPage />}
              />
              <Route
                path="/scan-back"
                element={
                  <RequireCapability cap="books.view">
                    <RequireCapability cap="books.edit">
                      <ScanBackPage />
                    </RequireCapability>
                  </RequireCapability>
                }
              />
              <Route
                path="/leaves"
                element={
                  <RequireCapability cap="leaves.view">
                    <LeavesPage />
                  </RequireCapability>
                }
              />
              <Route
                path={TRAINING_PATH}
                element={
                  <RequireCapability cap={TRAINING_VIEW_CAP}>
                    <TrainingPage />
                  </RequireCapability>
                }
              />
              <Route
                path={`${TRAINING_PATH}/:id`}
                element={
                  <RequireCapability cap={TRAINING_VIEW_CAP}>
                    <CoursePage />
                  </RequireCapability>
                }
              />
              <Route
                path="/absences"
                element={
                  <RequireCapability cap="leaves.view">
                    <AbsencesPage />
                  </RequireCapability>
                }
              />
              <Route
                path="/permits"
                element={
                  <RequireCapability cap="permits.view">
                    <PermitsPage />
                  </RequireCapability>
                }
              />
              <Route
                path="/vehicles"
                element={
                  <RequireCapability cap="vehicles.view">
                    <VehiclesHubPage />
                  </RequireCapability>
                }
              />
              <Route
                path="/vehicles/movements"
                element={
                  <RequireCapability cap="vehicles.view">
                    <VehicleMovementsPage />
                  </RequireCapability>
                }
              />
              <Route
                path="/vehicles/fines"
                element={
                  <RequireCapability cap="vehicles.view">
                    <VehicleFinesPage />
                  </RequireCapability>
                }
              />
              <Route
                path="/vehicles/fines-report"
                element={
                  <RequireCapability cap="vehicles.view">
                    <VehicleFinesReportPage />
                  </RequireCapability>
                }
              />
              <Route
                path="/vehicles/accidents"
                element={
                  <RequireCapability cap="vehicles.view">
                    <VehicleAccidentsPage />
                  </RequireCapability>
                }
              />
              <Route
                path="/vehicles/accidents/:accidentId/letter"
                element={
                  <RequireCapability cap="vehicles.view">
                    <VehicleAccidentLetterPage />
                  </RequireCapability>
                }
              />
              <Route
                path="/vehicles/maintenance"
                element={
                  <RequireCapability cap="vehicles.view">
                    <VehicleMaintenancePage />
                  </RequireCapability>
                }
              />
              <Route
                path="/vehicles/renewals"
                element={
                  <RequireCapability cap="vehicles.view">
                    <VehicleRenewalsPage />
                  </RequireCapability>
                }
              />
              <Route
                path="/vehicles/import"
                element={
                  <RequireCapability cap="vehicles.view">
                    <RequireCapability cap="vehicles.edit">
                      <VehicleImportPage />
                    </RequireCapability>
                  </RequireCapability>
                }
              />
              <Route
                path="/vehicles/edit"
                element={
                  <RequireCapability cap="vehicles.view">
                    <RequireCapability cap="vehicles.edit">
                      <VehicleEditPage />
                    </RequireCapability>
                  </RequireCapability>
                }
              />
              <Route
                path="/vehicles/edit/:id"
                element={
                  <RequireCapability cap="vehicles.view">
                    <RequireCapability cap="vehicles.edit">
                      <VehicleEditPage />
                    </RequireCapability>
                  </RequireCapability>
                }
              />
              <Route
                path="/vehicles/:id"
                element={
                  <RequireCapability cap="vehicles.view">
                    <VehicleDetailPage />
                  </RequireCapability>
                }
              />
              <Route
                path="/vehicles/:id/fines-letter"
                element={
                  <RequireCapability cap="vehicles.view">
                    <VehicleFinesLetterPage />
                  </RequireCapability>
                }
              />
              <Route path="/holdings" element={<AssetsRedirect />} />
              <Route
                path="/holdings/uniform"
                element={<RequireCapability cap="uniform.view"><UniformPage /></RequireCapability>}
              />
              <Route
                path={ARMORY_PATH}
                element={<RequireCapability cap={ARMORY_VIEW_CAP}><ArmoryPage /></RequireCapability>}
              />
              <Route
                path="/holdings/store"
                element={
                  <RequireCapability cap="store.view">
                    <StoreDashboardPage />
                  </RequireCapability>
                }
              />
              <Route
                path="/holdings/store/items"
                element={
                  <RequireCapability cap="store.view">
                    <StoreItemsPage />
                  </RequireCapability>
                }
              />
              <Route
                path="/holdings/store/deliveries"
                element={
                  <RequireCapability cap="store.view">
                    <StoreDeliveriesPage />
                  </RequireCapability>
                }
              />
              <Route
                path="/holdings/store/deliveries/scan"
                element={
                  <RequireCapability cap="store.view">
                    <RequireCapability cap="store.edit">
                      <StoreDeliveryScanPage />
                    </RequireCapability>
                  </RequireCapability>
                }
              />
              <Route
                path="/holdings/store/counts"
                element={
                  <RequireCapability cap="store.view">
                    <StoreCountsPage />
                  </RequireCapability>
                }
              />
              <Route
                path="/holdings/store/counts/new"
                element={
                  <RequireCapability cap="store.view">
                    <RequireCapability cap="store.edit">
                      <StoreCountPage />
                    </RequireCapability>
                  </RequireCapability>
                }
              />
              <Route
                path="/holdings/store/counts/:id"
                element={
                  <RequireCapability cap="store.view">
                    <RequireCapability cap="store.edit">
                      <StoreCountPage />
                    </RequireCapability>
                  </RequireCapability>
                }
              />
              <Route
                path="/holdings/store/disposals"
                element={
                  <RequireCapability cap="store.view">
                    <StoreDisposalsPage />
                  </RequireCapability>
                }
              />
              <Route
                path="/holdings/store/movements"
                element={<RequireCapability cap="store.view"><StoreMovementsPage /></RequireCapability>}
              />
              <Route path="/ledger" element={<LedgerRoute />} />
              <Route
                path="/ledger/email"
                element={
                  <RequireCapability cap={EMAIL_CAP}>
                    <EmailRoute />
                  </RequireCapability>
                }
              />
              <Route
                path="/settings"
                element={
                  <RequireCapability cap="settings.view">
                    <SettingsPage />
                  </RequireCapability>
                }
              />
              <Route
                path="/debug"
                element={
                  <RequireCapability cap="system.admin">
                    <DebugConsolePage />
                  </RequireCapability>
                }
              />
              <Route
                path="/expiry"
                element={
                  <RequireCapability cap="expiry.view">
                    <ExpiryPage />
                  </RequireCapability>
                }
              />
              <Route path={DUTY_LOCATIONS_PATH} element={<DutyLocationsRoute />} />
              <Route
                path="/intake"
                element={
                  <RequireCapability cap="documents.scan">
                    <IntakePage />
                  </RequireCapability>
                }
              />
              <Route
                path="/scan-inbox"
                element={
                  <RequireCapability cap="documents.scan">
                    <ScanInboxPage />
                  </RequireCapability>
                }
              />
              <Route
                path="/today"
                element={
                  <RequireCapability cap="app.access">
                    <TodayPage />
                  </RequireCapability>
                }
              />
              <Route
                path="/employee-requests"
                element={
                  <RequireCapability cap="portal.manage">
                    <EmployeeRequestsPage />
                  </RequireCapability>
                }
              />
              <Route
                path="/access-requests"
                element={
                  <RequireCapability cap="users.manage">
                    <AccessRequestsPage />
                  </RequireCapability>
                }
              />
              <Route
                path="/feedback-inbox/:id?"
                element={
                  <RequireCapability cap={FEEDBACK_MANAGE_CAP}>
                    <FeedbackInboxPage />
                  </RequireCapability>
                }
              />
              <Route
                path="/messages/broadcast"
                element={
                  <RequireCapability cap="messages.broadcast">
                    <SendToGroupPage />
                  </RequireCapability>
                }
              />
              <Route
                path="/permissions"
                element={
                  <RequireCapability cap="users.manage">
                    <PermissionsPage />
                  </RequireCapability>
                }
              />
              {/* Role-gated (admin or manager), not capability-gated: the API
                  allows exactly these roles to grant/remove Secret clearance. */}
              <Route
                path="/secret-clearance"
                element={
                  user?.role === 'admin' || user?.role === 'manager'
                    ? <SecretClearancePage />
                    : <NotFoundPage />
                }
              />
              {/* My feedback: every signed-in user's own Feedback submissions (scoped
                  shells allow it too, lib/scopedRole.ts); the API owns ownership. */}
              <Route path="/feedback" element={<MyFeedbackPage />} />
              <Route path="/feedback/faq" element={<FeedbackFaqPage />} />
              <Route path="/feedback/:id" element={<MyFeedbackDetailPage />} />
              <Route path="*" element={<NotFoundPage />} />
              </Routes>
            )}
            </ErrorBoundary>
            </main>
          </Suspense>
        </div>
        {isMobile && <BottomTabBar />}
      </div>
      {!scoped ? (
        <>
          <ScanBackDock />
          <ScanBackGate />
        </>
      ) : null}
      {palette && onSearch && <CommandPalette key={palette.owner} onClose={() => setPalette(null)} />}
      <AppToaster />
      <FeedbackFormHost />
      <ShortcutsHelpDialog />
      {locked && (
        <LockOverlay
          onUnlocked={unlock}
          onSignOut={() => {
            unlock()
            void logout()
          }}
        />
      )}
    </AppLockContext.Provider>
  )
}

function App(): React.JSX.Element {
  const [router] = useState(() => createBrowserRouter([{
    path: '*',
    element: (
      <KeyboardShortcutsProvider>
        <TooltipProvider delayDuration={400} skipDelayDuration={150}>
          <RecordDeleteProvider>
            <MigrationGate>
              <Shell />
            </MigrationGate>
          </RecordDeleteProvider>
        </TooltipProvider>
      </KeyboardShortcutsProvider>
    ),
  }]))
  return (
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <RefreshShellHost />
        <AuthProvider>
          <RouterProvider router={router} />
        </AuthProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  )
}

export default App
