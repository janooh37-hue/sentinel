/**
 * Route-chunk prefetch on nav intent (hover/focus). Calls the same dynamic
 * import the route's `lazy()` will use, so the chunk is already in Vite's
 * module cache when the user clicks — the Suspense fallback never flashes.
 */

import { DUTY_COVER_SERVICE_PATH } from '@/lib/dutyCover'
import {
  loadAccessRequestsPage,
  loadDebugConsolePage,
  loadApplicationPage,
  loadApprovalsPage,
  loadSignRunPage,
  loadAttendancePage,
  loadBookRecordPage,
  loadBooksPage,
  loadCompanyStatsPage,
  loadDashboardPage,
  loadDutyLocationsPage,
  loadFridayDutyPage,
  loadEmployeeDetailPage,
  loadEmployeesOrgTreePage,
  loadExpiryPage,
  loadFeedbackInboxPage,
  loadIntakePage,
  loadLeavesPage,
  loadLedgerPage,
  loadEmailPage,
  loadPermitsPage,
  loadStoreCountPage,
  loadStoreCountsPage,
  loadStoreDashboardPage,
  loadStoreDeliveriesPage,
  loadStoreDeliveryScanPage,
  loadStoreDisposalsPage,
  loadStoreMovementsPage,
  loadStoreItemsPage,
  loadVehicleAccidentsPage,
  loadVehicleEditPage,
  loadVehicleDetailPage,
  loadVehicleImportPage,
  loadVehicleFinesPage,
  loadVehicleFinesReportPage,
  loadVehicleMaintenancePage,
  loadVehicleRenewalsPage,
  loadVehiclesHubPage,
  loadScanBackPage,
  loadScanInboxPage,
  loadSendToGroupPage,
  loadSettingsPage,
  loadTemporaryDutyServicePage,
  loadTimesheetPage,
} from '@/lib/routeLoaders'

/** First-segment route prefixes → chunk loader. Checked with startsWith so
 * deep links (`/books/:id`, `/employees/timesheet`) resolve to their page. */
const ROUTE_LOADERS: ReadonlyArray<readonly [string, () => Promise<unknown>]> = [
  ['/', loadDashboardPage],
  ['/employees/attendance', loadAttendancePage],
  ['/employees/org-tree', loadEmployeesOrgTreePage],
  ['/employees/timesheet', loadTimesheetPage],
  ['/employees/company-stats', loadCompanyStatsPage],
  ['/employees/', loadEmployeeDetailPage],
  // /employees itself is eagerly bundled (EmployeeLookupPage) — no prefetch.
  [DUTY_COVER_SERVICE_PATH, loadTemporaryDutyServicePage],
  ['/services', loadApplicationPage],
  ['/books/approvals/run', loadSignRunPage],
  ['/books/approvals', loadApprovalsPage],
  ['/books/', loadBookRecordPage],
  ['/books', loadBooksPage],
  ['/scan-back', loadScanBackPage],
  ['/leaves', loadLeavesPage],
  ['/permits', loadPermitsPage],
  ['/vehicles/fines-report', loadVehicleFinesReportPage],
  ['/vehicles/fines', loadVehicleFinesPage],
  ['/vehicles/accidents', loadVehicleAccidentsPage],
  ['/vehicles/maintenance', loadVehicleMaintenancePage],
  ['/vehicles/renewals', loadVehicleRenewalsPage],
  ['/vehicles/edit', loadVehicleEditPage],
  ['/vehicles/import', loadVehicleImportPage],
  ['/vehicles/', loadVehicleDetailPage],
  ['/vehicles', loadVehiclesHubPage],
  ['/holdings/store/items', loadStoreItemsPage],
  ['/holdings/store/deliveries/scan', loadStoreDeliveryScanPage],
  ['/holdings/store/deliveries', loadStoreDeliveriesPage],
  ['/holdings/store/counts/', loadStoreCountPage],
  ['/holdings/store/counts', loadStoreCountsPage],
  ['/holdings/store/disposals', loadStoreDisposalsPage],
  ['/holdings/store/movements', loadStoreMovementsPage],
  ['/holdings', loadStoreDashboardPage],
  ['/ledger/email', loadEmailPage],
  ['/ledger', loadLedgerPage],
  ['/settings', loadSettingsPage],
  ['/expiry', loadExpiryPage],
  ['/duty-locations', loadDutyLocationsPage],
  ['/friday-duty', loadFridayDutyPage],
  ['/intake', loadIntakePage],
  ['/scan-inbox', loadScanInboxPage],
  ['/access-requests', loadAccessRequestsPage],
  ['/feedback-inbox', loadFeedbackInboxPage],
  ['/debug', loadDebugConsolePage],
  ['/messages/broadcast', loadSendToGroupPage],
]

// Dedup: dynamic import resolves instantly for an already-loaded chunk, so
// this Set only skips the repeated map lookup + promise allocation.
const prefetched = new Set<string>()

export function prefetchRouteForPath(path: string): void {
  if (prefetched.has(path)) return
  for (const [prefix, loader] of ROUTE_LOADERS) {
    // Exact match or segment boundary — '/books' must not swallow '/bookshelf'.
    if (path === prefix || (prefix !== '/' && path.startsWith(prefix))) {
      prefetched.add(path)
      // A failed prefetch (offline, deploy reshuffle) must not surface as an
      // unhandled rejection — the later lazy() import retries on its own.
      void loader().catch(() => {
        prefetched.delete(path)
      })
      return
    }
  }
}
