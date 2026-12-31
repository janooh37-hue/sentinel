/**
 * Dynamic-import loader functions for every code-split page. App.tsx passes
 * these to `lazy()`, and prefetchRoute.ts calls the same functions on nav
 * intent — Vite caches the module fetch, so the later `lazy()` render is
 * instant.
 */

import { loadLanguage } from '@/lib/i18n'

/**
 * For pages holding official papers or bilingual text: those are written in both
 * languages whatever the screen is set to, so both bundles arrive with the page.
 */
const withBothLanguages = <T>(page: Promise<T>): Promise<T> =>
  Promise.all([page, loadLanguage('en'), loadLanguage('ar')]).then(([loaded]) => loaded)

export const loadApplicationPage = () =>
  withBothLanguages(import('@/pages/application/ApplicationPage')).then((m) => ({
    default: m.ApplicationPage,
  }))
export const loadAbsencesPage = () =>
  withBothLanguages(import('@/pages/absences/AbsencesPage')).then((m) => ({ default: m.AbsencesPage }))
export const loadArmoryPage = () =>
  withBothLanguages(import('@/pages/assets/armory/ArmoryPage')).then((m) => ({ default: m.ArmoryPage }))
export const loadBooksPage = () =>
  import('@/pages/books/BooksPage').then((m) => ({ default: m.BooksPage }))
export const loadApprovalsPage = () =>
  import('@/pages/books/ApprovalsPage').then((m) => ({ default: m.ApprovalsPage }))
export const loadSignRunPage = () =>
  import('@/pages/books/SignRunPage').then((m) => ({ default: m.SignRunPage }))
export const loadBookRecordPage = () =>
  import('@/pages/books/BookRecordPage').then((m) => ({ default: m.BookRecordPage }))
export const loadLeavesPage = () =>
  withBothLanguages(import('@/pages/leaves/LeavesPage')).then((m) => ({ default: m.LeavesPage }))
export const loadPermitsPage = () =>
  import('@/pages/permits/PermitsPage').then((m) => ({ default: m.PermitsPage }))
export const loadStoreDashboardPage = () =>
  import('@/pages/assets/store/StoreDashboardPage').then((m) => ({
    default: m.StoreDashboardPage,
  }))
export const loadStoreItemsPage = () =>
  import('@/pages/assets/store/StoreItemsPage').then((m) => ({ default: m.StoreItemsPage }))
export const loadStoreDeliveriesPage = () =>
  import('@/pages/assets/store/StoreDeliveriesPage').then((m) => ({
    default: m.StoreDeliveriesPage,
  }))
export const loadStoreDeliveryScanPage = () =>
  import('@/pages/assets/store/StoreDeliveryScanPage').then((m) => ({
    default: m.StoreDeliveryScanPage,
  }))
export const loadStoreCountsPage = () =>
  import('@/pages/assets/store/StoreCountsPage').then((m) => ({ default: m.StoreCountsPage }))
export const loadStoreCountPage = () =>
  import('@/pages/assets/store/StoreCountPage').then((m) => ({ default: m.StoreCountPage }))
export const loadStoreDisposalsPage = () =>
  import('@/pages/assets/store/StoreDisposalsPage').then((m) => ({
    default: m.StoreDisposalsPage,
  }))
export const loadStoreMovementsPage = () =>
  import('@/pages/assets/store/StoreMovementsPage').then((m) => ({ default: m.StoreMovementsPage }))
export const loadVehiclesHubPage = () =>
  withBothLanguages(import('@/pages/vehicles/VehiclesHubPage')).then((m) => ({
    default: m.VehiclesHubPage,
  }))
export const loadVehicleDetailPage = () =>
  withBothLanguages(import('@/pages/vehicles/VehicleDetailPage')).then((m) => ({
    default: m.VehicleDetailPage,
  }))
export const loadVehicleEditPage = () =>
  import('@/pages/vehicles/VehicleEditPage').then((m) => ({ default: m.VehicleEditPage }))
export const loadVehicleImportPage = () =>
  import('@/pages/vehicles/import/VehicleImportPage').then((m) => ({
    default: m.VehicleImportPage,
  }))
export const loadVehicleFinesLetterPage = () =>
  withBothLanguages(import('@/pages/vehicles/VehicleFinesLetterPage')).then((m) => ({
    default: m.VehicleFinesLetterPage,
  }))
export const loadVehicleFinesReportPage = () =>
  withBothLanguages(import('@/pages/vehicles/VehicleFinesReportPage')).then((m) => ({
    default: m.VehicleFinesReportPage,
  }))
export const loadVehicleFinesPage = () =>
  import('@/pages/vehicles/VehicleFinesPage').then((m) => ({
    default: m.VehicleFinesPage,
  }))
export const loadVehicleAccidentsPage = () =>
  withBothLanguages(import('@/pages/vehicles/VehicleAccidentsPage')).then((m) => ({
    default: m.VehicleAccidentsPage,
  }))
export const loadVehicleAccidentLetterPage = () =>
  withBothLanguages(import('@/pages/vehicles/VehicleAccidentLetterPage')).then((m) => ({
    default: m.VehicleAccidentLetterPage,
  }))
export const loadVehicleMaintenancePage = () =>
  import('@/pages/vehicles/VehicleMaintenancePage').then((m) => ({
    default: m.VehicleMaintenancePage,
  }))
export const loadVehicleMovementsPage = () =>
  withBothLanguages(import('@/pages/vehicles/VehicleMovementsPage')).then((m) => ({
    default: m.VehicleMovementsPage,
  }))
export const loadVehicleRenewalsPage = () =>
  import('@/pages/vehicles/VehicleRenewalsPage').then((m) => ({
    default: m.VehicleRenewalsPage,
  }))
export const loadLedgerPage = () =>
  import('@/pages/ledger/LedgerPage').then((m) => ({ default: m.LedgerPage }))
export const loadEmailPage = () =>
  import('@/pages/ledger/EmailPage').then((m) => ({ default: m.EmailPage }))
export const loadSettingsPage = () =>
  withBothLanguages(import('@/pages/settings/SettingsPage')).then((m) => ({ default: m.SettingsPage }))
export const loadDashboardPage = () =>
  import('@/pages/dashboard/DashboardPage').then((m) => ({ default: m.DashboardPage }))
export const loadAttendancePage = () =>
  import('@/pages/employees/attendance/AttendancePage').then((m) => ({
    default: m.AttendancePage,
  }))
export const loadCompanyStatsPage = () =>
  import('@/pages/employees/companyStats/CompanyStatsPage').then((m) => ({
    default: m.CompanyStatsPage,
  }))
export const loadEmployeesOrgTreePage = () =>
  import('@/pages/employees/orgTree/EmployeesOrgTreePage').then((m) => ({
    default: m.EmployeesOrgTreePage,
  }))
export const loadEmployeeDetailPage = () =>
  import('@/pages/employees/EmployeeDetailPage').then((m) => ({ default: m.EmployeeDetailPage }))
export const loadEmployeeEditPage = () =>
  import('@/pages/employees/EmployeeEditPage').then((m) => ({ default: m.EmployeeEditPage }))
export const loadActivityPrintPage = () =>
  withBothLanguages(import('@/pages/employees/statement/print/ActivityPrintPage')).then((m) => ({
    default: m.ActivityPrintPage,
  }))
export const loadAttendancePrintPage = () =>
  withBothLanguages(import('@/pages/employees/statement/print/AttendancePrintPage')).then((m) => ({
    default: m.AttendancePrintPage,
  }))
export const loadTimesheetPage = () =>
  import('@/pages/timesheet/TimesheetPage').then((m) => ({ default: m.TimesheetPage }))
export const loadAccessRequestsPage = () =>
  import('@/pages/access/AccessRequestsPage').then((m) => ({ default: m.AccessRequestsPage }))
export const loadDebugConsolePage = () =>
  import('@/pages/debug/DebugConsolePage').then((m) => ({ default: m.DebugConsolePage }))
export const loadPermissionsPage = () =>
  import('@/pages/access/PermissionsPage').then((m) => ({ default: m.PermissionsPage }))
export const loadExpiryPage = () =>
  import('@/pages/expiry/ExpiryPage').then((m) => ({ default: m.ExpiryPage }))
export const loadFeedbackInboxPage = () =>
  withBothLanguages(import('@/pages/feedbackInbox/FeedbackInboxPage')).then((m) => ({
    default: m.FeedbackInboxPage,
  }))
export const loadIntakePage = () =>
  import('@/pages/intake/IntakePage').then((m) => ({ default: m.IntakePage }))
export const loadDutyLocationsPage = () =>
  import('@/pages/dutyLocations/DutyLocationsPage').then((m) => ({
    default: m.DutyLocationsPage,
  }))
export const loadFridayDutyPage = () =>
  import('@/pages/fridayDuty/FridayDutyPage').then((m) => ({ default: m.FridayDutyPage }))
export const loadTemporaryDutyServicePage = () =>
  withBothLanguages(import('@/pages/dutyLocations/TemporaryDutyServicePage')).then((m) => ({
    default: m.TemporaryDutyServicePage,
  }))
export const loadScanInboxPage = () =>
  import('@/pages/scanInbox/ScanInboxPage').then((m) => ({ default: m.ScanInboxPage }))
export const loadTodayPage = () =>
  import('@/pages/today/TodayPage').then((m) => ({ default: m.TodayPage }))
export const loadEmployeeRequestsPage = () =>
  import('@/pages/employeeRequests/EmployeeRequestsPage').then((m) => ({
    default: m.EmployeeRequestsPage,
  }))
export const loadSendToGroupPage = () =>
  import('@/pages/announcements/SendToGroupPage').then((m) => ({ default: m.SendToGroupPage }))
export const loadScanBackPage = () =>
  import('@/pages/scanBack/ScanBackPage').then((m) => ({ default: m.ScanBackPage }))
export const loadSignaturePlacementPage = () =>
  import('@/pages/documents/SignaturePlacementPage').then((m) => ({
    default: m.SignaturePlacementPage,
  }))
