/**
 * Typed API client.
 *
 * Wraps `fetch` with three things the rest of the app needs:
 *
 * 1. Type inference from `api.types.ts` (regenerated via `npm run gen:api`).
 *    Components import `EmployeeRead`, `VaultTree`, etc. from here instead of
 *    duplicating the shape.
 * 2. Error-envelope parsing — the backend always returns
 *    `{ error: { code, message, details } }` on non-2xx, and `ApiError` carries
 *    those fields so UI code can switch on `err.code`.
 * 3. A `multipart` helper that builds the right body for vault uploads (the
 *    only place we POST FormData).
 */

import i18n from 'i18next'

import type { components, operations, paths } from './api.types'
import type { EmployeeSite } from './employeeSite'
import type { ExtractedFieldOut } from './extraction'
// Employee-file statements (Activity statement view, Activity / Attendance prints).
export type ActivityStatement = components['schemas']['ActivityStatementRead']
export type ActivityStatementItem = components['schemas']['ActivityStatementItemRead']
export type StatementLinkedDocument = components['schemas']['LinkedDocumentRead']
export type StatementKind = ActivityStatementItem['kind']
export type StatementPrintCreate = components['schemas']['StatementPrintCreate']
export type StatementPrint = components['schemas']['StatementPrintRead']
export type StatementPrintKind = StatementPrint['kind']

// Passport OCR extract (Task 8).
// Re-exported from the generated schema; declared here so consumers import from
// '@/lib/api' rather than reaching into api.types directly.
export type PassportSuggestion = components['schemas']['PassportSuggestion']

// Employee lookup completeness summary (Task 3).
export type CompletenessSummaryOut = components['schemas']['CompletenessSummaryOut']

// ─── Attendance (الحضور) ─────────────────────────────────────────────────────
// `api.types.ts` exports only `paths` and `components`, so every named type here
// is a local re-export, matching the convention above.
export type AttendanceDayRow = components['schemas']['AttendanceDayRowRead']
export type AttendanceDayPage = components['schemas']['AttendanceDayPage']
export type EmployeeAttendanceRange = components['schemas']['EmployeeAttendanceRangeRead']
export type OfficeHolidayCalendarRead = components['schemas']['OfficeHolidayCalendarRead']
export type OfficeHolidayCalendarWrite = components['schemas']['OfficeHolidayCalendarWrite']
export type OfficeHolidayEntry = components['schemas']['OfficeHolidayEntry']
export type EmployeeAttendanceDay = components['schemas']['EmployeeAttendanceDayRead']
export type CompanyStats = components['schemas']['CompanyStatsRead']
export type CompanyStatsRow = components['schemas']['CompanyStatsRow']
export type CompanyStatsTotals = components['schemas']['StatsTotals']
export type CompanyStatsBucket = components['schemas']['StatsBucket']
export type CompanyStatsEmployee = components['schemas']['StatsEmployeeRow']
export type CompanyStatsStatus = NonNullable<components['schemas']['StatsCompanyStatus']['overall']>
export interface CompanyStatsParams {
  from_date: string
  to_date: string
  /** Exact duty_unit snapshot, or `__unassigned__`. */
  duty_unit?: string
}
export type EmployeeAttendanceHistory = components['schemas']['EmployeeAttendanceHistoryRead']
export type EmployeeAttendanceHistoryDay =
  components['schemas']['EmployeeAttendanceHistoryDayRead']
export type WorkforceAccess = components['schemas']['WorkforceAccessRead']
export type WorkforceScopeWrite = components['schemas']['WorkforceScopeWrite']
export type WorkforceScopeReplace = components['schemas']['WorkforceScopeReplace']
export type WorkforceSnapshot = components['schemas']['WorkforceSnapshotRead']
export type WorkforceCrewName = components['schemas']['CrewNameRead']
export type MyDocumentActivity = components['schemas']['MyDocumentActivityRead']
export type WorkforceCoverageRow = components['schemas']['CoverageRowRead']
export type WorkforceCoveragePage = components['schemas']['CursorPage_CoverageRowRead_']
export type AttendanceException = components['schemas']['AttendanceExceptionRead']
export type AttendanceExceptionPage = components['schemas']['CursorPage_AttendanceExceptionRead_']
export type AttendanceCase = components['schemas']['AttendanceCaseRead']
export type AttendanceAdjustmentWrite = components['schemas']['AttendanceAdjustmentWrite']
export type AdjustmentRevokeWrite = components['schemas']['AdjustmentRevokeWrite']
export type AttendancePunchLogItem = components['schemas']['AttendancePunchLogRead']
export type AttendancePunchLogPage = components['schemas']['CursorPage_AttendancePunchLogRead_']

export interface Versioned<T> {
  data: T
  etag: string
}

export interface AttendanceAdjustmentCreated {
  id: number
  case_id: number
}

export interface AttendanceAdjustmentRevoked {
  id: number
  revoked_at: string | null
}

export interface ListAttendanceExceptionsParams {
  operational_date?: string
  presence?: string
  exception?: string
  limit?: number
  cursor?: string
}


export interface WorkforceCoverageParams {
  operational_date: string
  parent_kind: 'organization' | 'department' | 'duty_unit'
  department?: string
  duty_unit?: string
  limit?: number
  cursor?: string
}

export type AttendancePeriodRow = components['schemas']['AttendancePeriodRowRead']
export type AttendancePeriodRegister = components['schemas']['AttendancePeriodRead']
export type AttendancePeriodParams = NonNullable<
  operations['get_attendance_period_api_v1_workforce_attendance_period_get']['parameters']['query']
>
export type AttendancePeriodExportParams = NonNullable<
  operations['export_attendance_period_api_v1_workforce_attendance_period_export_get']['parameters']['query']
>

export interface ListAttendanceDayParams {
  operational_date: string
  shift_code?: string
  limit?: number
  cursor?: string
}

export interface ListAttendancePunchesParams {
  operational_date: string
  limit?: number
  cursor?: string
}

export interface EmployeeAttendanceParams {
  from_date: string
  to_date: string
}

// Phase B — Expiry Dashboard + Alerts
export interface ExpiryItem {
  employee_id: string
  name_en: string
  name_ar: string | null
  doc_type: 'uae_id' | 'passport' | 'training'
  expiry_date: string
  days_remaining: number
  bucket: 'expired' | 'critical' | 'soon'
  /** Set for a training certificate. */
  course_id?: number | null
  course_name?: string | null
}

export interface ExpirySummary {
  expired: number
  critical: number
  urgent: number
}

export type ExpiryBoardCard = components['schemas']['ExpiryBoardCardOut']
export type ExpiryBoardOut = components['schemas']['ExpiryBoardOut']
export type ExpiryBoardMissing = components['schemas']['ExpiryMissingDateOut']
export type ExpiryStageIn = components['schemas']['ExpiryStageIn']
export type ExpiryStageOut = components['schemas']['ExpiryStageOut']
export type ExpiryActiveStage = ExpiryStageIn['stage']

// Phase 09 — Migration
export interface MigrationStatus {
  has_db: boolean
  has_data: boolean
  v3_data_dir_detected: string | null
  last_migration: string | null
}

export interface MigrateRequest {
  v3_data_dir: string
  dry_run: boolean
}

export interface MigrationResult {
  dry_run: boolean
  employees: number
  leaves: number
  books: number
  vault_files: number
  violations: number
  backup_path: string | null
}

// Phase 08 — Settings + System
// Hand-augmented with signature appearance fields (Task 6) ahead of gen:api.
// Task 10: sms_autosend_enabled added ahead of next gen:api run.
export type AppSettingsRead = Omit<
  components['schemas']['AppSettingsRead'],
  'dashboard_layout'
> & {
  signature_size_mm: number
  signature_boldness: number
  sms_autosend_enabled: boolean
}
export type AppSettingsUpdate = Omit<
  components['schemas']['AppSettingsUpdate'],
  'dashboard_layout'
> & {
  signature_size_mm?: number
  signature_boldness?: number
  sms_autosend_enabled?: boolean
}
export type SystemInfo = components['schemas']['SystemInfo']
export type AdminKeyResponse = components['schemas']['AdminKeyResponse']
export type SubmitterCreate = components['schemas']['SubmitterCreate']
export type Theme = AppSettingsRead['theme']
export type FontScale = AppSettingsRead['font_scale']

// Phase 18 — Dashboard layout (widget + quick-action visibility / order).
export type DashboardLayout = components['schemas']['DashboardLayout']
export type DashboardWidgetConfig = components['schemas']['DashboardWidgetConfig']
export type DashboardQuickActionConfig = components['schemas']['DashboardQuickActionConfig']

// After gen:api (Task 8), the generated EmployeeRead now carries has_photo,
// photo_version, duty_unit, duty_post, passport_no_source, has_passport_scan,
// and msg_language directly. Retain the augment only for fields that remain
// absent from the generated schema (currently none needed, but keep the
// intersection form so the pattern is clear for future additions).
export type EmployeeRead = components['schemas']['EmployeeRead'] & {
  // All previously hand-mirrored fields are now in the generated schema.
  // Keeping this intersection allows future augments without refactoring consumers.
  has_photo?: boolean
  photo_version?: string | null
}
export type EmployeeListItem = components['schemas']['EmployeeListItem'] & {
  has_photo?: boolean
  position_ar?: string | null
  // Duty-location projection — added so the roster fetch carries unit/post.
  duty_unit?: string | null
  duty_post?: string | null
}
export type EmployeeListResponse = Omit<
  components['schemas']['EmployeeListResponse'],
  'items'
> & { items: EmployeeListItem[] }
export type EmployeeLookupItem = components['schemas']['EmployeeLookupItem']
export type EmployeeLookupRead = components['schemas']['EmployeeLookupRead']
export type EmployeeLookupResponse = components['schemas']['EmployeeLookupResponse']
export type EmployeeSuggestion = components['schemas']['EmployeeSuggestion']
export type EmployeeCreate = components['schemas']['EmployeeCreate']
export type EmployeeBulkRow = components['schemas']['EmployeeBulkRow']
export type EmployeeBulkCheck = components['schemas']['EmployeeBulkCheck']
export type EmployeeBulkRead = components['schemas']['EmployeeBulkRead']
export type EmployeeBulkResult = components['schemas']['EmployeeBulkResult']
export type EmployeeNationality = components['schemas']['EmployeeNationalityOut']
export type EmployeeUpdate = components['schemas']['EmployeeUpdate'] & {
  // Duty-location columns — accepted by PATCH ahead of `gen:api`.
  duty_unit?: string | null
  duty_post?: string | null
  // WhatsApp notification language — accepted by PATCH ahead of `gen:api`.
  msg_language?: 'ar' | 'en' | null
}
export type EmployeeStatus = EmployeeRead['status']
export type EmployeeIdChangePreviewRead = components['schemas']['EmployeeIdChangePreviewRead']
export type EmployeeIdChangeRequest = components['schemas']['EmployeeIdChangeRequest']

// Unified outbound log read type (covers WhatsApp + SMS); used for the book/employee Messages surface.
export type NotifyMessageRead = components['schemas']['NotifyMessageRead']
export type EmployeeDetailRead = components['schemas']['EmployeeDetailRead']
export type EmployeeStatsRead = components['schemas']['EmployeeStatsRead']
export type EmployeeActivityItemRead = components['schemas']['EmployeeActivityItemRead']
export type EmployeeActivityListRead = components['schemas']['EmployeeActivityListRead']
export type EmployeeActivityKind = EmployeeActivityItemRead['kind']
export type RecentDocumentRead = components['schemas']['RecentDocumentRead']
export type RecentLeaveRead = components['schemas']['RecentLeaveRead']
export type RecentViolationRead = components['schemas']['RecentViolationRead']
export type RecentLedgerRead = components['schemas']['RecentLedgerRead']
export type ActivityItemRead = components['schemas']['ActivityItemRead']

export type ViolationRead = components['schemas']['ViolationRead']
export type ViolationCreate = components['schemas']['ViolationCreate']
export type ViolationUpdate = components['schemas']['ViolationUpdate']
// Absence records — day-level facts on the employee, recorded from the
// Services gallery (no document); the time sheet reads them as AB. The
// register groups contiguous days into episodes (one row per run).
export type AbsenceRead = components['schemas']['AbsenceRead']
export type AbsenceCreate = components['schemas']['AbsenceCreate']
export type AbsenceCreateResult = components['schemas']['AbsenceCreateResult']
export type AbsenceEpisodeRead = components['schemas']['AbsenceEpisodeRead']
export type AbsenceRecordRead = components['schemas']['AbsenceRecordRead']
export type RecentAbsenceRead = components['schemas']['RecentAbsenceRead']
export type AbsenceEpisodeUpdate = components['schemas']['AbsenceEpisodeUpdate']
export type AbsenceRegisterRowRead = components['schemas']['AbsenceRegisterRowRead']
export type AbsenceRegisterRead = components['schemas']['AbsenceRegisterRead']

// The backend now returns the employee's bilingual name alongside each leave
// row so the Records table can render a name instead of a raw G-number. These
// optional fields are hand-mirrored until `npm run gen:api` folds them into the
// generated schema (integration re-runs gen:api).
export type LeaveRead = components['schemas']['LeaveRead'] & {
  employee_name_en?: string | null
  employee_name_ar?: string | null
}
export type LeaveListItem = components['schemas']['LeaveListItem'] & {
  employee_name_en?: string | null
  employee_name_ar?: string | null
}
export type LeaveListResponse = components['schemas']['LeaveListResponse']
export type LeaveAwaitingReturnCount = components['schemas']['LeaveAwaitingReturnCount']
export type LeaveCreate = components['schemas']['LeaveCreate']
// notify_employee is optional (null/omitted = the event's default-send setting);
// only the Approve action sets it, and only when the operator departs from that default.
export type LeaveUpdate = Omit<components['schemas']['LeaveUpdate'], 'notify_employee'> & {
  notify_employee?: boolean
}
export type LeaveAmend = components['schemas']['LeaveAmend']
export type LeaveBalanceRead = components['schemas']['LeaveBalanceRead']
export type LeaveReportPdfRequest = components['schemas']['LeaveReportPdfRequest']
export type LeaveReportSendRequest = components['schemas']['LeaveReportSendRequest']
export type LeaveReportSendResult = components['schemas']['LeaveReportSendResult']
export type LeaveStatus = 'Pending' | 'Approved' | 'Rejected' | 'Cancelled' | 'Completed'

// ─── Security Permits (greenfield 2026-07) ─────────────────────────────────────
export type PermitZone = components['schemas']['PermitRead']['zones'][number]
export type PermitLocationZone = Exclude<PermitZone, 'work_residence'>
export type PermitAccessAreas = components['schemas']['PermitAccessAreas']
export type PermitValidityPeriod = components['schemas']['PermitValidityPeriod']
export type PermitStoredStatus = components['schemas']['PermitRead']['status']
export type PermitDerivedStatus = components['schemas']['PermitRead']['derived_status']

export type PermitPersonRead = components['schemas']['PermitPersonRead']
export type PermitPersonCreate = components['schemas']['PermitPersonCreate']
export type PermitVehicleRead = components['schemas']['PermitVehicleRead']
export type PermitVehicleCreate = components['schemas']['PermitVehicleCreate']
export type PermitListItem = components['schemas']['PermitListItem']
export type PermitRead = Omit<components['schemas']['PermitRead'], 'people' | 'vehicles'> & {
  people: NonNullable<components['schemas']['PermitRead']['people']>
  vehicles: NonNullable<components['schemas']['PermitRead']['vehicles']>
}
export type PermitListResponse = components['schemas']['PermitListResponse']
export type PermitCreate = components['schemas']['PermitCreate']
export type PermitRenew = components['schemas']['PermitRenew']


/** OCR result from POST /permits/scan-vehicle-licence (mulkiya scan). */
export type VehicleLicenceScan = components['schemas']['VehicleLicenceScan']

/** OCR result from POST /permits/scan-emirates-id. */
export type PersonIdScan = components['schemas']['PersonIdScan']

export type PermitUpdate = components['schemas']['PermitUpdate']
export type PermitUpdated = PermitRead & Pick<components['schemas']['PermitUpdated'], 'letter_error'>
export type PermitLetterChanges = Required<components['schemas']['PermitLetterChanges']>
export type PermitSuggestions = components['schemas']['PermitSuggestions']
export type PermitSummary = components['schemas']['PermitSummary']
/** Unexpired permits the operator has to act on, or whose letter awaits the manager. */
export type PermitLetterFilter = 'attention' | 'pending'

export type ItemPermitRead = components['schemas']['ItemPermitRead']
export type ItemPermitItem = components['schemas']['ItemPermitItem']
export type ItemPermitCreate = components['schemas']['ItemPermitCreate']
export type ItemPermitUpdate = components['schemas']['ItemPermitUpdate']
export type ItemPermitListResponse = components['schemas']['ItemPermitListResponse']
export type ItemPermitSummary = components['schemas']['ItemPermitSummary']
export type ItemPermitZone = ItemPermitRead['zones'][number]

// ─── Fleet vehicles ──────────────────────────────────────────────────────────
export type VehicleListItem = components['schemas']['VehicleListItem']
export type VehicleRead = components['schemas']['VehicleRead']
export type VehicleCreate = components['schemas']['VehicleCreate']
export type VehicleUpdate = components['schemas']['VehicleUpdate']
export type VehicleSiteRead = components['schemas']['VehicleSiteRead']
export type VehicleSiteCreate = components['schemas']['VehicleSiteCreate']
export type VehicleSiteUpdate = components['schemas']['VehicleSiteUpdate']
export type VehicleEmployeeItem = components['schemas']['VehicleEmployeeItem']
export type VehicleEmployeeSearch = components['schemas']['VehicleEmployeeSearch']
export type VehicleFileRead = components['schemas']['VehicleFileRead']
export type VehicleCertificateUpdate = components['schemas']['VehicleCertificateUpdate']
export type VehiclePhotoRead = components['schemas']['VehiclePhotoRead']
export type VehicleFineCreate = components['schemas']['VehicleFineCreate']
export type VehicleFineUpdate = components['schemas']['VehicleFineUpdate']
export type VehicleFineRead = components['schemas']['VehicleFineRead']
export type VehicleFinePaymentStatus = VehicleFineRead['payment_status']
export type VehicleFinePaymentRecord = components['schemas']['VehicleFinePaymentRecord']
export type VehicleFineBatchResult = components['schemas']['VehicleFineBatchResult']
export type LicenseRenewCreate = components['schemas']['LicenseRenewCreate']
export type VehicleAccidentCreate = components['schemas']['VehicleAccidentCreate']
export type VehicleAccidentRead = components['schemas']['VehicleAccidentRead']
export type VehicleAccidentInsurance = components['schemas']['VehicleAccidentInsurance']
export type AccidentLetterRequest = components['schemas']['AccidentLetterRequest']
export type VehicleMaintenanceCreate = components['schemas']['VehicleMaintenanceCreate']
export type VehicleMaintenanceRead = components['schemas']['VehicleMaintenanceRead']
export type VehicleMaintenanceRequestCreate = components['schemas']['VehicleMaintenanceRequestCreate']
export type VehicleMaintenanceRequestRead = components['schemas']['VehicleMaintenanceRequestRead']
export type VehicleMaintenanceRequestResult = components['schemas']['VehicleMaintenanceRequestResult']
export type VehicleMovementCheckOutCreate = components['schemas']['VehicleMovementCheckOutCreate']
export type VehicleMovementReturnCreate = components['schemas']['VehicleMovementReturnCreate']
export type VehicleMovementRead = components['schemas']['VehicleMovementRead']
export type VehicleAvailabilityStatus = NonNullable<VehicleListItem['availability_status']>
export type VehicleMovementStatus = VehicleMovementRead['status']
export type VehicleFuelLevel = NonNullable<VehicleMovementRead['fuel_level']>
export type VehicleCleanliness = NonNullable<VehicleMovementRead['cleanliness']>
export type VehicleConditionStatus = NonNullable<VehicleMovementRead['condition_status']>
export type VehicleDamageZone = NonNullable<VehicleMovementRead['damage_zones']>[number]
export type OdometerMonthRead = components['schemas']['OdometerMonthRead']
export type OdometerRowRead = components['schemas']['OdometerRowRead']
export type OdometerUpsert = components['schemas']['OdometerUpsert']
export type OdometerFormRequest = components['schemas']['OdometerFormRequest']
export type VehiclesSummary = components['schemas']['VehiclesSummary']
export type VehicleProfileScan = components['schemas']['VehicleProfileScan']
export type VehicleImportChange = components['schemas']['VehicleImportChange']
export type VehicleImportConfirmRequest = components['schemas']['VehicleImportConfirmRequest']
export type VehicleImportCounts = components['schemas']['VehicleImportCounts']
export type VehicleImportImage = components['schemas']['VehicleImportImage']
export type VehicleImportInspectRow = components['schemas']['VehicleImportInspectRow']
export type VehicleImportInspection = components['schemas']['VehicleImportInspection']
export type VehicleImportIssue = components['schemas']['VehicleImportIssue']
export type VehicleImportPreview = components['schemas']['VehicleImportPreview']
export type VehicleImportPreviewDraftRow = components['schemas']['VehicleImportPreviewDraftRow']
export type VehicleImportPreviewRequest = components['schemas']['VehicleImportPreviewRequest']
export type VehicleImportPreviewRow = components['schemas']['VehicleImportPreviewRow']
export type VehicleImportResult = components['schemas']['VehicleImportResult']
export type VehicleImportSection = components['schemas']['VehicleImportSection']
export type FinesLetterRequest = components['schemas']['FinesLetterRequest']
export type LetterResult = components['schemas']['LetterResult']
export type EvgPreviewResponse = components['schemas']['EvgPreviewResponse']
export type EvgPreviewJobCreated = components['schemas']['EvgPreviewJobCreated']
export type EvgPreviewJobStatus = components['schemas']['EvgPreviewJobStatus']
export type EvgPreviewRow = components['schemas']['EvgPreviewRow']
export type EvgConfirmRequest = components['schemas']['EvgConfirmRequest']
export type EvgConfirmResult = components['schemas']['EvgConfirmResult']
export type StoreCategoryRead = components['schemas']['StoreCategoryRead']
export type StoreCategoryCreate = components['schemas']['StoreCategoryCreate']
export type StoreCategoryUpdate = components['schemas']['StoreCategoryUpdate']
export type StoreItemRead = components['schemas']['StoreItemRead']
export type StoreItemCreate = components['schemas']['StoreItemCreate']
export type StoreItemUpdate = components['schemas']['StoreItemUpdate']
export type StorePickerItem = components['schemas']['StorePickerItem']
export type StoreBatchRead = components['schemas']['StoreBatchRead']
export type StoreDeliveryLineInput = components['schemas']['StoreDeliveryLineInput']
export type StoreCountLineInput = components['schemas']['StoreCountLineInput']
export type StoreLineRead = components['schemas']['StoreLineRead']
export type StoreDeliveryCreate = components['schemas']['StoreDeliveryCreate']
export type StoreDeliveryRead = components['schemas']['StoreDeliveryRead']
export type StoreDeliveryNoteFile = components['schemas']['StoreDeliveryNoteFile']
export type StoreDeliveryScan = components['schemas']['StoreDeliveryScan']
export type StoreScanLine = components['schemas']['StoreScanLine']
export type StoreHandoverCreate = components['schemas']['StoreHandoverCreate']
export type StoreHandoverRead = components['schemas']['StoreHandoverRead']
export type StoreMovementRead = components['schemas']['StoreMovementRead']
export type StoreMovementKind = StoreMovementRead['kind']
export type StoreCountWrite = components['schemas']['StoreCountWrite']
export type StoreCountRead = components['schemas']['StoreCountRead']
export type StoreExpectedBatch = components['schemas']['StoreExpectedBatch']
export type StoreDisposalCreate = components['schemas']['StoreDisposalCreate']
export type StoreDisposalRead = components['schemas']['StoreDisposalRead']
export type StoreDisposalReason = StoreDisposalRead['reason']
export type StoreDashboard = components['schemas']['StoreDashboard']
export type StoreDashboardBatch = components['schemas']['StoreDashboardBatch']
export type StoreDashboardLowStock = components['schemas']['StoreDashboardLowStock']
export type StoreUsage = components['schemas']['StoreUsage']
export type StoreUsageRow = components['schemas']['StoreUsageRow']
export type StoreSuggestion = components['schemas']['StoreSuggestion']

// --- assets: armory (generated schema aliases; filters from generated operations) ---
export type ArmoryActorRead = components['schemas']['ArmoryActorRead']
export type ArmoryBatchIntake = components['schemas']['ArmoryBatchIntake']
export type ArmoryBatchRead = components['schemas']['ArmoryBatchRead']
export type ArmoryGuardPage = components['schemas']['ArmoryGuardPage']
export type ArmoryGuardRead = components['schemas']['ArmoryGuardRead']
export type ArmoryHandingCreate = components['schemas']['ArmoryHandingCreate']
export type ArmoryIntakeLineInput = components['schemas']['ArmoryIntakeLineInput']
export type ArmoryItemCreate = components['schemas']['ArmoryItemCreate']
export type ArmoryItemDetailRead = components['schemas']['ArmoryItemDetailRead']
export type ArmoryItemRead = components['schemas']['ArmoryItemRead']
export type ArmoryItemRef = components['schemas']['ArmoryItemRef']
export type ArmoryItemUpdate = components['schemas']['ArmoryItemUpdate']
export type ArmoryPaperLineRead = components['schemas']['ArmoryPaperLineRead']
export type ArmoryPaperPage = components['schemas']['ArmoryPaperPage']
export type ArmoryPaperRead = components['schemas']['ArmoryPaperRead']
export type ArmoryPersonCandidateRead = components['schemas']['ArmoryPersonCandidateRead']
export type ArmoryPersonRead = components['schemas']['ArmoryPersonRead']
export type ArmoryQualificationRead = components['schemas']['ArmoryQualificationRead']
export type ArmoryQualificationUpsert = components['schemas']['ArmoryQualificationUpsert']
export type ArmoryReceiptCreate = components['schemas']['ArmoryReceiptCreate']
export type ArmoryReturnCreate = components['schemas']['ArmoryReturnCreate']
export type ArmorySafeRead = components['schemas']['ArmorySafeRead']
export type ArmorySafeUpdate = components['schemas']['ArmorySafeUpdate']
export type ArmorySafeWrite = components['schemas']['ArmorySafeWrite']
export type ArmorySerialMovementCreate = components['schemas']['ArmorySerialMovementCreate']
export type ArmorySerialRegistrationCreate = components['schemas']['ArmorySerialRegistrationCreate']
export type ArmorySerialRead = components['schemas']['ArmorySerialRead']
export type ArmoryStockRead = components['schemas']['ArmoryStockRead']
export type ArmoryStockTotals = components['schemas']['ArmoryStockTotals']

/** Query filters of an Armory GET operation, without `null` (`qs` would send "null"). */
type ArmoryQuery<P extends keyof paths> = paths[P] extends {
  get: { parameters: { query?: infer Q } }
}
  ? { [K in keyof NonNullable<Q>]?: Exclude<NonNullable<Q>[K], null> }
  : never
export type ArmoryItemFilters = ArmoryQuery<'/api/v1/armory/items'>
export type ArmoryPeopleFilters = ArmoryQuery<'/api/v1/armory/people'> & {
  purpose: NonNullable<
    paths['/api/v1/armory/people']['get']['parameters']['query']
  >['purpose']
}
export type ArmoryPaperFilters = ArmoryQuery<'/api/v1/armory/papers'>
export type ArmoryGuardFilters = ArmoryQuery<'/api/v1/armory/guards'>

export type UniformAdjustmentCreate = components['schemas']['UniformAdjustmentCreate']
export type UniformAdjustmentLine = components['schemas']['UniformAdjustmentLine']
export type UniformAdjustmentRead = components['schemas']['UniformAdjustmentRead']
export type UniformEmployeeRead = components['schemas']['UniformEmployeeRead']
export type UniformHolder = components['schemas']['UniformHolder']
export type UniformHolding = components['schemas']['UniformHolding']
export type UniformIssueCreate = components['schemas']['UniformIssueCreate']
export type UniformIssueLine = components['schemas']['UniformIssueLine']
export type UniformIssueRead = components['schemas']['UniformIssueRead']
export type UniformItemCreate = components['schemas']['UniformItemCreate']
export type UniformItemRead = components['schemas']['UniformItemRead']
export type UniformItemUpdate = components['schemas']['UniformItemUpdate']
export type UniformReceiptCreate = components['schemas']['UniformReceiptCreate']
export type UniformReceiptLine = components['schemas']['UniformReceiptLine']
export type UniformReceiptRead = components['schemas']['UniformReceiptRead']
export type UniformRecipient = components['schemas']['UniformRecipient']
export type UniformReturnCreate = components['schemas']['UniformReturnCreate']
export type UniformReturnLine = components['schemas']['UniformReturnLine']
export type UniformReturnRead = components['schemas']['UniformReturnRead']
export type UniformSizeCreate = components['schemas']['UniformSizeCreate']
export type UniformSizeRead = components['schemas']['UniformSizeRead']
export type UniformSizeUpdate = components['schemas']['UniformSizeUpdate']
export type UniformSummary = components['schemas']['UniformSummary']
export type UniformVoid = components['schemas']['UniformVoid']

export interface LeaveReturnBody {
  resumption_date: string // ISO yyyy-mm-dd
  delay_reason?: string
  manager_id?: number | null
  submitter_id?: number | null
}

// ─── Signature placement editor (approval-signature-placement plan §8) ────────
export type SignaturePageRead = components['schemas']['SignaturePageRead']
export type SignatureRead = components['schemas']['SignatureRead']
export type LegacyCandidateRead = components['schemas']['LegacyCandidateRead']
export type SignatureEditorRead = components['schemas']['SignatureEditorRead']
export type SignaturePositionRequest = components['schemas']['SignaturePositionRequest']
export type SignatureIdentifyRequest = components['schemas']['SignatureIdentifyRequest']
export type SignatureReassignRequest = components['schemas']['SignatureReassignRequest']
export type SignatureHistoryItemRead = components['schemas']['SignatureHistoryItemRead']
export type SignatureHistoryRead = components['schemas']['SignatureHistoryRead']

// Duty Locations & Internal Transfers — frozen API contract (backend in
// parallel; hand-mirrored until `gen:api`). One transfer letter carries one
// move per employee, so a round can span source units and even swap two people.
export interface DutyTransferMove {
  employee_id: string
  to_unit: string
  to_post: string | null
}

export interface DutyTransferRequest {
  moves: DutyTransferMove[]
  recipient_id: number | null
  manager_id: number | null
  cc: string[] | null
}

export interface DutyTransferResult {
  book_id: number | null
  ref: string | null
  document_id: number | null
  moved: string[]
}

export type VaultTree = components['schemas']['VaultTree']
export type VaultEntry = components['schemas']['VaultEntry']
export type VaultKind = VaultEntry['kind']

export type HealthResponse =
  paths['/api/v1/system/health']['get']['responses']['200']['content']['application/json']

// Phase 10 — Editor templates (HugeRTE save/load)
export type EditorTemplateRead = components['schemas']['EditorTemplateRead']
export type EditorTemplateListItem = components['schemas']['EditorTemplateListItem']
export type EditorTemplateListResponse = components['schemas']['EditorTemplateListResponse']
export type EditorTemplateCreate = components['schemas']['EditorTemplateCreate']
export type EditorTemplateUpdate = components['schemas']['EditorTemplateUpdate']

// Phase 13 — Email integration (IMAP sync + Outlook handoff)
export type EmailAccountRead = components['schemas']['EmailAccountRead']
export type EmailAccountUpsert = components['schemas']['EmailAccountUpsert']
export type EmailSyncResult = components['schemas']['EmailSyncResult']
export type EmailSyncStatus = components['schemas']['EmailSyncStatus']
// ``/email/handoff`` is multipart as well — same hand-mirroring as above.
export interface EmailHandoffRequest {
  to: string[]
  cc?: string[]
  subject: string
  html: string
  /** `draft` IMAP-APPENDs a full MIME draft (HTML + signature + attachments)
   *  into the user's Outlook Drafts folder; `mailto` only records the pending
   *  ledger row — the caller opens the `mailto:` URL itself. */
  mode: 'draft' | 'mailto'
  related_book_id?: number | null
  related_employee_id?: string | null
  in_reply_to?: string | null
  references?: string | null
  /** Draft mode only. Mailto relies on Outlook's own signature. */
  use_signature?: boolean
}
export type EmailHandoffResult = components['schemas']['EmailHandoffResult']

// Phase 14 — Identity linking. `email` was added to the backend schema
// (2026-05-26 identity collapse) but openapi-typescript hasn't regenerated yet,
// so hand-merge it until `npm run gen:api` runs.
export type IdentityRead = components['schemas']['IdentityRead'] & {
  email?: string | null
}

export type UserRole = 'operator' | 'manager' | 'admin' | 'inmate_reporter' | 'fleet_reporter' | 'correspondent'
/** A role with a fixed capability ceiling and a fail-closed route set. */
export type ScopedRoleName = 'inmate_reporter' | 'fleet_reporter'

// Multi-user auth (2026-05-24). Hand-mirrored from backend/app/schemas/auth.py
// so we don't depend on a gen:api run to ship the login screen.
export interface SessionUser {
  id: number
  email: string
  employee_id: string | null
  name_en: string | null
  name_ar: string | null
  position: string | null
  department: string | null
  photo_url: string | null
  role: UserRole
  /** Set for scoped roles; read it through `scopedRoleOf` (`lib/scopedRole`). */
  scoped_role: ScopedRoleName | null
  status: 'pending' | 'active' | 'locked' | 'disabled'
  is_admin: boolean
  is_manager: boolean
  /** Whether the user has their one saved signature on file: the employee
   * profile signature when linked, or the account signature when unlinked. */
  has_signature: boolean
  idle_lock_seconds: number
  lock_layout: string
  /** Key for `lib/deviceCache`; only `/auth/me` and `/auth/login` send it. */
  device_cache_key?: string | null
}

export interface RegisterResult {
  status: 'active' | 'pending'
  is_first: boolean
  user: SessionUser | null
}

/** One row of the Secret clearance page (`locked` = admin, always cleared). */
export type SecretClearanceRead = components['schemas']['SecretClearanceRead']

export interface AdminUserRead {
  id: number
  email: string
  employee_id: string | null
  display_name: string | null
  name_en: string | null
  role: UserRole
  status: 'pending' | 'active' | 'locked' | 'disabled' | 'rejected'
  failed_attempts: number
  last_login_at: string | null
  created_at: string | null
  /** Single-holder flag — this user receives auto-submitted `in_app` forms
   * (forms signing paths, 2026-06-11). Set via `api.setDefaultManager`. */
  is_default_manager: boolean
  /** True until the account owner replaces an admin-issued temporary
   * password. Blocks login and Word-editing links until cleared. */
  password_change_required: boolean
  /** The approving account for a `fleet_reporter`; null for other roles.
   * Set via `api.setLineManager`. */
  line_manager_user_id: number | null
  /** Places of work whose employees this account may choose; null is everyone. */
  employee_places: EmployeePlace[] | null
}

/** A site, a unit there (`duty_unit`), or one duty location in it (`duty_post`). */
export type EmployeePlace = Required<components['schemas']['EmployeePlace']>
export type PlaceOfWork = Required<components['schemas']['PlaceOfWorkRead']>

export interface AdminUserCreateRequest {
  email: string
  employee_id: string | null
  display_name?: string | null
  role: UserRole
  /** Differences from the role, saved with the account itself. */
  permissions: InitialPermission[]
  employee_places: EmployeePlace[] | null
}

export interface InitialPermission {
  capability: string
  effect: PermissionEffect
}

export interface AdminUserCreateResult {
  user: AdminUserRead
  /** Shown once — the server does not retain or resend it. */
  temporary_password: string
}

export interface CompletePasswordSetupRequest {
  email: string
  temporary_password: string
  new_password: string
}

export interface AuditEntryRead {
  id: number
  action: string
  actor: string | null
  target_email: string | null
  target_g: string | null
  target_name: string | null
  role: string | null
  reason: string | null
  ts: string
}

export interface RegisterRequest {
  email: string
  password: string
  g_number?: string | null
  display_name?: string | null
}

// Granular permission system (2026-05-26). Hand-mirrored from
// backend/app/schemas/auth.py + core/permissions.py.
export type PermissionEffect = 'grant' | 'deny'

export interface CapabilityRead {
  id: string
  domain: string
  label_en: string
  label_ar: string | null
  description_en: string
  description_ar: string | null
  sensitive: boolean
  requestable: boolean
  default_roles: UserRole[]
}

// Permission requests (Task 10 — employee permission-request UI).
// Hand-mirrored from backend/app/schemas/auth.py PermissionRequestRead.
export type PermissionRequestStatus = 'pending' | 'granted' | 'refused'
export interface PermissionRequestRead {
  id: number
  user_id: number
  requester_name: string | null
  capability: string
  status: PermissionRequestStatus
  decision: string | null
  created_at: string
}

export interface UserPermissionRead {
  user_id: number
  role: UserRole
  is_admin: boolean
  effective: string[]
  role_defaults: string[]
  overrides: Record<string, PermissionEffect>
  /** Held only until a set time. */
  temporary: string[]
  /** The most a fixed-scope role can hold; null when the role has no ceiling. */
  ceiling: string[] | null
}

export interface RolePermissionRead {
  role: UserRole
  role_defaults: string[]
  ceiling: string[] | null
}

// Phase 07 — Ledger
// `inline_images` is hand-merged until `npm run gen:api` runs.
/** Per-attachment metadata (name + byte size) returned by GET /ledger/{id}.
 * Hand-typed until backend regenerates openapi.json. `size` is 0 when the
 * file is missing on disk. */
export interface LedgerAttachmentMeta {
  /** Position in `attachment_paths` — used to address the file by index so
   * Arabic/spaced filenames never enter the URL path. */
  index: number
  name: string
  size: number
}
export type LedgerEntryRead = components['schemas']['LedgerEntryRead'] & {
  inline_images?: Record<string, string>
  /** Phase 17 — `read_at` is set the first time an incoming email entry is
   * opened in the drawer. NULL means the entry is unread and counts toward
   * the NavBell badge total. Hand-typed until backend regenerates openapi. */
  read_at?: string | null
  /** Email-detail redesign — per-attachment name + size; populated by
   * GET /{id} only. Falls back to `attachment_paths` when absent. */
  attachments?: LedgerAttachmentMeta[]
  /** Phase 2 (D3) — per-user follow-up flag for the current caller. Hand-typed
   * until the backend regenerates openapi.json. */
  flagged?: boolean
  followup_due?: string | null
}

// Phase 17 — Ledger read state (drives the NavBell numeric badge).
export interface LedgerUnreadCount {
  count: number
}
export interface LedgerMarkAllReadResult {
  updated: number
}

// Phase 17 — NavBell popover preview row (newest N unread incoming entries).
// Hand-typed until backend regenerates openapi.json with `UnreadRecentItem` /
// `UnreadRecentResponse` schemas.
export interface UnreadRecentItem {
  id: number
  subject: string
  counterparty: string
  counterparty_name: string | null
  entry_date: string
  preview: string
  attachment_count: number
}
export interface UnreadRecentResponse {
  items: UnreadRecentItem[]
  total_unread: number
}

// Phase 16 — Search + send-to-vault.
export interface LedgerSearchHit {
  entry: LedgerEntryRead
  snippet: string
  score: number
}
export interface LedgerSearchResponse {
  hits: LedgerSearchHit[]
  total: number
}
export type LedgerEntryCreate = components['schemas']['LedgerEntryCreate']
export type LedgerEntryUpdate = components['schemas']['LedgerEntryUpdate']
export type LedgerListItem = components['schemas']['LedgerListItem'] & {
  /** Phase 2 (D3) — per-user follow-up flag for the current caller. `flagged`
   * is the current user's flag; `followup_due` is its optional due date (ISO
   * `YYYY-MM-DD`). Hand-typed until the backend regenerates openapi.json. */
  flagged?: boolean
  followup_due?: string | null
}
export type LedgerListResponse = components['schemas']['LedgerListResponse']
export type LedgerDirection = LedgerEntryCreate['direction']
export type LedgerChannel = LedgerEntryCreate['channel']

// --- Ledger smart folders (Phase 3) — hand-typed against the frozen contract.
// A smart folder is a per-user saved subject filter.
/** An active smart folder owned by the current user. `count` = matching mail. */
export interface SmartFolder {
  id: number
  name_en: string
  name_ar: string
  count: number
}
/** A confirm-first suggestion: a ≥5 cluster of mail sharing a normalised subject. */
export interface SmartFolderSuggestion {
  /** The normalised subject — the dismissal/rule key. */
  cluster_key: string
  /** The app's guessed folder name (the operator edits it before confirming). */
  name_suggestion: string
  count: number
  correspondent_count: number
  sample_subjects: string[]
}
/** Create body — `rule_kind` is `'subject'` in v1; `rule_value` is the cluster key. */
export interface SmartFolderCreate {
  name_en: string
  name_ar: string
  rule_kind: 'subject'
  rule_value: string
}
/** Rename body — either field optional (PATCH). */
export interface SmartFolderUpdate {
  name_en?: string
  name_ar?: string
}

// --- Ledger→Outlook Phase 1–4: automated Correspondence Log + address book ---
export type CorrespondenceLogItem = components['schemas']['CorrespondenceLogItem']
export type CorrespondenceLogResponse =
  components['schemas']['CorrespondenceLogResponse']
export type CorrespondenceLogRecord =
  components['schemas']['CorrespondenceLogRecord']
export type CorrespondenceCategoryRead =
  components['schemas']['CorrespondenceCategoryRead']
export type CorrespondenceCategoryCreate =
  components['schemas']['CorrespondenceCategoryCreate']
export type CorrespondenceRuleRead =
  components['schemas']['CorrespondenceRuleRead']
export type CorrespondenceRuleCreate =
  components['schemas']['CorrespondenceRuleCreate']
export type CorrespondenceRuleUpdate =
  components['schemas']['CorrespondenceRuleUpdate']
export type AddressBookContactRead =
  components['schemas']['AddressBookContactRead']
export type LedgerAddress = components['schemas']['LedgerAddress']
export type UnreadCountResponse = components['schemas']['UnreadCountResponse']
export type RecipientListRead = components['schemas']['RecipientListRead']
export type RecipientListMember = components['schemas']['RecipientListMember']
export type RecipientListCreate = components['schemas']['RecipientListCreate']
export type RecipientListUpdate = components['schemas']['RecipientListUpdate']

// Phase C — Universal Intake Drop-zone
// Hand-mirrored from backend/app/schemas/intake.py + extraction.py.
// ``ExternalOut.extraction`` is the list of extracted fields (same shape as
// ``ExtractionResponse.fields``); the field is named ``extraction`` in the
// backend schema — keep that name here.
export interface ReturnedFormOut {
  mode: 'returned_form'
  book_id: number
  ref_number: string
  approval_state: string
  category: string | null
  subject: string | null
  employee_id: string | null
  employee_name: string | null
}

export interface ExternalOut {
  mode: 'external'
  document_type: string
  document_type_confidence: number
  alternatives: string[]
  extraction: ExtractedFieldOut[]
  matched_employee_id: string | null
  match_score: number
  matched_employee_name_en: string | null
  matched_employee_name_ar: string | null
  route_kind: 'employee' | 'salary_transfer' | 'leave' | 'manual'
  route_form_slug: string | null
}

export type IntakeResponse = ReturnedFormOut | ExternalOut

export interface EmployeeCandidate {
  employee_id: string
  name_en: string
  name_ar: string | null
  score: number
}

// Scan Inbox — hand-mirrored from backend/app/schemas/scan_inbox.py.
// Consumed by Tasks 11–13 (ScanInbox page, hooks, components).
export interface ScanInboxItem {
  id: number
  created_at: string
  source: string
  state: 'pending_ocr' | 'auto_filed' | 'awaiting_confirmation' | 'unrouted' | 'filed' | 'dismissed' | 'error'
  filename: string
  document_type: string | null
  confidence: number
  confidence_tier: 'auto' | 'confirm' | 'manual' | null
  proposed_route: string | null
  proposed_ref: string | null
  proposed_book_id: number | null
  proposed_employee_id: string | null
  proposed_employee_name_en: string | null
  proposed_employee_name_ar: string | null
  match_score: number | null
  ledger_entry_id: number | null
  email_sender: string | null
  email_subject: string | null
  error_detail: string | null
  fields: Record<string, string>
  candidates: EmployeeCandidate[]
}

export interface ScanInboxListResponse {
  items: ScanInboxItem[]
  total: number
}

export interface ScanInboxCount {
  awaiting_confirmation: number
  unrouted: number
  total: number
}

// Phase 4 LAN — Notification counts (SSE + JSON safety-poll).
export type NotificationCounts = components['schemas']['NotificationCounts']
export type DecisionNotice = components['schemas']['DecisionNotice']
export type DecisionNoticesResponse = components['schemas']['DecisionNoticesResponse']
export type PostNotices = components['schemas']['PostNotices']

// Phase 05 — Books
// ``attachment_paths`` (Task 1 / migration 0023) is not yet in api.types.ts;
// hand-merge it until ``npm run gen:api`` regenerates the schema.
export type BookCreate = components['schemas']['BookCreate']
// word-books: session types
export type WordBookCreate = components['schemas']['WordBookCreate']
export type WordSessionRead = components['schemas']['WordSessionRead']
export type WordSessionDetailRead = components['schemas']['WordSessionDetailRead']
export type TemplateSessionRead = components['schemas']['TemplateSessionRead']
export type BookUpdate = components['schemas']['BookUpdate']
export type BookListResponse = components['schemas']['BookListResponse']
export type BookCategoryRead = components['schemas']['BookCategoryRead']
// `kind`, `seen_at`, `assignee_name` are now in the generated schema (gen:api,
// Task 8).  Retain the augment without re-narrowing `kind` so it stays
// compatible with the `string` the generated schema carries.
export type BookApprovalStepRead = components['schemas']['BookApprovalStepRead'] & {
  seen_at?: string | null
  assignee_name?: string | null
}
export type BookSigningClosingRead = components['schemas']['BookSigningClosingRead']
export type ApproverOptionRead = components['schemas']['ApproverOptionRead']

// Book versioning. The generated schema (regenerated for the signing slice)
// now carries `versions` on BookRead with `manager_sig_embedded` +
// `signed_pdf_url`, plus `submitted_by_g`/`attachment_paths`. These are plain
// re-exports now — the earlier hand-mirroring is no longer needed.
export type BookVersionRead = components['schemas']['BookVersionRead']

// `imported_doc` (v3-imported records served from the employee vault) is
// hand-merged until `npm run gen:api` folds it into the generated schema.
export interface ImportedDocRead {
  pdf_url?: string | null
  download_url: string
  filename: string
  format: string
}
// `your_step_kind` is now in the generated schema (gen:api, Task 8); drop the
// hand-narrowed augment so the wider `string | null` from the schema stays intact.
export interface BookVersionFields {
  fields: Record<string, unknown>
  /** Everyone the record already names, even outside the reader's own lists. */
  employees: Pick<EmployeeLookupItem, 'id' | 'name_en' | 'name_ar'>[]
  /** The signing manager the record names. */
  manager_id?: number | null
}
export type BookRead = components['schemas']['BookRead'] & {
  doc_manager_user_id?: number | null
  doc_manager_name?: string | null
  doc_manager_has_signature?: boolean
  imported_doc?: ImportedDocRead | null
}
export type BookFolderRead = components['schemas']['BookFolderRead']
export type BookFolderShareUser = components['schemas']['BookFolderShareUser']
export type BookFolderShareOption = components['schemas']['BookFolderShareOption']
export type BookFolderShareOptions = components['schemas']['BookFolderShareOptions']
export type BookFolderSharesUpdate = components['schemas']['BookFolderSharesUpdate']
export type BookSortKey = `${'' | '-'}${'date' | 'ref' | 'subject' | 'purpose' | 'confidentiality' | 'status'}`
export type IncludedPaperProposal = components['schemas']['IncludedPaperProposal']
export type IncludedPaperRead = components['schemas']['IncludedPaperRead']
export type IncludedPaperReplacementRead = components['schemas']['IncludedPaperReplacementRead']
export type IncludedPapersHistoryRead = components['schemas']['IncludedPapersHistoryRead']
export type IncludedPapersPreviewRead = components['schemas']['IncludedPapersPreviewRead']
export type IncludedPapersRequest = components['schemas']['IncludedPapersRequest']
export type BookFacetsResponse = components['schemas']['BookFacetsResponse']
export type ScanBackResult = components['schemas']['ScanBackResult']
export type ServiceFacetRead = components['schemas']['ServiceFacetRead']
// Approvals worklist (#31, revision-scoped) — GET /books/approval-log,
// GET /books/approval-summary, GET /books/approval-log/{book_id}/neighbors
export type ApprovalLogItem = components['schemas']['ApprovalLogItem']
export type ApprovalLogResponse = components['schemas']['ApprovalLogResponse']
export type ApprovalSummaryResponse = components['schemas']['ApprovalSummaryResponse']
export type ApprovalLogNeighborsResponse = components['schemas']['ApprovalLogNeighborsResponse']
export type ApprovalKindParam = 'approver' | 'reviewer'
export type ApprovalStatusParam = 'pending' | 'returned' | 'approved' | 'rejected' | 'all'
export type ApprovalSortParam = 'oldest' | 'newest'
export type RetainedDecisionRead = components['schemas']['RetainedDecisionRead']
export type BookRevisionAccessRead = components['schemas']['BookRevisionAccessRead']
// Record levels + direct send (record classification, Phase 1).
export type Confidentiality = components['schemas']['BookConfidentialityUpdate']['confidentiality']
export const CONFIDENTIALITY_LEVELS = ['general', 'personal', 'secret', 'directed'] as const satisfies readonly Confidentiality[]
export type BookSendRequest = components['schemas']['BookSendRequest']
export type SendPurpose = BookSendRequest['purpose']
export const SEND_PURPOSES = ['info', 'action', 'reply', 'circulate'] as const satisfies readonly SendPurpose[]
export type BookSendResult = components['schemas']['BookSendResponse']
export type BookRecipientRead = components['schemas']['BookRecipientRead']
export type BookInboxRead = components['schemas']['BookInboxRead']
export type RecipientCandidateRead = components['schemas']['RecipientCandidateRead']
export type BookDeriveRequest = components['schemas']['BookDeriveRequest']
export type BookThreadItem = components['schemas']['BookThreadItem']
export type BookLinkCreate = components['schemas']['BookLinkCreate']
export type BookReferenceSendResult = components['schemas']['BookReferenceSendResult']
export type BookReferenceSkipped = components['schemas']['BookReferenceSkipped']

// Annotation overlay (Slice 3). Hand-typed mirror of schemas.book.BookAnnotationRead
// until gen:api folds it into the generated schema.
export interface BookAnnotationRead {
  id: number
  version_id: number
  page: number
  kind: 'pin' | 'highlight'
  geometry: Record<string, number>
  comment: string | null
  author_user_id: number | null
  author_name: string | null
  author_name_ar?: string | null
  created_at: string
}

// Approval — hand-mirrored from backend/app/schemas/books.py (submit request).
// BookApproverSpec deleted (Task 10): single approver_user_id + reviewer_user_ids replaces the array.
export interface BookSubmitRequest {
  priority: 'Normal' | 'High'
  approver_user_id?: number | null
  branch_approver_user_id?: number | null
  reviewer_user_ids?: number[]
}
// Approval == signing: the `/approve` endpoint is gone (replaced by `/sign`),
// so `decideBook` only does reject/return/note now.
export type BookDecideAction = 'reject' | 'return' | 'note'
// Reviewer decision — `reviewed` = approved as reviewer; `changes_requested` = reviewer asks for changes.
export type BookReviewDecision = 'reviewed' | 'changes_requested'
// Admin state override (`books.override_state`). `voided` is a pseudo-state:
// the backend stores it as approval_state="none" + voided_at, because a
// discarded draft reads as a state on every records surface.
export type BookOverridableState =
  components['schemas']['BookStateOverrideRequest']['state']

// General-book recipients (forms-fix) — hand-mirrored until gen:api picks up the new schema.
export interface RecipientRead {
  id: number
  name: string
  name_ar: string | null
}
export interface RecipientCreate {
  name: string
  name_ar?: string | null
}

// Phase 04 — generated types from api.types.ts
export type ManagerRead = components['schemas']['ManagerRead'] & {
  user_id?: number | null
  user_name?: string | null
}
export type ManagerCreate = components['schemas']['ManagerCreate']
export type ManagerUpdate = components['schemas']['ManagerUpdate']
export type DutySupervisorRead = components['schemas']['DutySupervisorRead']
export type DutySupervisorCreate = components['schemas']['DutySupervisorCreate']
// ORG-tree — the supervisor hierarchy under Duty Locations.
export type OrgNodeRead = components['schemas']['OrgNode']
export type OrgSupervisorUpdate = components['schemas']['OrgSupervisorUpdate']

// Phase 2c — OpenWA announcements (Task 6/7)
export type GroupOut = components['schemas']['GroupOut']
export type GroupSendOut = components['schemas']['GroupSendOut']
export type AnnouncementOut = components['schemas']['AnnouncementOut']
export type GatewayStatusOut = components['schemas']['GatewayStatusOut']
export type GatewayQrOut = components['schemas']['GatewayQrOut']
export type GatewayUnlinkOut = components['schemas']['GatewayUnlinkOut']
export type InmateViolationGroupOut = components['schemas']['InmateViolationGroupOut']

// Phase 2a — OpenWA digest API (Task 10/11)
export type DigestPreview = components['schemas']['DigestPreview']
export type DigestSendResult = components['schemas']['DigestSendResult']
export type DigestSendRequest = components['schemas']['DigestSendRequest']
export type DigestSkipOut = components['schemas']['DigestSkipOut']
export type SubmitterRead = components['schemas']['SubmitterRead']
export type TemplateMeta = components['schemas']['TemplateMeta']
export type TemplateListResponse = components['schemas']['TemplateListResponse']
export type DocumentRead = components['schemas']['DocumentRead']
export type FormPapers = components['schemas']['FormPapers']
export type FormPapersUpdate = components['schemas']['FormPapersUpdate']
export type DocumentGenerateRequest = components['schemas']['DocumentGenerateRequest'] & {
  /** feat/book-drawer-versioning — when set, the generated document is recorded
   * as a revision of this book (backend: revise_of_book_id param). */
  revise_of_book_id?: number
}
export type DocumentGenerateResponse = components['schemas']['DocumentGenerateResponse']
export type JobDocumentItem = components['schemas']['JobDocumentItem']
export type JobStatusResponse = components['schemas']['JobStatusResponse']
export type ApprovedViolationInspectionRead =
  components['schemas']['ApprovedViolationInspectionRead']
export type ApprovedViolationImportRequest =
  components['schemas']['ApprovedViolationImportRequest']
export type ApprovedViolationImportRead = components['schemas']['ApprovedViolationImportRead']

// Forms signing paths & required attachments (2026-06-11). `signing_path` +
// `attachment_slots` ride on the templates list/detail responses;
// `GenerateAttachmentSpec[]` goes out on `DocumentGenerateRequest.attachments`;
// `StagedAttachmentRead` comes back from `POST /documents/attachments/stage`.
export type SigningPath = components['schemas']['TemplateMeta']['signing_path']
export type AttachmentSlotRead = components['schemas']['AttachmentSlotRead']
export type GenerateAttachmentSpec = components['schemas']['GenerateAttachmentSpec']
export type StagedAttachmentRead = components['schemas']['StagedAttachmentRead']
export type StageFromRecordRequest = components['schemas']['StageFromRecordRequest']

// Phase 12 — Dashboard
// Dashboard responses come from the generated backend contract.
export type DashboardOnLeaveItem = components['schemas']['DashboardLeaveItem']
export type DashboardUpcomingItem = components['schemas']['DashboardUpcomingLeaveItem']
export type DashboardSummary = components['schemas']['DashboardSummary']
export type DashboardEmailSync = components['schemas']['DashboardSyncStatus']

// Monthly time sheet (site JD 908) — one month of one workbook, plus the two
// deliverables it produces. `sheet` on the response is the generated `string`,
// not the union: the union is what the CALLER may ask for.
export type TimesheetGridResponse = components['schemas']['TimesheetGridResponse']
export type TimesheetRow = components['schemas']['TimesheetRow']
export type TimesheetIssue = components['schemas']['TimesheetIssue']
export type TimesheetRemoved = components['schemas']['TimesheetRemoved']
export type TimesheetDesignationRead = components['schemas']['TimesheetDesignationRead']
export type TimesheetDesignationCreate = components['schemas']['TimesheetDesignationCreate']
export type TimesheetDesignationUpdate = components['schemas']['TimesheetDesignationUpdate']
export type TimesheetRosterBatch = components['schemas']['TimesheetRosterBatch']
export type TimesheetCellUpdate = components['schemas']['TimesheetCellUpdate']
export type TimesheetPeriodPatch = components['schemas']['TimesheetPeriodPatch']
export type TimesheetSheet = 'main' | 'drivers'
export type TimesheetVariant = 'attendance' | 'statistics'

/** The month coordinates every time-sheet call needs. */
export interface TimesheetMonth {
  year: number
  month: number
  sheet?: TimesheetSheet
}

// Monthly inmate conduct violation register (wayfinder #91) — one month of the
// six-column register, its two populations, and the group of entries whose
// nationality is not yet known.
export type InmateRegisterMonth = components['schemas']['MonthOut']
export type InmateRegisterEntry = components['schemas']['RegisterEntryOut']
export type InmateRegisterCounts = components['schemas']['MonthCountsOut']
export type InmateRegisterUncounted = components['schemas']['UncountedRecordOut']
export type InmateRegisterArrived = components['schemas']['ArrivedAfterCloseOut']
export type InmateRegisterBlocking = components['schemas']['BlockingEntryOut']
export type InmateNationality = components['schemas']['NationalityOut']
export type InmateNationalityList = components['schemas']['NationalityListOut']
export type InmateAwaitingClose = components['schemas']['AwaitingCloseOut']
export type InmateAwaitingMonth = components['schemas']['AwaitingMonthOut']
export type InmateWorkflow = components['schemas']['WorkflowOut']
export type InmateWorkflowActor = components['schemas']['WorkflowActorOut']
export type InmateWorkflowAssignment = components['schemas']['WorkflowAssignmentOut']
export type InmateWorkflowCandidate = components['schemas']['WorkflowCandidateOut']
export type InmateWorkflowBlocker = components['schemas']['WorkflowBlockerOut']
export type InmateWingSummary = components['schemas']['WingSummaryOut']
export type InmateManualRowIn = components['schemas']['ManualRowIn']
export type InmateManualRowPatch = components['schemas']['ManualRowPatch']
export type InmateCompletionIn = components['schemas']['CompletionIn']
export type InmateRegisterPrepare = components['schemas']['PrepareIn']
export type InmateRegisterReview = components['schemas']['ReviewIn']
export type InmateRegisterReturn = components['schemas']['ReturnIn']
export type InmateRegisterApprove = components['schemas']['ApproveIn']
export type InmateRegisterReopen = components['schemas']['ReopenIn']
/** The three register groups: two inmate populations plus pending completion. */
export type InmatePopulation = 'citizens' | 'expats' | 'pending'

/** The month coordinates every register call needs. */
export interface InmateRegisterMonthParams {
  year: number
  month: number
}

/** A file the caller is expected to save, not preview. */
export interface DownloadedFile {
  blob: Blob
  filename: string
}

interface ErrorEnvelope {
  error?: {
    code?: string
    message?: string
    details?: Record<string, unknown>
  }
}

export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly details: Record<string, unknown>

  constructor(status: number, code: string, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
  }
}

const ARABIC_LETTER = /(?=\p{L})\p{Script=Arabic}/u

/** Refusals whose code says more than "no permission": translated text that
 * replaces the server detail, so they stay specific in both languages. */
const CODE_MESSAGE_KEYS: Readonly<Record<string, string>> = {
  SIGNATURE_CLOSING_UNCLEAR: 'books.approval.closingUnclearError',
  SIGNATURE_CLOSING_UNLISTED: 'books.approval.closingUnlistedError',
  SIGNATURE_CLOSING_UNKNOWN: 'books.approval.closingUnknownError',
  SIGNATURE_CLOSING_CONFIRMATION: 'books.approval.closingConfirmationError',
  DRAFT_CHANGED: 'ledger.post.errors.DRAFT_CHANGED',
  DRAFT_NOT_FOUND: 'ledger.post.errors.DRAFT_NOT_FOUND',
  POST_RECIPIENT: 'ledger.post.errors.POST_RECIPIENT',
  POST_REPLY_ALL: 'ledger.post.errors.POST_REPLY_ALL',
  LEDGER_RECALL_IN_REVIEW: 'ledger.desk.recallPath',
  POST_AUDIENCE_CHANGED: 'ledger.post.errors.POST_AUDIENCE_CHANGED',
  POST_SOURCE: 'ledger.post.errors.POST_SOURCE',
  POST_PERMIT_INVALID: 'ledger.post.errors.POST_PERMIT_INVALID',
  POST_LINK_CHANGED: 'ledger.post.errors.POST_LINK_CHANGED',
  POST_LINK_NOT_FOUND: 'ledger.post.errors.POST_LINK_NOT_FOUND',
  POST_NOT_FOUND: 'ledger.post.errors.POST_NOT_FOUND',
  POST_FILE_NOT_FOUND: 'ledger.post.errors.POST_FILE_NOT_FOUND',
  POST_FILE_TYPE: 'ledger.post.errors.POST_FILE_TYPE',
  POST_FILE_SIZE: 'ledger.post.errors.POST_FILE_SIZE',
  POST_FILE_LIMIT: 'ledger.post.errors.POST_FILE_LIMIT',
  POST_EMPTY: 'ledger.post.compose.contentRequired',
  POST_SUBJECT: 'ledger.post.compose.subjectRequired',
  ACCOUNT_PENDING: 'auth.errPending',
  ACCOUNT_REJECTED: 'auth.errRejected',
  ACCOUNT_DISABLED: 'auth.errDisabled',
  ACCOUNT_LOCKED: 'auth.errLocked',
  DOCX_LOCKED_AFTER_SIGNING: 'errors.forbidden.docxLockedAfterSigning',
  PERMIT_ROSTER_CHANGED: 'permits.form.rosterChanged',
  PERMIT_LETTER_MOVED: 'permits.letterChanges.moved',
  PERMIT_NUMBER_TAKEN: 'permits.form.numberTaken',
  PERMIT_LETTER_EDITED_IN_WORD: 'permits.letterChanges.managerInWord',
  MANAGER_INACTIVE: 'errors.managerInactive',
  EMPLOYEE_CHANGED: 'employees.editPage.changedMeanwhile',
  TEMPLATE_SESSION_NOT_FOUND: 'books.word.templateSessionNotFound',
  STAGED_ATTACHMENT_MISSING: 'application.attachments.stagedMissing',
  WORD_EXTERNAL_CONTENT: 'books.word.externalContent',
  WORD_FILE_UNREADABLE: 'books.word.fileUnreadable',
  SECRET_CLEARANCE_REQUIRED: 'errors.forbidden.secretClearance',
  RECORD_TYPE_FORBIDDEN: 'errors.forbidden.recordType',
  ABSENCE_OUTSIDE_SCOPE: 'errors.forbidden.absenceScope',
  INCLUDED_PAPERS_CREATOR_ONLY: 'errors.forbidden.includedPapersCreatorOnly',
  WORD_SESSION_NOT_OWNER: 'errors.forbidden.wordSessionNotOwner',
  INMATE_REPORTER_IDENTITY_MISMATCH: 'errors.forbidden.signerMismatch',
  SCOPED_ROLE_IDENTITY_MISMATCH: 'errors.forbidden.signerMismatch',
  REPORT_IDENTITY_MISMATCH: 'errors.forbidden.signerMismatch',
  REPORT_EMPLOYEE_REQUIRED: 'errors.fleet.employeeRequired',
  REPORT_WORD_ONLY: 'errors.reportWordOnly',
  REPORT_SIGNATURE_REQUIRED: 'errors.reportSignatureRequired',
  BOOK_CHANGED: 'errors.bookChanged',
  SCOPED_ROLE_ROUTE_FORBIDDEN: 'errors.fleet.routeForbidden',
  SCOPED_ROLE_SCOPE_FIXED: 'errors.fleet.scopeFixed',
  SCOPED_ROLE_INPUT_FORBIDDEN: 'errors.fleet.inputForbidden',
  SCOPED_ROLE_EMPLOYEE_REQUIRED: 'errors.fleet.employeeRequired',
  SCOPED_ROLE_IDENTITY_CHANGED: 'errors.fleet.identityChanged',
  SCOPED_ROLE_NOT_OWNER: 'errors.fleet.notOwner',
  SCOPED_ROLE_STATE_LOCKED: 'errors.fleet.stateLocked',
  LINE_MANAGER_REQUIRED: 'errors.fleet.lineManagerRequired',
  SCOPED_ROLE_SERVICE_FORBIDDEN: 'errors.fleet.serviceForbidden',
  LINE_MANAGER_NOT_APPLICABLE: 'errors.fleet.lineManagerNotApplicable',
  LINE_MANAGER_NOT_ELIGIBLE: 'errors.fleet.lineManagerNotEligible',
  BRANCH_APPROVER_NOT_ELIGIBLE: 'errors.fleet.branchApproverNotEligible',
  NOT_LINE_MANAGER_STAGE: 'errors.fleet.notLineManagerStage',
  NOT_A_VEHICLE_LETTER: 'errors.fleet.notAVehicleLetter',
  LETTER_SOURCE_CHANGED: 'errors.fleet.letterSourceChanged',
  ACCIDENT_ARABIC_REQUIRED: 'vehicles.arabicRequired',
  SCOPED_ROLE_CHAIN_AUTHOR_ONLY: 'errors.fleet.chainAuthorOnly',
  SCOPED_ROLE_FOLDERS_FORBIDDEN: 'errors.fleet.foldersForbidden',
  ACCIDENT_LETTER_NOT_VISIBLE: 'errors.fleet.accidentLetterNotVisible',
  ACCIDENT_NOT_FOUND: 'errors.fleet.accidentNotFound',
  ODOMETER_NO_VEHICLES: 'errors.fleet.odometerNoVehicles',
  APPROVED_IMPORT_TOKEN_FORBIDDEN: 'errors.forbidden.stagedImportOwner',
  EMPLOYEE_ID_INVALID: 'employees.idChange.invalid',
  EMPLOYEE_ID_SAME: 'employees.idChange.same',
  EMPLOYEE_ID_TAKEN: 'employees.idChange.takenError',
  WORKFORCE_DUTY_RECONCILIATION_CONFLICT: 'dutyLocations.scheduleConflict',
  EMPLOYEE_EXISTS: 'employees.idChange.takenError',
  EMPLOYEE_ID_REASON_INVALID: 'employees.idChange.reasonInvalid',
  EMPLOYEE_ID_VAULT_CONFLICT: 'employees.idChange.vaultConflict',
  VAULT_EMPTY_FILE: 'employee.docs.errors.emptyFile',
  VAULT_FILE_TOO_LARGE: 'employee.docs.errors.fileTooLarge',
  VAULT_BAD_EXTENSION: 'employee.docs.errors.badExtension',
  VAULT_PDF_ONLY: 'employee.docs.errors.pdfOnly',
  VAULT_INVALID_PDF: 'employee.docs.errors.invalidPdf',
  VAULT_BAD_FILENAME: 'employee.docs.errors.badFilename',
  VAULT_FILENAME_TOO_LONG: 'employee.docs.errors.filenameTooLong',
  VAULT_NAME_TAKEN: 'employee.docs.nameTaken',
  VAULT_FILE_NOT_FOUND: 'employee.docs.fileMissing',
  VAULT_RENAME_FAILED: 'employee.docs.renameFailed',
  DUTY_EMPLOYEE_DEPARTED: 'dutyLocations.transfer.departedError',
  EMAIL_RECIPIENT_REQUIRED: 'compose.toRequired',
  EMAIL_SUBJECT_REQUIRED: 'compose.subjectRequired',
  EMAIL_MODE_INVALID: 'errors.emailHandoff.invalidMode',
  EMAIL_MAILBOX_UNAVAILABLE: 'errors.emailHandoff.mailboxUnavailable',
  EMAIL_HANDOFF_AUTH_FAILED: 'errors.emailHandoff.authFailed',
  EMAIL_HANDOFF_CONNECT_FAILED: 'errors.emailHandoff.connectFailed',
  EMAIL_HANDOFF_FOLDER_UNAVAILABLE: 'errors.emailHandoff.folderUnavailable',
  EMAIL_HANDOFF_QUOTA_EXCEEDED: 'errors.emailHandoff.quotaExceeded',
  EMAIL_HANDOFF_MESSAGE_TOO_LARGE: 'errors.emailHandoff.messageTooLarge',
  EMAIL_HANDOFF_REJECTED: 'errors.emailHandoff.rejected',
  EMAIL_HANDOFF_UNCERTAIN: 'errors.emailHandoff.uncertain',
  EMAIL_HANDOFF_LOCAL_SAVE_FAILED: 'errors.emailHandoff.localSaveFailed',
}

/** Localized user-facing error text. A module's own `codeKey` mapping wins
 * when it names an existing translation; then a code in `CODE_MESSAGE_KEYS`
 * uses its translated message; any other 403 uses the shared permission
 * message; other server details pass through unless an Arabic UI receives text
 * without Arabic letters. Network TypeErrors and unexpected thrown values use
 * localized network and generic messages respectively. */
export function apiErrorMessage(err: unknown, codeKey?: (code: string) => string | null | undefined): string {
  if (!(err instanceof ApiError)) {
    return i18n.t(err instanceof TypeError ? 'errors.network' : 'errors.generic')
  }
  const moduleKey = codeKey?.(err.code)
  if (moduleKey && i18n.exists(moduleKey)) return i18n.t(moduleKey)
  if (Object.hasOwn(CODE_MESSAGE_KEYS, err.code)) return i18n.t(CODE_MESSAGE_KEYS[err.code])
  if (err.status === 403) return i18n.t('common.forbiddenError')
  // ponytail: Arabic users lose specific server detail until err.code maps to locale keys.
  if (i18n.language.startsWith('ar') && !ARABIC_LETTER.test(err.message)) {
    return i18n.t('common.toastServerError')
  }
  return err.message
}

const BASE = '/api/v1'

async function unwrap<T>(res: Response): Promise<T> {
  if (res.status === 204) {
    return undefined as T
  }
  const text = await res.text()
  let parsed: unknown
  try {
    parsed = text ? (JSON.parse(text) as unknown) : undefined
  } catch {
    // A reverse proxy can answer a slow request with HTML; losing the HTTP
    // status here is what turned that response into a user-visible SyntaxError.
    const details = { content_type: res.headers.get('content-type') ?? '' }
    if (!res.ok) {
      throw new ApiError(
        res.status,
        `HTTP_${res.status}`,
        res.statusText || `HTTP ${res.status}`,
        details,
      )
    }
    throw new ApiError(res.status, 'INVALID_RESPONSE', `HTTP ${res.status}`, details)
  }
  if (!res.ok) {
    const envelope = (parsed as ErrorEnvelope | undefined)?.error
    throw new ApiError(
      res.status,
      envelope?.code ?? `HTTP_${res.status}`,
      envelope?.message ?? res.statusText,
      envelope?.details ?? {},
    )
  }
  return parsed as T
}

export async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  // `same-origin` carries the httpOnly `gssg_session` cookie through the Vite
  // proxy (dev) and the pywebview origin (packaged) so auth survives requests.
  const init: RequestInit = { method, cache: 'no-store', credentials: 'same-origin' }
  if (signal) init.signal = signal
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' }
    init.body = JSON.stringify(body)
  }
  return unwrap<T>(await fetch(`${BASE}${path}`, init))
}
export async function requestVersioned<T>(
  method: string,
  path: string,
  body?: unknown,
  etag?: string,
): Promise<Versioned<T>> {
  const headers: Record<string, string> = {}
  if (body !== undefined) headers['content-type'] = 'application/json'
  if (etag) headers['If-Match'] = etag
  const res = await fetch(`${BASE}${path}`, {
    method,
    cache: 'no-store',
    credentials: 'same-origin',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const data = await unwrap<T>(res)
  const nextEtag = res.headers.get('etag')
  if (!nextEtag) throw new ApiError(500, 'MISSING_ETAG', 'Versioned response omitted ETag')
  return { data, etag: nextEtag }
}

function requireEtag(etag: string): string {
  if (!etag.trim()) throw new ApiError(400, 'MISSING_ETAG', 'A current case ETag is required')
  return etag
}


export async function multipart<T>(path: string, form: FormData, method = 'POST', signal?: AbortSignal): Promise<T> {
  return unwrap<T>(
    await fetch(`${BASE}${path}`, { method, body: form, credentials: 'same-origin', signal }),
  )
}

/** A body-versioned mutation: the caller reads `version` off the resource it
 *  last fetched and sends it back as `If-Match`; a stale value fails with the
 *  server's 409 rather than silently clobbering a concurrent edit. Unlike
 *  `requestVersioned`, the version lives in the JSON body (`VehicleFineRead.
 *  version`), not a response `ETag` header — these routes don't set one. */
async function requestWithIfMatch<T>(
  method: string,
  path: string,
  ifMatch: string,
  body?: unknown,
): Promise<T> {
  const headers: Record<string, string> = { 'If-Match': requireEtag(ifMatch) }
  if (body !== undefined) headers['content-type'] = 'application/json'
  return unwrap<T>(
    await fetch(`${BASE}${path}`, {
      method,
      cache: 'no-store',
      credentials: 'same-origin',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  )
}

async function multipartWithIfMatch<T>(
  path: string,
  form: FormData,
  ifMatch: string,
  method = 'POST',
): Promise<T> {
  return unwrap<T>(
    await fetch(`${BASE}${path}`, {
      method,
      body: form,
      credentials: 'same-origin',
      headers: { 'If-Match': requireEtag(ifMatch) },
    }),
  )
}

/** Decode a base64 body to a Blob, tagging its MIME type from magic bytes so a
 *  `blob:` URL opened in a new tab renders (a typeless PDF blob shows as raw
 *  gibberish text instead of the document).
 *  ponytail: known magic numbers only; unknown types stay typeless (unchanged,
 *  non-regressing) rather than forced-download — accept filters cap real input
 *  to pdf + images anyway. Add signatures here if a new preview type appears. */
function base64ToBlob(b64: string): Blob {
  const bytes = Uint8Array.from(atob(b64.trim()), (c) => c.charCodeAt(0))
  const type =
    bytes[0] === 0x25 && bytes[1] === 0x50 // %P → %PDF
      ? 'application/pdf'
      : bytes[0] === 0xff && bytes[1] === 0xd8
        ? 'image/jpeg'
        : bytes[0] === 0x89 && bytes[1] === 0x50 // \x89P → PNG
          ? 'image/png'
          : bytes[0] === 0x52 && bytes[8] === 0x57 // RIFF….WEBP
            ? 'image/webp'
            : ''
  return type ? new Blob([bytes], { type }) : new Blob([bytes])
}

/** IDM-safe attachment fetch (base64 → Blob) — originated for the permit
 *  endpoints, now shared by anything needing the same inline-preview
 *  pattern (e.g. the signature-placement editor). Appends `encoding=base64`
 *  after `?` or `&` depending on whether *path* already carries a query
 *  string. */
async function fetchPermitBlob(path: string): Promise<Blob> {
  const res = await fetch(`${BASE}${path}${path.includes('?') ? '&' : '?'}encoding=base64`, {
    cache: 'no-store',
    credentials: 'same-origin',
  })
  if (!res.ok) {
    throw new ApiError(res.status, `HTTP_${res.status}`, res.statusText || 'Failed to load document')
  }
  return base64ToBlob(await res.text())
}

/**
 * The name the server chose for a download. The workbook filenames are Arabic,
 * so FastAPI sends them RFC 5987 encoded (`filename*=UTF-8''%D9%83…`); the
 * plain `filename="…"` form is the ASCII fallback some servers send alongside.
 */
function filenameFrom(header: string | null): string | null {
  if (!header) return null
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header)
  if (encoded) {
    try {
      return decodeURIComponent(encoded[1].trim())
    } catch {
      // Malformed percent-escapes: fall through to the plain form.
    }
  }
  // The `=` is a mandatory literal, so this pattern never saw `filename*=` in
  // the first place — the RFC 5987 header already falls through to the caller's
  // fallback. `(?!\*)` is a cheap guard, not a fix: it rejects a plain form
  // whose VALUE starts with `*`, so a header like `filename=*=UTF-8''…` stays on
  // the fallback path, and so does anything else if the `=` is ever loosened.
  const plain = /filename=(?!\*)"?([^";]+)"?/i.exec(header)
  return plain ? plain[1].trim() : null
}

/**
 * Fetch a response meant to land on disk as a file.
 *
 * Distinct from `fetchPermitBlob`, which is an inline PREVIEW helper: it asks
 * for base64 and hands back a typeless Blob for `window.open`. An `.xlsx` has
 * to be saved with its own name, and the name lives in `content-disposition` —
 * readable here only because the request is same-origin.
 */
async function fetchAttachmentResponse(path: string, options?: RequestInit): Promise<Response> {
  const res = await fetch(`${BASE}${path}`, { ...options, cache: 'no-store', credentials: 'same-origin' })
  if (!res.ok) {
    // An error body is the usual JSON envelope, not a workbook.
    const text = await res.text().catch(() => '')
    let envelope: ErrorEnvelope['error']
    try {
      envelope = (JSON.parse(text) as ErrorEnvelope | undefined)?.error
    } catch {
      envelope = undefined
    }
    throw new ApiError(
      res.status,
      envelope?.code ?? `HTTP_${res.status}`,
      envelope?.message ?? res.statusText,
      envelope?.details ?? {},
    )
  }
  return res
}

async function readAttachment(res: Response, fallbackName: string): Promise<DownloadedFile> {
  return {
    blob: await res.blob(),
    filename: filenameFrom(res.headers.get('content-disposition')) ?? fallbackName,
  }
}

async function fetchAttachment(path: string, fallbackName: string): Promise<DownloadedFile> {
  return readAttachment(await fetchAttachmentResponse(path), fallbackName)
}

/** Binary response with the same authenticated transport and error envelope as JSON requests. */
export async function requestFile(
  path: string,
  fallbackName: string,
  { body, signal }: { body?: unknown; signal?: AbortSignal } = {},
): Promise<DownloadedFile> {
  const response = await fetchAttachmentResponse(path, body === undefined ? { signal } : {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  return readAttachment(response, fallbackName)
}

export interface ListEmployeesParams {
  q?: string
  include_matches?: boolean
  status?: EmployeeStatus
  department?: string
  site?: EmployeeSite
  /** Only scheduled departures — Active or Loaned employees with a pending_status. */
  pending?: boolean
  open_violations?: boolean
  working?: boolean
  present?: boolean
  on_leave?: boolean
  limit?: number
  offset?: number
}
export interface ListEmployeeActivityParams {
  employee_id?: string
  kind?: EmployeeActivityKind
  limit?: number
  offset?: number
}

function qs(params: Record<string, unknown>): string {
  const usp = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === '') continue
    if (Array.isArray(v)) {
      for (const item of v) {
        if (item !== undefined && item !== '') usp.append(k, String(item))
      }
    } else usp.set(k, String(v))
  }
  const s = usp.toString()
  return s ? `?${s}` : ''
}

function renewalForm(item: ExpiryItem, file: File): FormData {
  const form = new FormData()
  form.append('employee_id', item.employee_id)
  form.append('kind', item.doc_type)
  form.append('previous', item.expiry_date)
  form.append('file', file)
  return form
}

/** The server's own browser prints the posted sheet, so the file matches «Print». */
async function sheetPdf(path: string, body: object): Promise<Blob> {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    cache: 'no-store',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) await unwrap<never>(res) // throws the error envelope as an ApiError
  return base64ToBlob(await res.text())
}

export type EmployeeNoteRead = components['schemas']['EmployeeNoteRead']

export type TodayRead = components['schemas']['TodayRead']
export type TodaySource = components['schemas']['TodaySource']
export type TodayItem = components['schemas']['TodayItem']
export type ReminderRead = components['schemas']['ReminderRead']
export type ReminderCreate = components['schemas']['ReminderCreate']
export type ReminderUpdate = components['schemas']['ReminderUpdate']

export type PaletteResult = components['schemas']['PaletteResult']
export type PaletteAction = components['schemas']['PaletteAction']

export type EmployeeRequest = components['schemas']['PortalRequestStaffRead']
export type EmployeeRequestStatus = EmployeeRequest['status']
export type EmployeePageLink = components['schemas']['PortalLinkOut']

export const api = {
  // --- system ---
  health: () => request<HealthResponse>('GET', '/system/health'),

  // --- employees ---
  listEmployees: (params: ListEmployeesParams = {}) =>
    request<EmployeeListResponse>('GET', `/employees${qs({ ...params })}`),
  lookupEmployees: (params: { q?: string; limit?: number; offset?: number } = {}) =>
    request<EmployeeLookupResponse>('GET', `/employees/lookup${qs({ ...params })}`),
  getEmployeeLookup: (id: string) =>
    request<EmployeeLookupRead>('GET', `/employees/lookup/${encodeURIComponent(id)}`),
  listEmployeeActivity: (params: ListEmployeeActivityParams = {}) =>
    request<EmployeeActivityListRead>('GET', `/employees/activity${qs({ ...params })}`),
  getEmployee: (id: string) => request<EmployeeRead>('GET', `/employees/${encodeURIComponent(id)}`),
  listAttendanceDay: (params: ListAttendanceDayParams, signal: AbortSignal) =>
    request<AttendanceDayPage>('GET', `/workforce/attendance/day${qs({ ...params })}`, undefined, signal),
  getAttendancePeriod: (params: AttendancePeriodParams) =>
    request<AttendancePeriodRegister>('GET', `/workforce/attendance/period${qs({ ...params })}`),
  fetchAttendancePeriodExport: (params: AttendancePeriodExportParams, fallbackName: string) =>
    fetchAttachment(`/workforce/attendance/period/export${qs({ ...params })}`, fallbackName),
  attendanceRegisterPdf: (body: { html: string; lang: 'ar' | 'en' }) => sheetPdf('/workforce/attendance/register/pdf', body),
  getCompanyStats: (params: CompanyStatsParams) =>
    request<CompanyStats>('GET', `/workforce/attendance/company-stats${qs({ ...params })}`),
  fetchCompanyStatsExport: (
    params: CompanyStatsParams & { language: 'ar' | 'en' },
    fallbackName: string,
  ) =>
    fetchAttachment(`/workforce/attendance/company-stats/export${qs({ ...params })}`, fallbackName),
  listAttendanceExceptions: (params: ListAttendanceExceptionsParams = {}) =>
    request<AttendanceExceptionPage>('GET', `/workforce/attendance/exceptions${qs({ ...params })}`),
  listAttendancePunches: (params: ListAttendancePunchesParams) =>
    request<AttendancePunchLogPage>('GET', `/workforce/attendance/punches${qs({ ...params })}`),
  getAttendanceCase: (caseId: number) =>
    requestVersioned<AttendanceCase>('GET', `/workforce/attendance/cases/${caseId}`),
  createAttendanceAdjustment: async (
    caseId: number,
    etag: string,
    payload: AttendanceAdjustmentWrite,
  ) =>
    requestVersioned<AttendanceAdjustmentCreated>(
      'POST',
      `/workforce/attendance/cases/${caseId}/adjustments`,
      payload,
      requireEtag(etag),
    ),
  revokeAttendanceAdjustment: async (
    caseId: number,
    adjustmentId: number,
    etag: string,
    payload: AdjustmentRevokeWrite,
  ) =>
    requestVersioned<AttendanceAdjustmentRevoked>(
      'POST',
      `/workforce/attendance/cases/${caseId}/adjustments/${adjustmentId}/revoke`,
      payload,
      requireEtag(etag),
    ),
  getEmployeeAttendance: (employeeId: string, params: EmployeeAttendanceParams & { include_print_context?: boolean }) =>
    request<EmployeeAttendanceRange>(
      'GET',
      `/workforce/employees/${encodeURIComponent(employeeId)}/attendance${qs({ ...params })}`,
    ),
  getOfficeHolidayCalendar: (year: number) =>
    requestVersioned<OfficeHolidayCalendarRead>('GET', `/workforce/office-holidays/${year}`),
  updateOfficeHolidayCalendar: async (year: number, etag: string, payload: OfficeHolidayCalendarWrite) =>
    requestVersioned<OfficeHolidayCalendarRead>(
      'PUT',
      `/workforce/office-holidays/${year}`,
      payload,
      requireEtag(etag),
    ),
  getWorkforceAccess: () => request<WorkforceAccess>('GET', '/workforce/access/me'),
  getUserWorkforceScopes: (userId: number) =>
    requestVersioned<WorkforceScopeReplace>('GET', `/workforce/access/users/${userId}/scopes`),
  replaceUserWorkforceScopes: (userId: number, etag: string, payload: WorkforceScopeReplace) =>
    requestVersioned<WorkforceScopeReplace>(
      'PUT',
      `/workforce/access/users/${userId}/scopes`,
      payload,
      requireEtag(etag),
    ),
  getWorkforceSnapshot: () =>
    request<WorkforceSnapshot>('GET', '/workforce/dashboard/snapshot'),
  getMyDocumentActivity: () =>
    request<MyDocumentActivity>('GET', '/documents/activity/me'),
  getWorkforceCoverage: (params: WorkforceCoverageParams) =>
    request<WorkforceCoveragePage>('GET', `/workforce/dashboard/coverage${qs({ ...params })}`),
  getEmployeeAttendanceHistory: (employeeId: string, params: EmployeeAttendanceParams & { detail?: boolean }) =>
    request<EmployeeAttendanceHistory>(
      'GET',
      `/workforce/employees/${encodeURIComponent(employeeId)}/attendance/history${qs({ ...params })}`,
    ),
  getEmployeeDetail: (id: string, signal?: AbortSignal) =>
    request<EmployeeDetailRead>('GET', `/employees/${encodeURIComponent(id)}/detail`, undefined, signal),
  /** Omit `from_date` for "from the start of the record". */
  getActivityStatement: (employeeId: string, params: { from_date?: string; to_date?: string }, signal?: AbortSignal) =>
    request<ActivityStatement>(
      'GET',
      `/employees/${encodeURIComponent(employeeId)}/statement/activity${qs({ ...params })}`,
      undefined,
      signal,
    ),
  createStatementPrint: (employeeId: string, payload: StatementPrintCreate) =>
    request<StatementPrint>('POST', `/employees/${encodeURIComponent(employeeId)}/statement/prints`, payload),
  getEmployeesCompleteness: () =>
    request<CompletenessSummaryOut>('GET', '/employees/completeness'),
  listEmployeeNationalities: () =>
    request<EmployeeNationality[]>('GET', '/employees/nationalities'),
  listEmployeeSuggestions: () =>
    request<EmployeeSuggestion[]>('GET', '/employees/suggestions'),
  createEmployee: (payload: EmployeeCreate) =>
    request<EmployeeRead>('POST', '/employees', payload),
  downloadEmployeeListTemplate: (): Promise<Blob> =>
    fetchAttachment('/employees/bulk/template', 'employee-list-template.xlsx').then((file) => file.blob),
  readEmployeeList: (text: string) =>
    request<EmployeeBulkRead>('POST', '/employees/bulk/read', { text }),
  uploadEmployeeList: (file: File) => {
    const form = new FormData()
    form.append('file', file)
    return multipart<EmployeeBulkRead>('/employees/bulk/upload', form)
  },
  checkEmployeeList: (rows: readonly EmployeeBulkRow[]) =>
    request<EmployeeBulkCheck>('POST', '/employees/bulk/check', { rows }),
  addEmployeeList: (rows: readonly EmployeeBulkRow[]) =>
    request<EmployeeBulkResult>('POST', '/employees/bulk', { rows }),
  updateEmployee: (id: string, payload: EmployeeUpdate) =>
    request<EmployeeRead>('PATCH', `/employees/${encodeURIComponent(id)}`, payload),
  getEmployeeIdChangePreview: (id: string, newId: string) =>
    request<EmployeeIdChangePreviewRead>(
      'GET',
      `/employees/${encodeURIComponent(id)}/id-change/preview${qs({ new_id: newId })}`,
    ),
  changeEmployeeId: (id: string, payload: EmployeeIdChangeRequest) =>
    request<EmployeeRead>('POST', `/employees/${encodeURIComponent(id)}/id-change`, payload),

  /** POST /employees/{id}/passport/extract — OCR-extract passport number from
   * the employee's passport vault scan. Never writes; caller must PATCH to save. */
  extractPassport: (employeeId: string) =>
    request<PassportSuggestion>('POST', `/employees/${encodeURIComponent(employeeId)}/passport/extract`),

  // --- duty locations & internal transfers ---
  transferDuty: (body: DutyTransferRequest) =>
    request<DutyTransferResult>('POST', '/duty/transfer', body),

  listOrgTree: () => request<OrgNodeRead[]>('GET', '/org-tree/'),
  setOrgSupervisor: (employeeId: string, body: OrgSupervisorUpdate) =>
    request<OrgNodeRead>('PATCH', `/org-tree/${encodeURIComponent(employeeId)}/supervisor`, body),

  // --- leaves (employee sub-resource, read-only) ---
  listEmployeeLeaves: (employeeId: string) =>
    request<LeaveRead[]>('GET', `/employees/${encodeURIComponent(employeeId)}/leaves`),
  // --- absences (employee sub-resource; record-only, no document) ---
  listEmployeeAbsences: (employeeId: string) =>
    request<AbsenceRead[]>('GET', `/employees/${encodeURIComponent(employeeId)}/absences`),
  listEmployeeAbsenceEpisodes: (employeeId: string, signal?: AbortSignal) =>
    request<AbsenceRecordRead>(
      'GET',
      `/employees/${encodeURIComponent(employeeId)}/absences/episodes`,
      undefined,
      signal,
    ),
  createEmployeeAbsences: (employeeId: string, body: AbsenceCreate) =>
    request<AbsenceCreateResult>(
      'POST',
      `/employees/${encodeURIComponent(employeeId)}/absences`,
      body,
    ),
  deleteEmployeeAbsenceRange: (employeeId: string, startDate: string, endDate: string) =>
    request<void>(
      'DELETE',
      `/employees/${encodeURIComponent(employeeId)}/absences?start_date=${startDate}&end_date=${endDate}`,
    ),
  updateEmployeeAbsenceEpisode: (employeeId: string, body: AbsenceEpisodeUpdate) =>
    request<AbsenceCreateResult>(
      'PUT',
      `/employees/${encodeURIComponent(employeeId)}/absences/episodes`,
      body,
    ),
  listAbsenceRegister: (signal?: AbortSignal) =>
    request<AbsenceRegisterRead>('GET', '/absences/episodes', undefined, signal),

  // --- leaves (Phase 06 — standalone collection) ---
  listLeaves: (params: {
    employee_id?: string
    q?: string
    status?: LeaveStatus
    leave_type?: string
    from_date?: string
    to_date?: string
    on_date?: string
    end_from?: string
    end_to?: string
    include_deleted?: boolean
    include_report_papers?: boolean
    limit?: number
    offset?: number
  } = {}, signal?: AbortSignal) => request<LeaveListResponse>('GET', `/leaves${qs({ ...params })}`, undefined, signal),
  getLeaveAwaitingReturnCount: () =>
    request<LeaveAwaitingReturnCount>('GET', '/leaves/awaiting-return/count'),
  getLeave: (id: number) => request<LeaveRead>('GET', `/leaves/${id}`),
  updateLeave: (id: number, body: LeaveUpdate) =>
    request<LeaveRead>('PATCH', `/leaves/${id}`, body),
  amendLeave: (id: number, body: LeaveAmend) =>
    request<LeaveRead>('POST', `/leaves/${id}/amend`, body),
  deleteLeave: (id: number) => request<void>('DELETE', `/leaves/${id}`),
  sendLeaveReport: (body: LeaveReportSendRequest) =>
    request<LeaveReportSendResult>('POST', '/leaves/report/send', body),
  /** The printable report sheet printed to PDF by the server's browser,
   *  base64 over the wire (IDM-safe). */
  leaveReportPdf: (body: LeaveReportPdfRequest): Promise<Blob> => sheetPdf('/leaves/report/pdf', body),

  // --- security permits (greenfield 2026-07) ---
  listPermits: (params: {
    state?: string
    zone?: PermitZone
    company?: string
    q?: string
    letter?: PermitLetterFilter
    sort?: 'newest' | 'expiry'
    include_deleted?: boolean
    limit?: number
    offset?: number
  } = {}) => request<PermitListResponse>('GET', `/permits${qs({ ...params })}`),
  permitsSummary: (zone?: PermitZone) => request<PermitSummary>('GET', `/permits/summary${qs({ zone })}`),
  /** Full permit records (people + vehicles) for the detailed print — one request. */
  listPermitsDetailed: (
    params: {
      state?: string
      zone?: PermitZone
      company?: string
      q?: string
      letter?: PermitLetterFilter
      sort?: 'newest' | 'expiry'
      ids?: string
    } = {},
  ) => request<PermitRead[]>('GET', `/permits/detailed${qs({ ...params })}`),
  getPermit: (id: number) => request<PermitRead>('GET', `/permits/${id}`),
  createPermit: (body: PermitCreate) => request<PermitRead>('POST', '/permits', body),
  updatePermit: (id: number, body: PermitUpdate) =>
    request<PermitUpdated>('PATCH', `/permits/${id}`, body),
  /** How a letter edited in Word differs from the permit; all empty when it does not. */
  getPermitLetterChanges: (id: number) =>
    request<PermitLetterChanges>('GET', `/permits/${id}/letter-changes`),
  /** Take the letter's people and vehicles. The letter and its approval stay as they are. */
  applyPermitLetterChanges: (id: number, token: string) =>
    request<PermitRead>('POST', `/permits/${id}/letter-changes${qs({ token })}`),
  /** Wording already used on permits, offered while typing. */
  permitSuggestions: () => request<PermitSuggestions>('GET', '/permits/suggestions'),
  renewPermit: (id: number, body: PermitRenew) =>
    request<PermitRead>('POST', `/permits/${id}/renew`, body),
  revokePermit: (id: number, body: { reason?: string; include_renewal?: boolean }) =>
    request<PermitRead>('POST', `/permits/${id}/revoke`, body),
  /** POST /permits/{id}/submit-approval — send the 1/5 letter into the approval chain. */
  submitPermitApproval: (id: number, managerId: number) =>
    request<PermitRead>('POST', `/permits/${id}/submit-approval`, { manager_id: managerId }),
  deletePermit: (id: number) => request<void>('DELETE', `/permits/${id}`),
  /** Add people with one new letter version, so the letter is approved again once. */
  addPermitPeople: (id: number, people: PermitPersonCreate[]) =>
    request<PermitRead>('POST', `/permits/${id}/people/batch`, { people }),
  removePermitPerson: (id: number, personId: number) =>
    request<PermitRead>('DELETE', `/permits/${id}/people/${personId}`),
  addPermitVehicle: (id: number, body: PermitVehicleCreate) =>
    request<PermitRead>('POST', `/permits/${id}/vehicles`, body),
  removePermitVehicle: (id: number, vehicleId: number) =>
    request<PermitRead>('DELETE', `/permits/${id}/vehicles/${vehicleId}`),
  /** Partial-update a vehicle already on the permit (e.g. back-fill its emirate). */
  updatePermitVehicle: (id: number, vehicleId: number, body: Partial<PermitVehicleCreate>) =>
    request<PermitRead>('PATCH', `/permits/${id}/vehicles/${vehicleId}`, body),
  /** Upload (or replace) the scanned paper permit. */
  uploadPermitDocument: (id: number, file: File, seen_at?: string) => {
    const form = new FormData()
    form.append('file', file)
    return multipart<PermitRead>(`/permits/${id}/document${qs({ seen_at })}`, form)
  },
  removePermitDocument: (id: number) =>
    request<PermitRead>('DELETE', `/permits/${id}/document`),
  /** Fetch any permit attachment IDM-safely (base64 → Blob) for inline preview. */
  fetchPermitDocumentBlob: (id: number): Promise<Blob> =>
    fetchPermitBlob(`/permits/${id}/document`),

  // --- item permits (إدخال مواد) ---
  listItemPermits: (params: { q?: string; zone?: ItemPermitZone; limit?: number; offset?: number } = {}) =>
    request<ItemPermitListResponse>('GET', `/item-permits${qs({ ...params })}`),
  itemPermitsSummary: (zone?: ItemPermitZone) =>
    request<ItemPermitSummary>('GET', `/item-permits/summary${qs({ zone })}`),
  getItemPermit: (id: number) => request<ItemPermitRead>('GET', `/item-permits/${id}`),
  createItemPermit: (body: ItemPermitCreate) =>
    request<ItemPermitRead>('POST', '/item-permits', body),
  updateItemPermit: (id: number, body: ItemPermitUpdate) =>
    request<ItemPermitRead>('PATCH', `/item-permits/${id}`, body),
  submitItemPermitApproval: (id: number, managerId: number) =>
    request<ItemPermitRead>('POST', `/item-permits/${id}/submit-approval`, { manager_id: managerId }),
  deleteItemPermit: (id: number) => request<void>('DELETE', `/item-permits/${id}`),

  // Per-person UAE ID scan.
  /** `fill` off: attach only, because the caller has read the scan and shown what it says. */
  uploadPersonDocument: (id: number, personId: number, file: File, fill = true, seen_at?: string) => {
    const form = new FormData()
    form.append('file', file)
    return multipart<PermitRead>(`/permits/${id}/people/${personId}/document${qs({ fill, seen_at })}`, form)
  },
  fetchPersonDocumentBlob: (id: number, personId: number): Promise<Blob> =>
    fetchPermitBlob(`/permits/${id}/people/${personId}/document`),

  // Per-vehicle licence (mulkiya) scan.
  uploadVehicleDocument: (id: number, vehicleId: number, file: File, fill = true, seen_at?: string) => {
    const form = new FormData()
    form.append('file', file)
    return multipart<PermitRead>(`/permits/${id}/vehicles/${vehicleId}/document${qs({ fill, seen_at })}`, form)
  },
  fetchVehicleDocumentBlob: (id: number, vehicleId: number): Promise<Blob> =>
    fetchPermitBlob(`/permits/${id}/vehicles/${vehicleId}/document`),

  /** OCR-extract vehicle registration (mulkiya) fields from an image file. */
  scanVehicleLicence: (file: File): Promise<VehicleLicenceScan> => {
    const form = new FormData()
    form.append('file', file)
    return multipart<VehicleLicenceScan>('/permits/scan-vehicle-licence', form)
  },
  /** OCR-extract person fields from a UAE Emirates ID image. */
  scanEmiratesId: (file: File): Promise<PersonIdScan> => {
    const form = new FormData()
    form.append('file', file)
    return multipart<PersonIdScan>('/permits/scan-emirates-id', form)
  },

  // --- fleet vehicles ---
  vehiclesSummary: () => request<VehiclesSummary>('GET', '/vehicles/summary'),
  setVehicleNotifyDays: (days: number) =>
    request<VehiclesSummary>('PUT', '/vehicles/notify-days', { days }),
  setVehicleMaintenanceContractor: (maintenanceContractorId: number | null) =>
    request<VehiclesSummary>('PUT', '/vehicles/maintenance-contractor', {
      maintenance_contractor_id: maintenanceContractorId,
    }),
  listVehicleSites: () => request<VehicleSiteRead[]>('GET', '/vehicles/sites'),
  /** GET /vehicles/employees — G number and names only, for the vehicle dialogs. */
  searchVehicleEmployees: (params: { q?: string; limit?: number } = {}) =>
    request<VehicleEmployeeSearch>('GET', `/vehicles/employees${qs({ ...params })}`),
  getVehicleEmployee: (id: string) =>
    request<VehicleEmployeeItem>('GET', `/vehicles/employees/${encodeURIComponent(id)}`),
  createVehicleSite: (body: VehicleSiteCreate) =>
    request<VehicleSiteRead>('POST', '/vehicles/sites', body),
  updateVehicleSite: (siteId: number, body: VehicleSiteUpdate) =>
    request<VehicleSiteRead>('PATCH', `/vehicles/sites/${siteId}`, body),
  listVehicles: (
    params: {
      q?: string
      site_id?: number
      expiry?: 'all' | 'attention' | 'valid' | 'due' | 'expired'
      state?: 'active' | 'archived'
    } = {},
  ) => request<VehicleListItem[]>('GET', `/vehicles${qs({ ...params })}`),
  createVehicle: (body: VehicleCreate) => request<VehicleRead>('POST', '/vehicles', body),
  getVehicle: (id: number) => request<VehicleRead>('GET', `/vehicles/${id}`),
  updateVehicle: (id: number, body: VehicleUpdate) =>
    request<VehicleRead>('PATCH', `/vehicles/${id}`, body),
  listVehiclePhotos: () => request<VehiclePhotoRead[]>('GET', '/vehicles/photo-library'),
  uploadVehiclePhoto: (
    file: File,
    labels: { label_ar: string; label_en: string },
  ): Promise<VehiclePhotoRead> => {
    const form = new FormData()
    form.append('file', file)
    form.append('label_ar', labels.label_ar)
    form.append('label_en', labels.label_en)
    return multipart<VehiclePhotoRead>('/vehicles/photo-library', form)
  },
  promoteVehiclePhoto: (vehicleId: number, fileId: number) =>
    request<VehiclePhotoRead>(
      'POST',
      `/vehicles/${vehicleId}/files/${fileId}/photo-asset`,
    ),
  archiveVehicle: (id: number) => request<VehicleRead>('POST', `/vehicles/${id}/archive`),
  restoreVehicle: (id: number) => request<VehicleRead>('POST', `/vehicles/${id}/restore`),
  /** OCR-extract vehicle profile fields from a licence image/PDF, reviewed before applying. */
  scanVehicleProfile: (file: File): Promise<VehicleProfileScan> => {
    const form = new FormData()
    form.append('file', file)
    return multipart<VehicleProfileScan>('/vehicles/scan-licence', form)
  },
  downloadVehicleImportTemplate: (): Promise<Blob> =>
    fetchAttachment('/vehicles/imports/template', 'vehicle-import-template.xlsx').then(
      (file) => file.blob,
    ),
  inspectVehicleImport: (file: File): Promise<VehicleImportInspection> => {
    const form = new FormData()
    form.append('file', file)
    return multipart<VehicleImportInspection>('/vehicles/imports/inspect', form)
  },
  previewVehicleImport: (
    token: string,
    body: VehicleImportPreviewRequest,
  ): Promise<VehicleImportPreview> =>
    request<VehicleImportPreview>(
      'POST',
      `/vehicles/imports/${encodeURIComponent(token)}/preview`,
      body,
    ),
  vehicleImportImageUrl: (token: string, imageId: string): string =>
    `${BASE}/vehicles/imports/${encodeURIComponent(token)}/images/${encodeURIComponent(imageId)}`,
  scanVehicleImportImage: (
    token: string,
    imageId: string,
  ): Promise<VehicleProfileScan> =>
    request<VehicleProfileScan>(
      'POST',
      `/vehicles/imports/${encodeURIComponent(token)}/images/${encodeURIComponent(imageId)}/scan`,
    ),
  confirmVehicleImport: (
    token: string,
    body: VehicleImportConfirmRequest,
  ): Promise<VehicleImportResult> =>
    request<VehicleImportResult>(
      'POST',
      `/vehicles/imports/${encodeURIComponent(token)}/confirm`,
      body,
    ),
  renewVehicleLicense: (id: number, body: LicenseRenewCreate) =>
    request<VehicleRead>('POST', `/vehicles/${id}/renew`, body),
  uploadVehicleFile: (
    id: number,
    kind: VehicleFileRead['kind'],
    file: File,
    options: {
      label_ar?: string
      label_en?: string
      expiry_date?: string | null
      no_expiry?: boolean
      replaces_file_id?: number | null
    } = {},
  ) => {
    const form = new FormData()
    form.append('file', file)
    form.append('kind', kind)
    if (options.label_ar !== undefined) form.append('label_ar', options.label_ar)
    if (options.label_en !== undefined) form.append('label_en', options.label_en)
    if (options.expiry_date != null) form.append('expiry_date', options.expiry_date)
    if (options.no_expiry !== undefined) form.append('no_expiry', String(options.no_expiry))
    if (options.replaces_file_id != null) {
      form.append('replaces_file_id', String(options.replaces_file_id))
    }
    return multipart<VehicleFileRead>(`/vehicles/${id}/files`, form)
  },
  updateVehicleCertificate: (id: number, fileId: number, body: Partial<VehicleCertificateUpdate>) =>
    request<VehicleFileRead>('PATCH', `/vehicles/${id}/files/${fileId}/certificate`, body),
  deleteVehicleFile: (id: number, fileId: number) =>
    request<void>('DELETE', `/vehicles/${id}/files/${fileId}`),
  vehicleFileUrl: (id: number, fileId: number) =>
    `${BASE}/vehicles/${id}/files/${fileId}`,
  addVehicleFine: (id: number, body: VehicleFineCreate) =>
    request<VehicleFineRead>('POST', `/vehicles/${id}/fines`, body),
  updateVehicleFine: (id: number, fineId: number, body: VehicleFineUpdate, ifMatch: string) =>
    requestWithIfMatch<VehicleRead>('PATCH', `/vehicles/${id}/fines/${fineId}`, ifMatch, body),
  deleteVehicleFine: (id: number, fineId: number, ifMatch: string) =>
    requestWithIfMatch<VehicleRead>('DELETE', `/vehicles/${id}/fines/${fineId}`, ifMatch),
  recordVehicleFinePayment: (id: number, fineId: number, ifMatch: string, file?: File | null) => {
    const form = new FormData()
    if (file) form.append('file', file)
    return multipartWithIfMatch<VehicleFineRead>(
      `/vehicles/${id}/fines/${fineId}/payment`,
      form,
      ifMatch,
    )
  },
  attachVehicleFineReceipt: (id: number, fineId: number, ifMatch: string, file: File) => {
    const form = new FormData()
    form.append('file', file)
    return multipartWithIfMatch<VehicleFineRead>(
      `/vehicles/${id}/fines/${fineId}/receipt`,
      form,
      ifMatch,
      'PUT',
    )
  },
  archiveVehicleFines: (fines: VehicleFinePaymentRecord[]) =>
    request<VehicleFineBatchResult>('POST', '/vehicles/fines/archive', { fines }),
  restoreVehicleFines: (fines: VehicleFinePaymentRecord[]) =>
    request<VehicleFineBatchResult>('POST', '/vehicles/fines/restore', { fines }),
  generateFinesLetter: (id: number, body: FinesLetterRequest) =>
    request<LetterResult>('POST', `/vehicles/${id}/fines/letter`, body),
  listVehicleFines: (
    params: { site_id?: number; date_from?: string; date_to?: string } = {},
  ) => request<VehicleFineRead[]>('GET', `/vehicles/fines${qs({ ...params })}`),
  evgPreview: (body: { traffic_codes?: string[] | null }) =>
    request<EvgPreviewJobCreated>('POST', '/vehicles/fines/evg/preview', body),
  evgPreviewJob: (jobId: string) =>
    request<EvgPreviewJobStatus>('GET', `/vehicles/fines/evg/preview/${jobId}`),
  evgConfirm: (body: EvgConfirmRequest) =>
    request<EvgConfirmResult>('POST', '/vehicles/fines/evg/confirm', body),
  listVehicleAccidents: () =>
    request<VehicleAccidentRead[]>('GET', '/vehicles/accidents'),
  createVehicleAccident: (body: VehicleAccidentCreate) =>
    request<VehicleAccidentRead>('POST', '/vehicles/accidents', body),
  setAccidentStatus: (
    vehicleId: number,
    accidentId: number,
    status: VehicleAccidentRead['status'],
  ) =>
    request<VehicleAccidentRead>(
      'PATCH',
      `/vehicles/${vehicleId}/accidents/${accidentId}`,
      { status },
    ),
  setAccidentInsurance: (
    vehicleId: number,
    accidentId: number,
    body: VehicleAccidentInsurance,
  ) =>
    request<VehicleAccidentRead>(
      'PUT',
      `/vehicles/${vehicleId}/accidents/${accidentId}/insurance`,
      body,
    ),
  deleteVehicleAccident: (vehicleId: number, accidentId: number) =>
    request<void>('DELETE', `/vehicles/${vehicleId}/accidents/${accidentId}`),
  /** `arabic` carries the Arabic wording a report written in English lacks;
   *  the server stores it on the report and files the letter. */
  generateAccidentLetter: (
    vehicleId: number,
    accidentId: number,
    arabic: AccidentLetterRequest = {},
  ) =>
    request<LetterResult>(
      'POST',
      `/vehicles/${vehicleId}/accidents/${accidentId}/letter`,
      arabic,
    ),
  getVehicleOdometer: (month: string) =>
    request<OdometerMonthRead>('GET', `/vehicles/odometer${qs({ month })}`),
  saveVehicleOdometer: (vehicleId: number, month: string, body: OdometerUpsert) =>
    request<OdometerRowRead>('PUT', `/vehicles/${vehicleId}/odometer/${month}`, body),
  generateOdometerForm: (body: OdometerFormRequest) =>
    request<LetterResult>('POST', '/vehicles/odometer/form', body),
  listVehicleMaintenanceRequests: (vehicleId: number) =>
    request<VehicleMaintenanceRequestRead[]>('GET', `/vehicles/${vehicleId}/maintenance-requests`),
  createVehicleMaintenanceRequest: (vehicleId: number, body: VehicleMaintenanceRequestCreate) =>
    request<VehicleMaintenanceRequestResult>('POST', `/vehicles/${vehicleId}/maintenance-requests`, body),
  listVehicleMaintenance: (month?: string) =>
    request<VehicleMaintenanceRead[]>('GET', `/vehicles/maintenance${qs({ month })}`),
  createVehicleMaintenance: (body: VehicleMaintenanceCreate) =>
    request<VehicleMaintenanceRead>('POST', '/vehicles/maintenance', body),
  deleteVehicleMaintenance: (vehicleId: number, maintenanceId: number) =>
    request<void>('DELETE', `/vehicles/${vehicleId}/maintenance/${maintenanceId}`),
  listVehicleMovements: (
    params: { status?: 'all' | 'out' | 'returned'; vehicle_id?: number; q?: string } = {},
  ) => request<VehicleMovementRead[]>('GET', `/vehicles/movements${qs({ ...params })}`),
  getVehicleMovement: (movementId: number) =>
    request<VehicleMovementRead>('GET', `/vehicles/movements/${movementId}`),
  listSingleVehicleMovements: (vehicleId: number) =>
    request<VehicleMovementRead[]>('GET', `/vehicles/${vehicleId}/movements`),
  checkoutVehicle: (body: VehicleMovementCheckOutCreate) =>
    request<VehicleMovementRead>('POST', '/vehicles/movements/checkout', body),
  returnVehicleMovement: (movementId: number, body: VehicleMovementReturnCreate) =>
    request<VehicleMovementRead>('POST', `/vehicles/movements/${movementId}/return`, body),
  uploadVehicleMovementPhoto: (
    movementId: number,
    file: File,
    options: { label_ar?: string; label_en?: string } = {},
  ) => {
    const form = new FormData()
    form.append('file', file)
    if (options.label_ar !== undefined) form.append('label_ar', options.label_ar)
    if (options.label_en !== undefined) form.append('label_en', options.label_en)
    return multipart<VehicleFileRead>(`/vehicles/movements/${movementId}/photos`, form)
  },
  // --- assets: store ---
  listStoreCategories: () => request<StoreCategoryRead[]>('GET', '/store/categories'),
  createStoreCategory: (body: StoreCategoryCreate) =>
    request<StoreCategoryRead>('POST', '/store/categories', body),
  updateStoreCategory: (id: number, body: StoreCategoryUpdate) =>
    request<StoreCategoryRead>('PATCH', `/store/categories/${id}`, body),
  listStoreItems: (includeArchived = false) =>
    request<StoreItemRead[]>(
      'GET',
      `/store/items${qs({ include_archived: includeArchived ? true : undefined })}`,
    ),
  listStorePickerItems: () => request<StorePickerItem[]>('GET', '/store/items/picker'),
  createStoreItem: (body: StoreItemCreate) => request<StoreItemRead>('POST', '/store/items', body),
  updateStoreItem: (id: number, body: StoreItemUpdate, ifMatch: string) =>
    requestWithIfMatch<StoreItemRead>('PATCH', `/store/items/${id}`, ifMatch, body),
  archiveStoreItem: (id: number) => request<StoreItemRead>('POST', `/store/items/${id}/archive`),
  restoreStoreItem: (id: number) => request<StoreItemRead>('POST', `/store/items/${id}/restore`),
  listStoreBatches: (itemId?: number) =>
    request<StoreBatchRead[]>('GET', `/store/batches${qs({ item_id: itemId })}`),
  listStoreDeliveries: () => request<StoreDeliveryRead[]>('GET', '/store/deliveries'),
  getStoreDelivery: (id: number) => request<StoreDeliveryRead>('GET', `/store/deliveries/${id}`),
  createStoreDelivery: (body: StoreDeliveryCreate) =>
    request<StoreDeliveryRead>('POST', '/store/deliveries', body),
  deleteStoreDelivery: (id: number) => request<void>('DELETE', `/store/deliveries/${id}`),
  scanStoreDelivery: (file: File, signal?: AbortSignal): Promise<StoreDeliveryScan> => {
    const form = new FormData()
    form.append('file', file)
    return multipart<StoreDeliveryScan>('/store/deliveries/scan', form, 'POST', signal)
  },
  uploadStoreDeliveryNote: (id: number, file: File) => {
    const form = new FormData()
    form.append('file', file)
    return multipart<StoreDeliveryRead>(`/store/deliveries/${id}/note-file`, form, 'PUT')
  },
  deleteStoreDeliveryNote: (id: number) =>
    request<StoreDeliveryRead>('DELETE', `/store/deliveries/${id}/note-file`),
  storeDeliveryNoteUrl: (id: number) => `${BASE}/store/deliveries/${id}/note-file`,
  listStoreCounts: () => request<StoreCountRead[]>('GET', '/store/counts'),
  getStoreCount: (id: number) => request<StoreCountRead>('GET', `/store/counts/${id}`),
  getStoreCountExpected: (countedOn: string) =>
    request<StoreExpectedBatch[]>('GET', `/store/counts/expected${qs({ counted_on: countedOn })}`),
  createStoreCount: (body: StoreCountWrite) =>
    request<StoreCountRead>('POST', '/store/counts', body),
  updateStoreCount: (id: number, body: StoreCountWrite) =>
    request<StoreCountRead>('PUT', `/store/counts/${id}`, body),
  listStoreDisposals: () => request<StoreDisposalRead[]>('GET', '/store/disposals'),
  createStoreDisposal: (body: StoreDisposalCreate) =>
    request<StoreDisposalRead>('POST', '/store/disposals', body),
  deleteStoreDisposal: (id: number) => request<void>('DELETE', `/store/disposals/${id}`),
  listStoreHandovers: () => request<StoreHandoverRead[]>('GET', '/store/handovers'),
  createStoreHandover: (body: StoreHandoverCreate) =>
    request<StoreHandoverRead>('POST', '/store/handovers', body),
  getStoreHandover: (id: number) => request<StoreHandoverRead>('GET', `/store/handovers/${id}`),
  deleteStoreHandover: (id: number) => request<void>('DELETE', `/store/handovers/${id}`),
  listStoreHandoverTakers: () => request<string[]>('GET', '/store/handovers/takers'),
  listStoreMovements: (params: { kind?: StoreMovementKind; q?: string; from?: string; to?: string; item_id?: number; limit?: number } = {}) =>
    request<StoreMovementRead[]>('GET', `/store/movements${qs(params)}`),
  getStoreDashboard: () => request<StoreDashboard>('GET', '/store/dashboard'),
  // --- assets: uniform ---
  listUniformItems: (includeArchived = false) =>
    request<UniformItemRead[]>('GET', `/uniform/items${qs({ include_archived: includeArchived })}`),
  createUniformItem: (body: UniformItemCreate) =>
    request<UniformItemRead>('POST', '/uniform/items', body),
  updateUniformItem: (id: number, body: UniformItemUpdate, ifMatch: string) =>
    requestWithIfMatch<UniformItemRead>('PATCH', `/uniform/items/${id}`, ifMatch, body),
  archiveUniformItem: (id: number) =>
    request<UniformItemRead>('POST', `/uniform/items/${id}/archive`),
  deleteUniformItem: (id: number) => request<void>('DELETE', `/uniform/items/${id}`),
  addUniformSize: (itemId: number, body: UniformSizeCreate) =>
    request<UniformSizeRead>('POST', `/uniform/items/${itemId}/sizes`, body),
  updateUniformSize: (id: number, body: UniformSizeUpdate) =>
    request<UniformSizeRead>('PATCH', `/uniform/sizes/${id}`, body),
  removeUniformSize: (id: number) => request<void>('DELETE', `/uniform/sizes/${id}`),
  listUniformReceipts: () => request<UniformReceiptRead[]>('GET', '/uniform/receipts'),
  createUniformReceipt: (body: UniformReceiptCreate) =>
    request<UniformReceiptRead>('POST', '/uniform/receipts', body),
  listUniformIssues: (employeeId?: string) =>
    request<UniformIssueRead[]>('GET', `/uniform/issues${qs({ employee_id: employeeId })}`),
  createUniformIssue: (body: UniformIssueCreate) =>
    request<UniformIssueRead>('POST', '/uniform/issues', body),
  listUniformReturns: (employeeId?: string) =>
    request<UniformReturnRead[]>('GET', `/uniform/returns${qs({ employee_id: employeeId })}`),
  createUniformReturn: (body: UniformReturnCreate) =>
    request<UniformReturnRead>('POST', '/uniform/returns', body),
  listUniformAdjustments: () => request<UniformAdjustmentRead[]>('GET', '/uniform/adjustments'),
  createUniformAdjustments: (body: UniformAdjustmentCreate) =>
    request<UniformAdjustmentRead[]>('POST', '/uniform/adjustments', body),
  voidUniformReceipt: (id: number, body: UniformVoid) =>
    request<UniformReceiptRead>('POST', `/uniform/receipts/${id}/void`, body),
  voidUniformIssue: (id: number, body: UniformVoid) =>
    request<UniformIssueRead>('POST', `/uniform/issues/${id}/void`, body),
  voidUniformReturn: (id: number, body: UniformVoid) =>
    request<UniformReturnRead>('POST', `/uniform/returns/${id}/void`, body),
  voidUniformAdjustment: (id: number, body: UniformVoid) =>
    request<UniformAdjustmentRead>('POST', `/uniform/adjustments/${id}/void`, body),
  listUniformRecipients: (q = '') =>
    request<UniformRecipient[]>('GET', `/uniform/recipients${qs({ q })}`),
  getUniformEmployee: (employeeId: string) =>
    request<UniformEmployeeRead>('GET', `/uniform/employees/${encodeURIComponent(employeeId)}`),
  getUniformSummary: () => request<UniformSummary>('GET', '/uniform/summary'),

  // --- assets: armory ---
  listArmorySafes: () => request<ArmorySafeRead[]>('GET', '/armory/safes'),
  createArmorySafe: (body: ArmorySafeWrite) => request<ArmorySafeRead>('POST', '/armory/safes', body),
  updateArmorySafe: (safeId: number, body: ArmorySafeUpdate) =>
    request<ArmorySafeRead>('PUT', `/armory/safes/${safeId}`, body),
  listArmoryItems: (params: ArmoryItemFilters = {}) =>
    request<ArmoryItemRead[]>('GET', `/armory/items${qs({ ...params })}`),
  createArmoryItem: (body: ArmoryItemCreate) =>
    request<ArmoryItemDetailRead>('POST', '/armory/items', body),
  updateArmoryItem: (itemId: number, body: ArmoryItemUpdate) =>
    request<ArmoryItemDetailRead>('PUT', `/armory/items/${itemId}`, body),
  getArmoryItem: (itemId: number, safeId?: number) =>
    request<ArmoryItemDetailRead>('GET', `/armory/items/${itemId}${qs({ safe_id: safeId })}`),
  registerArmorySerials: (itemId: number, body: ArmorySerialRegistrationCreate) =>
    request<ArmoryItemDetailRead>('POST', `/armory/items/${itemId}/serials`, body),
  moveArmorySerial: (serialId: number, body: ArmorySerialMovementCreate) =>
    request<ArmorySerialRead>('POST', `/armory/serials/${serialId}/movements`, body),
  createArmoryReceipt: (body: ArmoryReceiptCreate) =>
    request<ArmoryPaperRead>('POST', '/armory/receipts', body),
  createArmoryHanding: (body: ArmoryHandingCreate) =>
    request<ArmoryPaperRead>('POST', '/armory/handings', body),
  createArmoryReturn: (handingId: number, body: ArmoryReturnCreate) =>
    request<ArmoryPaperRead>('POST', `/armory/handings/${handingId}/returns`, body),
  listArmoryPapers: (params: ArmoryPaperFilters = {}) =>
    request<ArmoryPaperPage>('GET', `/armory/papers${qs({ ...params })}`),
  getArmoryPaper: (paperId: number) => request<ArmoryPaperRead>('GET', `/armory/papers/${paperId}`),
  cancelArmoryPaper: (paperId: number, reason: string) =>
    request<ArmoryPaperRead>('POST', `/armory/papers/${paperId}/cancel`, { reason }),
  /** `seen`: upload time of the scan this one replaces, `null` for a first scan. */
  uploadArmoryPaperFile: (paperId: number, file: File, seen: string | null) => {
    const form = new FormData()
    form.append('file', file)
    return multipart<ArmoryPaperRead>(`/armory/papers/${paperId}/file${qs({ seen: seen ?? undefined })}`, form, 'PUT')
  },
  // Keeps the server error code, so a missing scan is named as such.
  getArmoryPaperFile: async (paperId: number) =>
    base64ToBlob(await (await fetchAttachmentResponse(`/armory/papers/${paperId}/file?encoding=base64`)).text()),
  listArmoryPeople: (params: ArmoryPeopleFilters) =>
    request<ArmoryPersonCandidateRead[]>('GET', `/armory/people${qs({ ...params })}`),
  listArmoryGuards: (params: ArmoryGuardFilters = {}) =>
    request<ArmoryGuardPage>('GET', `/armory/guards${qs({ ...params })}`),
  getArmoryGuard: (employeeId: string) =>
    requestVersioned<ArmoryGuardRead>('GET', `/armory/guards/${encodeURIComponent(employeeId)}`),
  saveArmoryQualification: (employeeId: string, body: ArmoryQualificationUpsert, etag: string) =>
    requestVersioned<ArmoryGuardRead>(
      'PUT',
      `/armory/guards/${encodeURIComponent(employeeId)}`,
      body,
      requireEtag(etag),
    ),
  uploadLeaveCertificate: (id: number, file: File) => {
    const form = new FormData()
    form.append('file', file)
    return multipart<LeaveRead>(`/leaves/${id}/certificate`, form)
  },

  fileLeaveReturn: (id: number, body: LeaveReturnBody) =>
    request<LeaveRead>('POST', `/leaves/${id}/return`, body),

  leaveCertificateUrl: (id: number) => `${BASE}/leaves/${id}/certificate`,

  getLeaveBalance: (employeeId: string, asOf?: string) =>
    request<LeaveBalanceRead>(
      'GET',
      `/employees/${encodeURIComponent(employeeId)}/leave-balance${qs({ as_of: asOf })}`,
    ),

  // --- violations ---
  listViolations: (employeeId: string) =>
    request<ViolationRead[]>('GET', `/employees/${encodeURIComponent(employeeId)}/violations`),
  createViolation: (employeeId: string, payload: ViolationCreate) =>
    request<ViolationRead>(
      'POST',
      `/employees/${encodeURIComponent(employeeId)}/violations`,
      payload,
    ),
  updateViolation: (violationId: number, payload: ViolationUpdate) =>
    request<ViolationRead>('PATCH', `/violations/${violationId}`, payload),
  deleteViolation: (violationId: number) =>
    request<void>('DELETE', `/violations/${violationId}`),

  // --- vault ---
  getVault: (employeeId: string) =>
    request<VaultTree>('GET', `/employees/${encodeURIComponent(employeeId)}/vault`),
  uploadVaultFile: (
    employeeId: string,
    kind: VaultKind,
    file: File,
    documentName?: string,
  ) => {
    const form = new FormData()
    form.append('kind', kind)
    form.append('file', file)
    if (documentName !== undefined) {
      form.append('document_name', documentName)
    }
    return multipart<VaultEntry>(`/employees/${encodeURIComponent(employeeId)}/vault/upload`, form)
  },
  renameProfilePdf: (employeeId: string, filename: string, documentName: string) =>
    request<void>(
      'PATCH',
      `/employees/${encodeURIComponent(employeeId)}/vault/profile_pdfs/${encodeURIComponent(filename)}`,
      { document_name: documentName },
    ),
  deleteVaultFile: (employeeId: string, kind: VaultKind, filename: string) =>
    request<void>(
      'DELETE',
      `/employees/${encodeURIComponent(employeeId)}/vault/${kind}/${encodeURIComponent(filename)}`,
    ),
  vaultPreviewUrl: (employeeId: string, kind: VaultKind, filename: string) =>
    `${BASE}/employees/${encodeURIComponent(employeeId)}/vault/${kind}/${encodeURIComponent(filename)}/preview`,
  vaultDownloadUrl: (employeeId: string, kind: VaultKind, filename: string) =>
    `${BASE}/employees/${encodeURIComponent(employeeId)}/vault/${kind}/${encodeURIComponent(filename)}/download`,
  vaultBase64Url: (employeeId: string, kind: VaultKind, filename: string) =>
    `${BASE}/employees/${encodeURIComponent(employeeId)}/vault/${kind}/${encodeURIComponent(filename)}/download?encoding=base64`,

  // --- signature ---
  uploadSignature: (employeeId: string, png: Blob) => {
    const form = new FormData()
    form.append('file', png, 'signature.png')
    return multipart<{ path: string; filename: string }>(
      `/employees/${encodeURIComponent(employeeId)}/signature`,
      form,
    )
  },

  /** Saved signature for a specific employee as a PNG data URL (+ mtime).
   *  Returns null when none is on file (404). Mirrors getSavedSignature's
   *  base64 IDM workaround. */
  getEmployeeSignature: async (
    employeeId: string,
  ): Promise<{ dataUrl: string; updatedAt: string | null } | null> => {
    const res = await fetch(
      `${BASE}/employees/${encodeURIComponent(employeeId)}/signature?encoding=base64`,
      { method: 'GET', cache: 'no-store', credentials: 'same-origin' },
    )
    if (res.status === 404) return null
    if (!res.ok) {
      throw new ApiError(
        res.status,
        `HTTP_${res.status}`,
        res.statusText || 'Failed to load signature',
      )
    }
    const b64 = (await res.text()).trim()
    if (!b64) return null
    return {
      dataUrl: `data:image/png;base64,${b64}`,
      updatedAt: res.headers.get('X-Signature-Updated'),
    }
  },

  deleteEmployeeSignature: (employeeId: string) =>
    request<void>(
      'DELETE',
      `/employees/${encodeURIComponent(employeeId)}/signature`,
    ),

  // --- employee notes ---
  listEmployeeNotes: (employeeId: string) =>
    request<{ items: EmployeeNoteRead[] }>('GET', `/employees/${encodeURIComponent(employeeId)}/notes`),
  createEmployeeNote: (employeeId: string, body: { body: string; pinned?: boolean }) =>
    request<EmployeeNoteRead>('POST', `/employees/${encodeURIComponent(employeeId)}/notes`, body),
  patchEmployeeNote: (employeeId: string, noteId: number, pinned: boolean) =>
    request<EmployeeNoteRead>(
      'PATCH',
      `/employees/${encodeURIComponent(employeeId)}/notes/${noteId}`,
      { pinned },
    ),
  deleteEmployeeNote: (employeeId: string, noteId: number) =>
    request<void>('DELETE', `/employees/${encodeURIComponent(employeeId)}/notes/${noteId}`),

  // --- today ---
  getToday: (signal?: AbortSignal) => request<TodayRead>('GET', '/today', undefined, signal),
  createReminder: (body: ReminderCreate) =>
    request<ReminderRead>('POST', '/today/reminders', body),
  patchReminder: (id: number, body: ReminderUpdate) =>
    request<ReminderRead>('PATCH', `/today/reminders/${id}`, body),
  deleteReminder: (id: number) => request<void>('DELETE', `/today/reminders/${id}`),

  // --- command palette ---
  searchPalette: (q: string, signal?: AbortSignal) =>
    request<PaletteResult>('GET', `/search/palette${qs({ q })}`, undefined, signal),

  // --- what employees send from their own page ---
  listEmployeeRequests: (status?: EmployeeRequestStatus, page = 1, signal?: AbortSignal) =>
    request<components['schemas']['PortalRequestList']>('GET', `/employee-requests${qs({ status, page })}`, undefined, signal),
  acceptEmployeeRequest: (id: number, identity_checked: boolean, match?: string) =>
    request<EmployeeRequest>('POST', `/employee-requests/${id}/accept`, { identity_checked, match }),
  declineEmployeeRequest: (id: number, reason: string) =>
    request<EmployeeRequest>('POST', `/employee-requests/${id}/decline`, { reason }),
  employeeRequestFileUrl: (id: number, key: string) => `${BASE}/employee-requests/${id}/files/${key}`,
  downloadEmployeeRequestFile: (id: number, key: string, name: string, signal: AbortSignal) =>
    requestFile(`/employee-requests/${id}/files/${key}`, name, { signal }),
  getEmployeePageReadiness: (signal?: AbortSignal) =>
    request<components['schemas']['PortalReadiness']>('GET', '/employee-requests/readiness', undefined, signal),
  getEmployeePageLink: (signal?: AbortSignal) => request<EmployeePageLink>('GET', '/employee-requests/page', undefined, signal),
  revokeEmployeePageAccess: (employee_id: string) =>
    request<void>('POST', '/employee-requests/page/revoke', { employee_id }),
  sendEmployeePageLink: (employee_id: string) =>
    request<void>('POST', '/employee-requests/page/send', { employee_id }),

  // --- employee photo (avatar) ---
  employeePhotoUrl: (employeeId: string) => `${BASE}/employees/${encodeURIComponent(employeeId)}/photo`,
  uploadEmployeePhoto: (employeeId: string, file: File) => {
    const form = new FormData()
    form.append('file', file)
    return multipart<{ filename: string; size_bytes: number; photo_version: string }>(
      `/employees/${encodeURIComponent(employeeId)}/photo`,
      form,
    )
  },
  deleteEmployeePhoto: (employeeId: string) =>
    request<void>('DELETE', `/employees/${encodeURIComponent(employeeId)}/photo`),

  // --- signing signature (per-user, embedded when approving/signing a book) ---
  // Separate from the employee-vault signature above. Backed by
  // POST/DELETE /auth/me/signature; `GET /auth/me` reports `has_signature`.
  uploadMySignature: (png: Blob) => {
    const form = new FormData()
    form.append('file', png, 'signature.png')
    return multipart<void>('/auth/me/signature', form)
  },
  deleteMySignature: () => request<void>('DELETE', '/auth/me/signature'),

  /**
   * Fetch the signed-in user's saved signature as a PNG data URL.
   *
   * Round 4: backs the saved-signature preview inside SignatureField. The
   * backend (Agent 1 of Round 4) returns the bytes base64-encoded with
   * `text/plain` Content-Type when `?encoding=base64` is set — same IDM
   * workaround the documents endpoint uses (Internet Download Manager
   * intercepts `image/png` responses on the dev box).
   *
   * Returns `null` when no signature is on file (the endpoint returns 404
   * in that case). Any other failure throws.
   */
  getSavedSignature: async (): Promise<string | null> => {
    const res = await fetch(`${BASE}/signatures/me?encoding=base64`, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'same-origin',
    })
    if (res.status === 404) return null
    if (!res.ok) {
      throw new ApiError(
        res.status,
        `HTTP_${res.status}`,
        res.statusText || 'Failed to load signature',
      )
    }
    const b64 = (await res.text()).trim()
    if (!b64) return null
    return `data:image/png;base64,${b64}`
  },

  /**
   * Render the current user's signature at the given size/boldness.
   *
   * Used for the live preview in the Settings "Signature appearance" block
   * (Task 6). Returns 404 when no signature is on file (caller shows an
   * empty state). Any other non-2xx throws ApiError.
   */
  previewSignature: async (body: {
    size_mm: number
    boldness: number
  }): Promise<{ data_url: string; size_mm: number; boldness: number }> => {
    const res = await fetch(`${BASE}/signatures/preview`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!res.ok) {
      throw new ApiError(
        res.status,
        `HTTP_${res.status}`,
        res.statusText || 'Preview failed',
      )
    }
    return (await res.json()) as { data_url: string; size_mm: number; boldness: number }
  },

  // --- managers (Phase 04) ---
  listManagers: () => request<ManagerRead[]>('GET', '/managers'),
  createManager: (body: ManagerCreate) =>
    request<ManagerRead>('POST', '/managers', body),
  updateManager: (id: number, body: ManagerUpdate) =>
    request<ManagerRead>('PATCH', `/managers/${id}`, body),
  linkManagerAccount: (id: number, userId: number | null) =>
    request<ManagerRead>('PATCH', `/managers/${id}`, { user_id: userId }),

  uploadManagerSignature: (id: number, png: Blob) => {
    const form = new FormData()
    form.append('file', png, 'signature.png')
    return multipart<{ path: string; filename: string }>(`/managers/${id}/signature`, form)
  },
  getManagerSignature: async (
    id: number,
  ): Promise<{ dataUrl: string; updatedAt: string | null } | null> => {
    const res = await fetch(`${BASE}/managers/${id}/signature?encoding=base64`, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'same-origin',
    })
    if (res.status === 404) return null
    if (!res.ok) {
      throw new ApiError(res.status, `HTTP_${res.status}`, res.statusText || 'Failed to load signature')
    }
    const b64 = (await res.text()).trim()
    if (!b64) return null
    return { dataUrl: `data:image/png;base64,${b64}`, updatedAt: res.headers.get('X-Signature-Updated') }
  },
  deleteManagerSignature: (id: number) => request<void>('DELETE', `/managers/${id}/signature`),

  // --- duty supervisors (Phase 2a OpenWA) ---
  listDutySupervisors: (signal?: AbortSignal) =>
    request<DutySupervisorRead[]>('GET', '/duty-supervisors/', undefined, signal),
  addDutySupervisor: (body: DutySupervisorCreate) =>
    request<DutySupervisorRead>('POST', '/duty-supervisors/', body),
  deleteDutySupervisor: (id: number) => request<void>('DELETE', `/duty-supervisors/${id}`),

  // --- announcements (Phase 2c OpenWA — Task 6/7) ---
  gatewayStatus: () => request<GatewayStatusOut>('GET', '/announcements/status'),
  gatewayQr: () => request<GatewayQrOut>('GET', '/announcements/qr'),
  unlinkGateway: () => request<GatewayUnlinkOut>('POST', '/announcements/unlink'),
  listGroups: () => request<GroupOut[]>('GET', '/announcements/groups'),
  sendAnnouncement: (form: FormData) => multipart<AnnouncementOut>('/announcements/send', form),
  getInmateViolationGroup: () =>
    request<InmateViolationGroupOut>('GET', '/announcements/inmate-violation-group'),
  setInmateViolationGroup: (groupId: string | null) =>
    request<InmateViolationGroupOut>('PUT', '/announcements/inmate-violation-group', {
      group_id: groupId,
    }),

  // --- leave digests (Phase 2a OpenWA — Task 10/11) ---
  previewLeaveDigest: (dutyUnit: string, site: EmployeeSite) =>
    request<DigestPreview>('GET', `/digests/leave/preview?duty_unit=${encodeURIComponent(dutyUnit)}&site=${site}`),
  /** Refused with `DIGEST_ALREADY_SENT` unless `repeat` confirms a second one. */
  sendLeaveDigest: (dutyUnit: string, site: EmployeeSite, repeat: boolean) =>
    request<DigestSendResult>('POST', '/digests/leave/send', { duty_unit: dutyUnit, site, repeat }),

  // --- submitters (Phase 04) ---
  listSubmitters: () => request<SubmitterRead[]>('GET', '/submitters'),

  // --- templates (Phase 04) ---
  listTemplates: () => request<TemplateListResponse>('GET', '/templates'),

  // getTemplateFields remaps `key` → `id` so field components can use `field.id`
  getTemplateFields: async (templateId: string): Promise<{
    meta: TemplateMeta
    needs_manager: boolean
    needs_submitter: boolean
    signing_path: SigningPath
    attachment_slots: AttachmentSlotRead[]
    fields: Array<{
      id: string
      label_en: string
      label_ar: string
      type: string
      required: boolean
      options?: string[] | null
      default?: string | null
      group?: string | null
      columns?: { key: string; label_en: string; label_ar: string }[] | null
      max_rows?: number | null
    }>
  }> => {
    const raw = await request<{
      meta: TemplateMeta
      // Forms signing paths & attachments (2026-06-11): the detail response
      // carries the form policy at TOP LEVEL (alongside meta, which echoes
      // signing_path too — the top-level one is the contract).
      signing_path: SigningPath
      attachment_slots: AttachmentSlotRead[]
      fields: Array<{ key: string; label_en: string; label_ar: string; type: string; required: boolean; options?: string[] | null; default?: string | null; group?: string | null; columns?: { key: string; label_en: string; label_ar: string }[] | null; max_rows?: number | null }>
    }>('GET', `/templates/${encodeURIComponent(templateId)}/fields`)
    return {
      meta: raw.meta,
      // Backend _fields.json embeds needs_manager/needs_submitter at the meta level.
      // They are not currently part of the generated TemplateDetailResponse, so we
      // derive them by checking if the fields list contains those types.
      needs_manager: raw.fields.some((f) => f.type === 'manager_picker'),
      needs_submitter: raw.fields.some((f) => f.type === 'submitter_picker'),
      signing_path: raw.signing_path,
      attachment_slots: raw.attachment_slots ?? [],
      fields: raw.fields.map((f) => ({ ...f, id: f.key })),
    }
  },

  // --- books (Phase 05) ---
  listBooks: (params: {
    category_id?: string | string[]
    service_id?: string
    direction?: 'incoming' | 'outgoing'
    approval_state?: 'none' | 'pending' | 'awaiting_scan' | 'approved' | 'returned' | 'rejected'
    q?: string
    from_date?: string
    to_date?: string
    include_deleted?: boolean
    limit?: number
    offset?: number
    created_by_me?: boolean
    drafts?: boolean
    inbox?: 'received' | 'done' | 'sent' | 'archived' | 'any'
    folder_id?: number
    sort?: BookSortKey
  } = {}) => request<BookListResponse>('GET', `/books${qs({ ...params })}`),
  listBookFolders: (bookId?: number) =>
    request<BookFolderRead[]>('GET', `/books/folders${qs({ book_id: bookId })}`),
  getBookFolderShareOptions: () =>
    request<BookFolderShareOptions>('GET', '/books/folders/share-options'),
  updateBookFolderShares: (folderId: number, body: BookFolderSharesUpdate) =>
    request<BookFolderRead>('PUT', `/books/folders/${folderId}/shares`, body),
  createBookFolder: (body: { name: string; team?: boolean }) =>
    request<BookFolderRead>('POST', '/books/folders', body),
  renameBookFolder: (id: number, name: string) =>
    request<BookFolderRead>('PATCH', `/books/folders/${id}`, { name }),
  deleteBookFolder: (id: number) =>
    request<void>('DELETE', `/books/folders/${id}`),
  addBookToFolder: (bookId: number, folderId: number) =>
    request<void>('PUT', `/books/${bookId}/folders/${folderId}`),
  removeBookFromFolder: (bookId: number, folderId: number) =>
    request<void>('DELETE', `/books/${bookId}/folders/${folderId}`),
  getBook: (id: number, versionId?: number, options: { markRead?: boolean } = {}) =>
    request<BookRead>('GET', `/books/${id}${qs({ version_id: versionId, mark_read: options.markRead })}`),
  /** Resolve a book by its ref_number (e.g. "GS-0005") — backs the ledger
   * book-chip deep-link. 404s when no live book carries the ref. */
  getBookByRef: (ref: string) =>
    request<BookRead>('GET', `/books/by-ref/${encodeURIComponent(ref)}`),
  /** GET /books/{id}/versions/{vid}/fields — raw stored fields for revise-mode
   * prefill (the detail payload only exposes has_fields). */
  getBookVersionFields: (bookId: number, versionId: number): Promise<BookVersionFields> =>
    request<BookVersionFields>('GET', `/books/${bookId}/versions/${versionId}/fields`),
  createBook: (body: BookCreate) => request<BookRead>('POST', '/books', body),
  deriveBook: (id: number, body: BookDeriveRequest) =>
    request<WordSessionRead>('POST', `/books/${id}/derive`, body),
  getBookThread: (id: number) =>
    request<BookThreadItem[]>('GET', `/books/${id}/thread`),
  linkBook: (id: number, body: BookLinkCreate) =>
    request<BookThreadItem>('POST', `/books/${id}/links`, body),
  unlinkBook: (id: number, targetId: number) =>
    request<void>('DELETE', `/books/${id}/links/${targetId}`),

  // --- word-session endpoints (feature/word-books) ---
  /** GET /books/classifications — full government classification list. */
  listBookClassifications: () =>
    request<components['schemas']['ClassificationListResponse']>('GET', '/books/classifications'),
  /** POST /books/word-sessions — create a draft book + open-in-Word session.
   *  Returns WordSessionRead with a word_url for WebDAV/Word Direct Access. */
  createWordBook: (body: components['schemas']['WordBookCreate']) =>
    request<components['schemas']['WordSessionRead']>('POST', '/books/word-sessions', body),
  /** POST /books/{id}/word-sessions/finish — commit the Word-edited draft. */
  finishWordSession: (bookId: number) =>
    request<BookRead>('POST', `/books/${bookId}/word-sessions/finish`),
  getWordSaveStatus: (bookId: number) =>
    request<components['schemas']['WordSaveStatusRead']>('GET', `/books/${bookId}/word-sessions/status`),
  /** DELETE /books/{id}/word-sessions — discard the Word draft (no commit). */
  discardWordSession: (bookId: number) =>
    request<BookRead>('DELETE', `/books/${bookId}/word-sessions`),
  /** POST /books/{id}/word-sessions — re-open a finished book for Word editing (creates next version on finish). */
  reopenWordSession: (bookId: number) =>
    request<WordSessionRead>('POST', `/books/${bookId}/word-sessions`),
  getWordSession: (bookId: number) =>
    request<WordSessionDetailRead>('GET', `/books/${bookId}/word-sessions`),
  createTemplateSession: (name: string) =>
    request<TemplateSessionRead>('POST', '/books/word-templates/sessions', { name }),
  getTemplateSession: (id: number) =>
    request<TemplateSessionRead>('GET', `/books/word-templates/sessions/${id}`),
  templateSessionPreviewUrl: (id: number, ts: string) =>
    `${BASE}/books/word-templates/sessions/${id}/preview?ts=${encodeURIComponent(ts)}`,
  finishTemplateSession: (id: number) =>
    request<components['schemas']['WordTemplateRead']>('POST', `/books/word-templates/sessions/${id}/finish`),
  discardTemplateSession: (id: number) =>
    request<void>('DELETE', `/books/word-templates/sessions/${id}`),
  /** GET /books/word-templates — shared General Book boilerplate library. */
  listWordTemplates: () =>
    request<components['schemas']['WordTemplateRead'][]>('GET', '/books/word-templates'),
  /** PATCH /books/word-templates/{name} — rename a template in the shared library. */
  renameWordTemplate: (name: string, newName: string) =>
    request<components['schemas']['WordTemplateRead']>(
      'PATCH', `/books/word-templates/${encodeURIComponent(name)}`, { new_name: newName },
    ),
  /** GET /books/word-templates/{name}/table — inspect a template's embedded table (columns + presence). */
  getWordTemplateTable: (name: string) =>
    request<components['schemas']['WordTemplateTableRead']>(
      'GET', `/books/word-templates/${encodeURIComponent(name)}/table`,
    ),
  /** DELETE /books/word-templates/{name} — remove a template from the shared library. */
  deleteWordTemplate: (name: string) =>
    request<void>('DELETE', `/books/word-templates/${encodeURIComponent(name)}`),
  /** Live PDF preview of an active Word session's working docx.
   *  `ts` (last_put_at) busts the browser cache; DocPdfCanvas appends encoding=base64 itself. */
  wordSessionPreviewUrl: (bookId: number, ts: string) =>
    `${BASE}/books/${bookId}/word-sessions/preview?ts=${encodeURIComponent(ts)}`,
  /** POST /books/{id}/save-as-template — copy a saved draft or finished book into the shared library. */
  saveBookAsTemplate: (bookId: number, name: string) =>
    request<components['schemas']['WordTemplateRead']>(
      'POST', `/books/${bookId}/save-as-template`, { name },
    ),
  updateBook: (id: number, body: BookUpdate) =>
    request<BookRead>('PATCH', `/books/${id}`, body),
  deleteBook: (id: number) => request<void>('DELETE', `/books/${id}`),
  listBookCategories: () => request<BookCategoryRead[]>('GET', '/book-categories'),
  /** GET /books/facets — per-service counts + per-service approval-state
   *  counts, over every record (not a page window). Backs the Records rail
   *  and the status spine. */
  getBookFacets: (params: { created_by_me?: boolean; inbox?: 'received' | 'done' | 'sent' | 'archived' } = {}) =>
    request<BookFacetsResponse>('GET', `/books/facets${qs({ ...params })}`),

  // --- books approval worklist (#31, revision-scoped) ---
  /** GET /books/awaiting — the caller's actionable signing and advisory
   *  assignments. Authenticated + assignment-scoped, not books.approve-gated. */
  listAwaitingBooks: () => request<BookRead[]>('GET', '/books/awaiting'),
  /** GET /books/approval-log — the approvals worklist. `scope=received`
   *  (default) is authenticated and assignment-scoped; `scope=sent` needs
   *  books.view. `status` defaults to `pending` for received and `all` for
   *  sent server-side — omit it to get that default. */
  listApprovalLog: (options: {
    scope: 'sent' | 'received'
    kind?: ApprovalKindParam
    status?: ApprovalStatusParam
    sort?: ApprovalSortParam
    limit?: number
    offset?: number
  }) => request<ApprovalLogResponse>('GET', `/books/approval-log${qs(options)}`),
  /** GET /books/approval-summary — counts + oldest row driving the generic
   *  Approvals landing rule and Home summaries. Authenticated; empty for a
   *  caller with no assignments. */
  getApprovalSummary: () => request<ApprovalSummaryResponse>('GET', '/books/approval-summary'),
  /** GET /books/approval-log/{book_id}/neighbors — previous/next row in the
   *  same filtered/ordered worklist, for header navigation. */
  approvalLogNeighbors: (
    bookId: number,
    params: {
      scope?: 'sent' | 'received'
      kind?: ApprovalKindParam
      status?: ApprovalStatusParam
      sort?: ApprovalSortParam
      version_id?: number
    } = {},
  ) =>
    request<ApprovalLogNeighborsResponse>(
      'GET', `/books/approval-log/${bookId}/neighbors${qs({ ...params })}`,
    ),
  /** GET /books/awaiting-scan — records stranded at `awaiting_scan` past 24h.
   * `scope='all'` returns everyone's (both scopes need books.edit). */
  listAwaitingScanBooks: (scope: 'mine' | 'all' = 'mine') =>
    request<BookRead[]>('GET', `/books/awaiting-scan?scope=${scope}`),
  /** GET /books/approvers — valid approver candidates for the submit picker. */
  listApprovers: () => request<ApproverOptionRead[]>('GET', '/books/approvers'),
  /** POST /books/{id}/submit — submit a draft book for approval. */
  submitBook: (id: number, body: BookSubmitRequest) =>
    request<BookRead>('POST', `/books/${id}/submit`, body),
  /** POST /books/{id}/{action} — decide on a book (reject/return/note).
   *  `versionId` must be the record's current revision; a stale target
   *  raises REVISION_CHANGED (409). */
  decideBook: (id: number, versionId: number, action: BookDecideAction, note?: string | null) =>
    request<BookRead>('POST', `/books/${id}/${action}`, { version_id: versionId, note: note ?? null }),
  /** POST /books/{id}/sign — approval == signing. Only the assigned pending
   * signer (a manager with a signature on file) can sign; embeds their
   * signature and marks the book approved. `versionId` must be the record's
   * current revision; a stale target raises REVISION_CHANGED (409). Error
   * codes: NO_SIGNATURE, SIGNATURE_MISSING, NOT_YOUR_STEP. */
  signBook: (id: number, versionId: number, note?: string, packageRevision?: number, confirmedClosing?: string) =>
    request<BookRead>('POST', `/books/${id}/sign`, {
      version_id: versionId,
      ...(confirmedClosing !== undefined ? { confirmed_closing: confirmedClosing } : {}),
      ...(note !== undefined ? { note } : {}),
      ...(packageRevision !== undefined ? { package_revision: packageRevision } : {}),
    }),
  /** POST /books/{id}/review — submit a reviewer decision (`reviewed` or
   * `changes_requested`) with an optional note. `versionId` must be the
   * assigned revision; a stale target raises REVISION_CHANGED (409). */
  reviewBook: (
    id: number, versionId: number, decision: BookReviewDecision, note?: string | null,
  ) =>
    request<BookRead>(
      'POST', `/books/${id}/review`, { version_id: versionId, decision, note: note ?? null },
    ),
  /** GET /books/{id}/revision-access — every retained revision-access grant
   *  for the record. users.manage. */
  listRevisionAccess: (bookId: number) =>
    request<BookRevisionAccessRead[]>('GET', `/books/${bookId}/revision-access`),
  /** POST /books/{id}/revision-access/{accessId}/revoke — revoke every
   *  retained role grant that user holds on that revision. users.manage;
   *  `reason` is required (1–2000 chars, trimmed). Idempotent. */
  revokeRevisionAccess: (bookId: number, accessId: number, reason: string) =>
    request<BookRevisionAccessRead[]>(
      'POST', `/books/${bookId}/revision-access/${accessId}/revoke`, { reason },
    ),
  /** GET /books/{id}/versions/{versionId}/signed-document — the exact
   *  version's signed artifact, for a version with no generated Document. */
  signedDocumentUrl: (bookId: number, versionId: number) =>
    `${BASE}/books/${bookId}/versions/${versionId}/signed-document`,
  /** PUT /books/{id}/state — force the record's state, bypassing the approval
   * chain. Needs `books.override_state` (admin by default). `reason` is required
   * for `returned` / `rejected`. Error codes: STATE_UNCHANGED, REASON_REQUIRED. */
  overrideBookState: (id: number, state: BookOverridableState, reason?: string | null) =>
    request<BookRead>('PUT', `/books/${id}/state`, { state, reason: reason ?? null }),
  /** POST /books/{id}/seen — mark the book as seen by the current user (idempotent). */
  markBookSeen: (id: number) => request<void>('POST', `/books/${id}/seen`),
  /** GET /books/reviewer-candidates — list users eligible to be added as reviewers. */
  listReviewerCandidates: () => request<ApproverOptionRead[]>('GET', '/books/reviewer-candidates'),
  /** POST /books/{id}/reviewers — add reviewer user-ids to the book. */
  addBookReviewers: (id: number, userIds: number[]) =>
    request<BookRead>('POST', `/books/${id}/reviewers`, { user_ids: userIds }),
  /** DELETE /books/{id}/reviewers/{userId} — remove a reviewer from the book. */
  removeBookReviewer: (id: number, userId: number) =>
    request<BookRead>('DELETE', `/books/${id}/reviewers/${userId}`),
  /** GET /books/{id}/signing-closing — the name a Word-written paper will close
   * with once the caller signs it. Pending signer only. */
  getSigningClosing: (bookId: number, versionId: number) =>
    request<BookSigningClosingRead>('GET', `/books/${bookId}/signing-closing?version_id=${versionId}`),
  /** GET /books/{id}/branch-candidates — branch managers the pending line
   * manager may forward to (active `books.approve` holders, minus the author
   * and the line manager). Only the pending line-manager assignee may call it. */
  listBranchCandidates: (bookId: number) =>
    request<ApproverOptionRead[]>('GET', `/books/${bookId}/branch-candidates`),
  /** POST /books/{id}/forward-to-branch — the line manager approves their
   * stage without signing and appends a branch-manager step. Error codes:
   * BRANCH_APPROVER_NOT_ELIGIBLE (422), NOT_LINE_MANAGER_STAGE (409). */
  forwardToBranch: (bookId: number, versionId: number, branchApproverUserId: number, note?: string | null) =>
    request<BookRead>('POST', `/books/${bookId}/forward-to-branch`, {
      version_id: versionId,
      branch_approver_user_id: branchApproverUserId,
      note: note ?? null,
    }),
  /** POST /books/{id}/rebuild-vehicle-letter — regenerate the author's returned
   * Fines, Accident or Mileage letter from current fleet data as a new
   * revision; the paper returns to draft for a normal submit. `versionId` is
   * the current revision. Error codes: LETTER_SOURCE_CHANGED (409, missing
   * fine ids in details), NOT_A_VEHICLE_LETTER (422), SCOPED_ROLE_STATE_LOCKED. */
  rebuildVehicleLetter: (bookId: number, versionId: number) =>
    request<BookRead>('POST', `/books/${bookId}/rebuild-vehicle-letter`, { version_id: versionId }),
  /** GET version annotations (pins + highlights) for the record-screen overlay. */
  listBookAnnotations: (bookId: number, versionId: number) =>
    request<BookAnnotationRead[]>(
      'GET',
      `/books/${bookId}/versions/${versionId}/annotations`,
    ),
  /** POST a new annotation (signing manager marking during review). */
  createBookAnnotation: (
    bookId: number,
    versionId: number,
    body: { page: number; kind: 'pin' | 'highlight'; geometry: Record<string, number>; comment: string },
  ) =>
    request<BookAnnotationRead>(
      'POST',
      `/books/${bookId}/versions/${versionId}/annotations`,
      body,
    ),
  /** DELETE an annotation (author-only, 204). */
  deleteBookAnnotation: (bookId: number, versionId: number, annotationId: number) =>
    request<void>(
      'DELETE',
      `/books/${bookId}/versions/${versionId}/annotations/${annotationId}`,
    ),
  /** PUT /books/{id}/confidentiality — relabel the record's level (creator,
   *  manager, or admin). Secret needs `books.secret` (SECRET_CLEARANCE_REQUIRED). */
  setBookConfidentiality: (id: number, confidentiality: Confidentiality) =>
    request<BookRead>('PUT', `/books/${id}/confidentiality`, { confidentiality }),
  /** POST /books/{id}/send — send or forward the record. Repeat or self
   *  recipients come back in `skipped`. Errors: PERSONAL_REQUIRES_DIRECTED (409),
   *  RECIPIENT_NOT_CLEARED / RECIPIENT_INVALID (422). */
  sendBook: (id: number, body: BookSendRequest) =>
    request<BookSendResult>('POST', `/books/${id}/send`, body),
  /** GET /books/{id}/recipients — the send rows the caller may see. */
  listBookRecipients: (id: number) =>
    request<BookRecipientRead[]>('GET', `/books/${id}/recipients`),
  /** DELETE /books/{id}/recipients/{recipientId} — recall a send (sender, manager, admin). */
  recallBookRecipient: (id: number, recipientId: number) =>
    request<void>('DELETE', `/books/${id}/recipients/${recipientId}`),
  markBookInboxDone: (id: number) =>
    request<BookInboxRead>('POST', `/books/${id}/inbox/done`),
  undoBookInboxDone: (id: number) =>
    request<BookInboxRead>('DELETE', `/books/${id}/inbox/done`),
  archiveBookInbox: (id: number) =>
    request<BookInboxRead>('POST', `/books/${id}/inbox/archive`),
  unarchiveBookInbox: (id: number) =>
    request<BookInboxRead>('DELETE', `/books/${id}/inbox/archive`),
  /** GET /books/recipient-candidates — active users to send to; Secret → cleared only. */
  listRecipientCandidates: (confidentiality?: Confidentiality) =>
    request<RecipientCandidateRead[]>('GET', `/books/recipient-candidates${qs({ confidentiality })}`),
  /** GET /books/inbox/summary — my received sends (unread, by purpose) and my sent count (B2). */
  getInboxSummary: () =>
    request<components['schemas']['InboxSummaryRead']>('GET', '/books/inbox/summary'),

  // --- intake (Phase C — Universal Intake Drop-zone) ---
  /** POST /api/v1/intake — classify a scanned file. Returns a discriminated
   * result: ``returned_form`` when the scan matches a stamped Book ref, or
   * ``external`` when it's an inbound document to be routed to a consumer form.
   * Raises ``ApiError`` on non-2xx; a 503 means Tesseract is not available. */
  postIntake: (file: File) => {
    const form = new FormData()
    form.append('file', file)
    return multipart<IntakeResponse>('/intake', form)
  },
  /** POST /api/v1/books/{bookId}/attachments — attach a scanned copy to a Book.
   * `asSigned=true` records it as the signed copy and (for none/pending/awaiting_scan)
   * approves the record; otherwise it is filed as a plain attachment. */
  addBookAttachment: (bookId: number, file: File, asSigned = false) => {
    const form = new FormData()
    form.append('file', file)
    form.append('as_signed', asSigned ? 'true' : 'false')
    return multipart<BookRead>(`/books/${bookId}/attachments`, form)
  },
  /** Route a General Book signed scan from its Reference barcode. */
  scanBack: (file: File) => {
    const form = new FormData()
    form.append('file', file)
    return multipart<ScanBackResult>('/books/scan-back', form)
  },
  /** DELETE /books/{id}/attachments/{index} — remove a plain attachment (undo a
   * wrongly-uploaded scan). books.edit. */
  deleteBookAttachment: (bookId: number, index: number) =>
    request<BookRead>('DELETE', `/books/${bookId}/attachments/${index}`),
  /** PUT /books/{id}/attachments/{index} — replace a plain attachment's bytes,
   * keeping its index. books.edit. */
  replaceBookAttachment: (bookId: number, index: number, file: File) => {
    const form = new FormData()
    form.append('file', file)
    return multipart<BookRead>(`/books/${bookId}/attachments/${index}`, form, 'PUT')
  },
  /** PUT /books/{id}/signed-copy — replace the signed copy's bytes, keeping the
   * record approved. books.edit. */
  replaceSignedCopy: (bookId: number, file: File) => {
    const form = new FormData()
    form.append('file', file)
    return multipart<BookRead>(`/books/${bookId}/signed-copy`, form, 'PUT')
  },
  /** POST /books/{id}/attachments/{index}/pages — append a PDF/image's pages. books.edit. */
  appendBookAttachmentPages: (bookId: number, index: number, file: File) => {
    const form = new FormData()
    form.append('file', file)
    return multipart<BookRead>(`/books/${bookId}/attachments/${index}/pages`, form)
  },
  /** DELETE /books/{id}/attachments/{index}/pages/{page} — drop one zero-based page. books.edit. */
  deleteBookAttachmentPage: (bookId: number, index: number, page: number) =>
    request<BookRead>('DELETE', `/books/${bookId}/attachments/${index}/pages/${page}`),
  /** POST /books/{id}/signed-copy/pages — append pages to the signed scan, keeping approval. books.edit. */
  appendSignedCopyPages: (bookId: number, file: File) => {
    const form = new FormData()
    form.append('file', file)
    return multipart<BookRead>(`/books/${bookId}/signed-copy/pages`, form)
  },
  /** DELETE /books/{id}/signed-copy/pages/{page} — drop one page of the signed scan. books.edit. */
  deleteSignedCopyPage: (bookId: number, page: number) =>
    request<BookRead>('DELETE', `/books/${bookId}/signed-copy/pages/${page}`),
  /** DELETE /books/{id}/signed-copy — unfile the signed copy and revert the
   * record's approval state. books.edit. */
  unfileSignedCopy: (bookId: number) =>
    request<BookRead>('DELETE', `/books/${bookId}/signed-copy`),
  /** Build a side-effect-free preview of the proposed fixed-base-first package. */
  previewIncludedPapers: (bookId: number, body: IncludedPapersRequest) =>
    request<IncludedPapersPreviewRead>(
      'POST',
      `/books/${bookId}/included-papers/preview`,
      body,
    ),
  /** Atomically publish the proposed package at the supplied revision. */
  saveIncludedPapers: (bookId: number, body: IncludedPapersRequest) =>
    request<BookRead>('PUT', `/books/${bookId}/included-papers`, body),

  // --- scan inbox ---
  /** List scan-inbox items, optionally filtered by `state`. */
  listScanInbox: (params: { state?: string } = {}) =>
    request<ScanInboxListResponse>('GET', `/scan-inbox${qs({ ...params })}`),
  /** Inline document URL for a scan item (served by backend). */
  scanDocumentUrl: (id: number) => `${BASE}/scan-inbox/${id}/document`,
  /** Pending-action counts for the scan inbox badge. */
  getScanInboxCount: () => request<ScanInboxCount>('GET', '/scan-inbox/count'),
  /** Confirm an auto-classified item (moves it to `filed`). */
  confirmScanItem: (id: number) =>
    request<ScanInboxItem>('POST', `/scan-inbox/${id}/confirm`),
  /** Manually route an unrouted item to an employee or book. */
  routeScanItem: (id: number, body: { employee_id?: string; book_id?: number }) =>
    request<ScanInboxItem>('POST', `/scan-inbox/${id}/route`, body),
  /** Dismiss an item (mark as not actionable). */
  dismissScanItem: (id: number) =>
    request<ScanInboxItem>('POST', `/scan-inbox/${id}/dismiss`),
  /** Undo only an auto_filed attach, returning it to awaiting_confirmation. */
  undoScanItem: (id: number) =>
    request<ScanInboxItem>('POST', `/scan-inbox/${id}/undo`),

  // --- ledger (Phase 07) ---
  listLedger: (params: {
    from_date?: string
    to_date?: string
    direction?: LedgerDirection
    channel?: LedgerChannel
    counterparty?: string
    q?: string
    tag?: string
    related_employee_id?: string
    related_book_id?: number
    include_deleted?: boolean
    /** Phase 15 — restrict to entries with at least one attachment. */
    has_attachment?: boolean
    /** Phase 15 — entries on or after this ISO date (inclusive). */
    since?: string
    /** Phase 6 — 'all' (admin only) widens to the whole-office inbox; default own. */
    scope?: 'mine' | 'all'
    /** Phase 2 (D1) — quick filters. `unread` keeps only unread entries;
     * `has_attachments` keeps entries with ≥1 attachment; `flagged` keeps the
     * current user's flagged entries (server-sorted by due when true);
     * `employee_id` restricts to a linked employee's G-number. */
    unread?: boolean
    has_attachments?: boolean
    flagged?: boolean
    employee_id?: string
    /** Phase 3 — a smart folder's saved subject filter (per-user). */
    smart_folder_id?: number
    limit?: number
    offset?: number
  } = {}) => request<LedgerListResponse>('GET', `/ledger${qs({ ...params })}`),
  getLedgerEntry: (id: number, scope?: 'mine' | 'all') =>
    request<LedgerEntryRead>('GET', `/ledger/${id}${qs({ scope })}`),
  listLedgerThread: (id: number, limit = 50, scope?: 'mine' | 'all') =>
    request<LedgerListItem[]>('GET', `/ledger/${id}/thread${qs({ limit, scope })}`),
  createLedgerEntry: (body: LedgerEntryCreate) =>
    request<LedgerEntryRead>('POST', '/ledger', body),
  updateLedgerEntry: (id: number, body: LedgerEntryUpdate) =>
    request<LedgerEntryRead>('PATCH', `/ledger/${id}`, body),
  deleteLedgerEntry: (id: number) => request<void>('DELETE', `/ledger/${id}`),
  listLedgerCounterparties: (q?: string, limit?: number) =>
    request<string[]>('GET', `/ledger/counterparties${qs({ q, limit })}`),
  uploadLedgerAttachment: (id: number, file: File) => {
    const form = new FormData()
    form.append('file', file)
    return multipart<LedgerEntryRead>(`/ledger/${id}/attachments`, form)
  },
  // Phase 15
  toggleLedgerStar: (id: number) =>
    request<LedgerEntryRead>('POST', `/ledger/entries/${id}/star`),
  /** Mark an entry unread (clears `read_at`) — the inverse of mark-read, used by
   * the bulk selection bar's Read/Unread toggle (Phase 2, D4). */
  markLedgerEntryUnread: (id: number) =>
    request<LedgerEntryRead>('POST', `/ledger/entries/${id}/mark-unread`),
  // --- Phase 2 (D3): per-user follow-up flags ---
  /** Set / update the current user's follow-up flag on an entry. `due` is an
   * optional ISO `YYYY-MM-DD`; omit/null for an undated flag. */
  flagLedgerEntry: (id: number, due?: string | null) =>
    request<LedgerEntryRead>('POST', `/ledger/${id}/flag`, { due: due ?? null }),
  /** Clear the current user's follow-up flag on an entry. */
  unflagLedgerEntry: (id: number) =>
    request<LedgerEntryRead>('DELETE', `/ledger/${id}/flag`),
  /** Current user's flagged-entry count (drives the Follow-ups badge + bell). */
  getLedgerFlagCount: () =>
    request<UnreadCountResponse>('GET', '/ledger/flag-count'),
  // --- Phase 3 (2026-06-25): per-user smart folders ---
  /** The current user's active smart folders (each with its matching count). */
  listSmartFolders: () =>
    request<SmartFolder[]>('GET', '/ledger/smart-folders'),
  /** Confirm-first folder suggestions — ≥5-mail subject clusters not yet a
   * folder and not dismissed by this user. */
  getSmartFolderSuggestions: () =>
    request<SmartFolderSuggestion[]>('GET', '/ledger/smart-folders/suggestions'),
  /** Create a confirmed smart folder from a cluster (editable EN+AR name). */
  createSmartFolder: (body: SmartFolderCreate) =>
    request<SmartFolder>('POST', '/ledger/smart-folders', body),
  /** Dismiss a suggestion cluster (per-user; it won't reappear). */
  dismissSmartFolderSuggestion: (clusterKey: string) =>
    request<void>('POST', '/ledger/smart-folders/dismiss', { cluster_key: clusterKey }),
  /** Rename a smart folder. */
  updateSmartFolder: (id: number, body: SmartFolderUpdate) =>
    request<SmartFolder>('PATCH', `/ledger/smart-folders/${id}`, body),
  /** Soft-delete a smart folder. */
  deleteSmartFolder: (id: number) =>
    request<void>('DELETE', `/ledger/smart-folders/${id}`),
  ledgerAttachmentsZipUrl: (id: number, scope?: 'mine' | 'all') =>
    `${BASE}/ledger/entries/${id}/attachments.zip${qs({ scope })}`,
  /** URL for a single attachment, addressed by its `attachment_paths` index
   * (keeps non-ASCII/spaced filenames out of the path). `inline: true` asks the
   * backend to serve it `Content-Disposition: inline` so preview can render it. */
  ledgerAttachmentUrl: (
    id: number,
    index: number,
    opts?: { inline?: boolean; base64?: boolean; scope?: 'mine' | 'all' },
  ) => {
    const query = qs({
      encoding: opts?.base64 ? 'base64' : undefined,
      disposition: !opts?.base64 && opts?.inline ? 'inline' : undefined,
      scope: opts?.scope,
    })
    return `${BASE}/ledger/${id}/attachments/by-index/${index}${query}`
  },

  // --- Phase 16: FTS5 search ---
  searchLedger: (q: string, limit = 50, scope?: 'mine' | 'all') =>
    request<LedgerSearchResponse>('GET', `/ledger/search${qs({ q, limit, scope })}`),

  // --- Phase 17: read state (NavBell numeric badge) ---
  /** Phase 17 — newest N unread incoming entries for the NavBell popover. */
  getLedgerUnreadRecent: (limit = 5) =>
    request<UnreadRecentResponse>('GET', `/ledger/unread-recent${qs({ limit })}`),
  markLedgerEntryRead: (id: number) =>
    request<LedgerEntryRead>('POST', `/ledger/entries/${id}/mark-read`),
  markAllLedgerRead: () =>
    request<LedgerMarkAllReadResult>('POST', '/ledger/mark-all-read'),

  // --- Ledger→Outlook Phase 4: automated Correspondence Log + Inbox badge ---
  /** Shared automated Correspondence Log; filter by `category_id` for an
   * accordion sub-folder. */
  getLedgerLog: (
    params: { category_id?: number; limit?: number; offset?: number } = {},
  ) =>
    request<CorrespondenceLogResponse>('GET', `/ledger/log${qs({ ...params })}`),
  /** Correspondence-log categories — note: gated `settings.edit` server-side, so
   * non-admins get 403; the rail derives sub-items from the log when so. */
  getCorrespondenceCategories: () =>
    request<CorrespondenceCategoryRead[]>('GET', '/correspondence/categories'),
  /** Create a (non-system) correspondence category — gated `settings.edit`. */
  createCorrespondenceCategory: (body: CorrespondenceCategoryCreate) =>
    request<CorrespondenceCategoryRead>('POST', '/correspondence/categories', body),
  /** Delete a category — the backend guards `system=True` (422/409). Used only
   * after the UI checks `cat.system` first. */
  deleteCorrespondenceCategory: (id: number) =>
    request<void>('DELETE', `/correspondence/categories/${id}`),
  // --- Ledger→Outlook Phase 7: auto-capture rules CRUD (settings.edit) ---
  /** List the Correspondence-Log auto-capture rules. */
  getCorrespondenceRules: () =>
    request<CorrespondenceRuleRead[]>('GET', '/correspondence/rules'),
  /** Create an auto-capture rule. */
  createCorrespondenceRule: (body: CorrespondenceRuleCreate) =>
    request<CorrespondenceRuleRead>('POST', '/correspondence/rules', body),
  /** Patch a rule (e.g. toggle `enabled`, re-target its category). */
  updateCorrespondenceRule: (id: number, body: CorrespondenceRuleUpdate) =>
    request<CorrespondenceRuleRead>('PATCH', `/correspondence/rules/${id}`, body),
  /** Delete a rule. */
  deleteCorrespondenceRule: (id: number) =>
    request<void>('DELETE', `/correspondence/rules/${id}`),
  /** Unread count for the personal mailbox (drives the Inbox folder badge). */
  getLedgerUnreadCount: (scope?: 'mine' | 'all', afterId?: number) =>
    request<UnreadCountResponse>('GET', `/ledger/unread-count${qs({ scope, after_id: afterId })}`),
  /** Read-only auto-log record for a Correspondence-Log row. */
  getLedgerLogRecord: (id: number) =>
    request<CorrespondenceLogRecord>('GET', `/ledger/log/${id}`),

  // --- Ledger→Outlook Phase 2: address book ---
  listLedgerContacts: () =>
    request<AddressBookContactRead[]>('GET', '/ledger/contacts'),
  addLedgerContact: (body: { display_name: string; address: string }) =>
    request<AddressBookContactRead>('POST', '/ledger/contacts', body),
  deleteLedgerContact: (id: number) =>
    request<void>('DELETE', `/ledger/contacts/${id}`),

  // --- Ledger compose: recipient (distribution) lists ---
  listRecipientLists: () =>
    request<RecipientListRead[]>('GET', '/ledger/recipient-lists'),
  createRecipientList: (body: RecipientListCreate) =>
    request<RecipientListRead>('POST', '/ledger/recipient-lists', body),
  updateRecipientList: (id: number, body: RecipientListUpdate) =>
    request<RecipientListRead>('PATCH', `/ledger/recipient-lists/${id}`, body),
  deleteRecipientList: (id: number) =>
    request<void>('DELETE', `/ledger/recipient-lists/${id}`),


  // --- Phase 16: send attachment to vault ---
  sendAttachmentToVault: (
    entryId: number,
    attachmentIndex: number,
    employeeId: string,
    kind: VaultKind,
  ) =>
    request<VaultEntry>(
      'POST',
      `/ledger/entries/${entryId}/attachments/${attachmentIndex}/send-to-vault`,
      { employee_id: employeeId, kind },
    ),

  // --- settings (Phase 08) ---
  getSettings: () => request<AppSettingsRead>('GET', '/settings'),
  updateSettings: (body: AppSettingsUpdate) =>
    request<AppSettingsRead>('PATCH', '/settings', body),
  getFormPapers: () => request<FormPapers>('GET', '/settings/form-papers'),
  updateFormPapers: (changes: FormPapersUpdate) => request<FormPapers>('PATCH', '/settings/form-papers', changes),

  // --- system (Phase 08) ---
  getSystemInfo: () => request<SystemInfo>('GET', '/system/info'),
  setAdminKey: (enabled: boolean) =>
    request<AdminKeyResponse>('POST', '/system/admin-key', { enabled }),
  /** Post a frontend crash report to POST /system/crash-report.
   * Payload matches `CrashReportPayload` in backend/app/schemas/crash.py. */
  postCrashReport: (payload: {
    message: string
    stack?: string | null
    browser?: string | null
    timestamp?: string | null
    severity?: 'error' | 'warning'
  }) => request<{ report_id: string; path: string }>('POST', '/system/crash-report', payload),

  // --- migration (Phase 09) ---
  getMigrationStatus: () => request<MigrationStatus>('GET', '/system/migration-status'),
  migrateV3: (body: MigrateRequest) => request<MigrationResult>('POST', '/system/migrate-v3', body),

  // --- submitters CRUD (Phase 08) ---
  createSubmitter: (body: SubmitterCreate) =>
    request<SubmitterRead>('POST', '/submitters', body),
  deleteSubmitter: (id: number) => request<void>('DELETE', `/submitters/${id}`),

  // --- general-book recipients (forms-fix) ---
  listRecipients: () => request<RecipientRead[]>('GET', '/general-book/recipients'),
  createRecipient: (body: RecipientCreate) =>
    request<RecipientRead>('POST', '/general-book/recipients', body),
  deleteRecipient: (id: number) => request<void>('DELETE', `/general-book/recipients/${id}`),

  // --- editor templates (Phase 10) ---
  listEditorTemplates: (params: { q?: string; include_deleted?: boolean; limit?: number; offset?: number } = {}) =>
    request<EditorTemplateListResponse>('GET', `/editor-templates${qs({ ...params })}`),
  getEditorTemplate: (id: number) =>
    request<EditorTemplateRead>('GET', `/editor-templates/${id}`),
  createEditorTemplate: (body: { name: string; html: string }) =>
    request<EditorTemplateRead>('POST', '/editor-templates', body),
  updateEditorTemplate: (id: number, body: { name?: string; html?: string }) =>
    request<EditorTemplateRead>('PATCH', `/editor-templates/${id}`, body),
  deleteEditorTemplate: (id: number) =>
    request<void>('DELETE', `/editor-templates/${id}`),

  // --- dashboard (Phase 12) ---
  getDashboardSummary: () => request<DashboardSummary>('GET', '/dashboard/summary'),
  getDashboardLayout: () => request<DashboardLayout | null>('GET', '/dashboard/layout'),
  updateDashboardLayout: (body: DashboardLayout) =>
    request<DashboardLayout>('PUT', '/dashboard/layout', body),

  // --- email integration (Phase 13) ---
  getEmailAccount: () => request<EmailAccountRead | null>('GET', '/email/account'),
  upsertEmailAccount: (body: EmailAccountUpsert) =>
    request<EmailAccountRead>('PUT', '/email/account', body),
  deleteEmailAccount: () => request<void>('DELETE', '/email/account'),
  testEmailConnection: () => request<void>('POST', '/email/test'),
  syncEmail: () => request<EmailSyncResult>('POST', '/email/sync'),
  getEmailSyncStatus: () => request<EmailSyncStatus>('GET', '/email/sync/status'),
  emailHandoff: (body: EmailHandoffRequest, files: File[] = []) => {
    const form = new FormData()
    form.set('to', body.to.join(','))
    form.set('cc', (body.cc ?? []).join(','))
    form.set('subject', body.subject)
    form.set('html', body.html)
    form.set('mode', body.mode)
    if (body.related_book_id != null) {
      form.set('related_book_id', String(body.related_book_id))
    }
    if (body.related_employee_id) {
      form.set('related_employee_id', body.related_employee_id)
    }
    if (body.in_reply_to) form.set('in_reply_to', body.in_reply_to)
    if (body.references) form.set('references', body.references)
    if (body.use_signature !== undefined) {
      form.set('use_signature', body.use_signature ? 'true' : 'false')
    }
    for (const f of files) form.append('files', f)
    return multipart<EmailHandoffResult>('/email/handoff', form)
  },

  // --- email signature (Phase 15) ---
  // Stored as a field on AppSettingsRead/Update — exposed via the standard
  // GET /settings + PATCH /settings endpoints.
  getEmailSignature: async (): Promise<{ value: string }> => {
    const r = await request<{ email_signature?: string }>('GET', '/settings')
    return { value: r.email_signature ?? '' }
  },
  setEmailSignature: async (value: string): Promise<{ value: string }> => {
    const r = await request<{ email_signature?: string }>('PATCH', '/settings', { email_signature: value })
    return { value: r.email_signature ?? '' }
  },

  // --- identity (Phase 14) ---
  getIdentity: () => request<IdentityRead>('GET', '/identity/me'),

  // --- auth (multi-user login, 2026-05-24) ---
  authMe: (signal?: AbortSignal) => request<SessionUser>('GET', '/auth/me', undefined, signal),
  login: (email: string, password: string) =>
    request<SessionUser>('POST', '/auth/login', { email, password }),
  logout: (device?: components['schemas']['LogoutRequest']) => request<void>('POST', '/auth/logout', device),
  register: (payload: RegisterRequest) =>
    request<RegisterResult>('POST', '/auth/register', payload),
  /** Replace an admin-issued temporary password before first sign-in. No
   * cookie is set — caller performs a normal `login` afterward. */
  completePasswordSetup: (payload: CompletePasswordSetupRequest) =>
    request<void>('POST', '/auth/complete-password-setup', payload),
  verifyAuthPassword: (password: string) =>
    request<void>('POST', '/auth/verify-password', { password }),
  updateLockTimer: (idleLockSeconds: number) =>
    request<SessionUser>('PATCH', '/auth/me/lock-timer', {
      idle_lock_seconds: idleLockSeconds,
    }),
  listAuthUsers: () => request<AdminUserRead[]>('GET', '/auth/users'),
  /** Admin-issued account. Response carries a one-time temporary password —
   * it is never retained or shown again after this call returns. */
  createAuthUser: (body: AdminUserCreateRequest) =>
    request<AdminUserCreateResult>('POST', '/auth/users', body),
  approveAuthUser: (id: number, body: Pick<AdminUserCreateRequest, 'role' | 'employee_id' | 'permissions' | 'employee_places'>) =>
    request<AdminUserRead>('POST', `/auth/users/${id}/approve`, body),
  listPlacesOfWork: () => request<PlaceOfWork[]>('GET', '/auth/employee-places'),
  setEmployeePlaces: (id: number, places: EmployeePlace[] | null) =>
    request<AdminUserRead>('PUT', `/auth/users/${id}/employee-places`, { places }),
  rejectAuthUser: (id: number, reason?: string | null) =>
    request<AdminUserRead>('POST', `/auth/users/${id}/reject`, { reason }),
  resetAuthPassword: (id: number, password: string) =>
    request<AdminUserRead>('POST', `/auth/users/${id}/reset-password`, { password }),
  setAuthUserRole: (id: number, role: string) =>
    request<AdminUserRead>('PATCH', `/auth/users/${id}/role`, { role }),
  /** Administrator-reviewed assignment or clearing of an account's employee identity. */
  setAuthUserLink: (id: number, employee_id: string | null) =>
    request<AdminUserRead>('PATCH', `/auth/users/${id}/link`, { employee_id }),
  disableAuthUser: (id: number) => request<AdminUserRead>('POST', `/auth/users/${id}/disable`),
  unlockAuthUser: (id: number) => request<AdminUserRead>('POST', `/auth/users/${id}/unlock`),
  /** Set/clear the single-holder default-manager flag (forms signing paths,
   * 2026-06-11 §5). Enabling on one user clears any previous holder. */
  setDefaultManager: (userId: number, enabled: boolean) =>
    request<AdminUserRead>('POST', `/auth/users/${userId}/default-manager`, { enabled }),
  /** PATCH /auth/users/{id}/line-manager — set or clear a fleet reporter's
   * line manager. Error codes: LINE_MANAGER_NOT_APPLICABLE,
   * LINE_MANAGER_NOT_ELIGIBLE (422). */
  setLineManager: (userId: number, lineManagerUserId: number | null) =>
    request<AdminUserRead>('PATCH', `/auth/users/${userId}/line-manager`, {
      line_manager_user_id: lineManagerUserId,
    }),
  listAuthAudit: (limit = 50) =>
    request<AuditEntryRead[]>('GET', `/auth/audit?limit=${limit}`),
  // Secret clearance (`books.secret`) — admin or manager.
  listSecretClearance: () => request<SecretClearanceRead[]>('GET', '/auth/secret-clearance'),
  setSecretClearance: (userId: number, enabled: boolean) =>
    request<void>('PUT', `/auth/users/${userId}/secret-clearance`, { enabled }),

  // --- permissions (granular capability matrix, 2026-05-26) ---
  /** The signed-in user's own effective capabilities — drives the UI gates. */
  myCapabilities: () => request<string[]>('GET', '/auth/me/capabilities'),
  /** Full capability catalog + per-role defaults (admin-only). */
  listCapabilities: () => request<CapabilityRead[]>('GET', '/auth/capabilities'),
  /** A user's effective caps + overrides (admin-only). */
  getUserPermissions: (id: number) =>
    request<UserPermissionRead>('GET', `/auth/users/${id}/permissions`),
  /** What a role starts with, before the account exists. */
  getRolePermissions: (role: UserRole) =>
    request<RolePermissionRead>('GET', `/auth/roles/${role}/permissions`),
  /** Set/clear one per-user override (effect null = revert to role default). */
  setUserPermission: (id: number, capability: string, effect: PermissionEffect | null) =>
    request<UserPermissionRead>('PUT', `/auth/users/${id}/permissions`, {
      capability,
      effect,
    }),
  /** Apply a batch of overrides in one call (admin matrix save); each item's
   * effect null reverts that capability to the role default. */
  setUserPermissionsBulk: (
    id: number,
    items: Array<{ capability: string; effect: PermissionEffect | null }>,
  ) => request<UserPermissionRead>('PUT', `/auth/users/${id}/permissions/bulk`, { items }),

  // --- permission requests (Task 10) ---
  /** Submit a capability request for the signed-in user.
   * The backend is idempotent — if a pending request already exists for this
   * capability it returns the existing row rather than 409. */
  requestPermission: (capability: string) =>
    request<unknown>('POST', '/permissions/requests', { capability }),
  /** List permission requests — admins see all, operators see their own. */
  listPermissionRequests: () =>
    request<PermissionRequestRead[]>('GET', '/permissions/requests'),
  /** Admin: approve or deny a request. */
  decidePermissionRequest: (
    id: number,
    body: { decision: string; window?: string; note?: string },
  ) => request<unknown>('POST', `/permissions/requests/${id}/decide`, body),

  // --- expiry (Phase B) ---
  getExpiry: (within = 90, type: 'all' | 'uae_id' | 'passport' | 'training' = 'all') =>
    request<ExpiryItem[]>('GET', `/expiry${qs({ within, type })}`),
  getExpiryBoard: (within = 90) =>
    request<ExpiryBoardOut>('GET', `/expiry/board${qs({ within })}`),
  setExpiryStage: (body: ExpiryStageIn) =>
    request<ExpiryStageOut>('PUT', '/expiry/stage', body),
  getExpirySummary: () => request<ExpirySummary>('GET', '/expiry/summary'),
  reviewRenewal: (item: ExpiryItem, file: File, signal?: AbortSignal) =>
    multipart<components['schemas']['ExpiryReview']>('/expiry/review', renewalForm(item, file), 'POST', signal),
  renewDocument: (item: ExpiryItem, file: File, expiry: string, digest: string, passportNo: string | null) => {
    const form = renewalForm(item, file)
    form.append('expiry', expiry)
    form.append('digest', digest)
    if (item.doc_type === 'passport' && passportNo !== null) form.append('passport_no', passportNo)
    return multipart<VaultEntry>('/expiry/renew', form)
  },

  // --- documents / jobs (Phase 04) ---
  generateDocument: (body: DocumentGenerateRequest) =>
    request<DocumentGenerateResponse>('POST', '/documents/generate', body),
  getJob: (jobId: string) => request<JobStatusResponse>('GET', `/jobs/${jobId}`),
  getDocument: (docId: number, versionId?: number) =>
    request<DocumentRead>('GET', `/documents/${docId}${qs({ version_id: versionId })}`),
  documentDownloadUrl: (
    docId: number,
    format: 'docx' | 'pdf',
    versionId?: number,
    original?: boolean,
  ) =>
    `${BASE}/documents/${docId}/download${qs({
      format,
      version_id: versionId,
      original: original ? true : undefined,
    })}`,
  /** Park an attachment upload for a later generate call; the returned token
   * is echoed back inside `DocumentGenerateRequest.attachments`
   * (`source: 'staged'`). Forms signing paths & attachments, 2026-06-11. */
  stageAttachment: (file: File) => {
    const form = new FormData()
    form.append('file', file)
    return multipart<StagedAttachmentRead>('/documents/attachments/stage', form)
  },
  stageAttachmentFromRecord: (body: StageFromRecordRequest) =>
    request<StagedAttachmentRead>('POST', '/documents/attachments/stage-from-record', body),
  inspectApprovedViolation: (file: File) => {
    const form = new FormData()
    form.append('file', file)
    return multipart<ApprovedViolationInspectionRead>(
      '/documents/inmate-violations/approved-imports/inspect',
      form,
    )
  },
  commitApprovedViolation: (body: ApprovedViolationImportRequest) =>
    request<ApprovedViolationImportRead>(
      'POST',
      '/documents/inmate-violations/approved-imports',
      body,
    ),

  // --- signature placement editor (approval-signature-placement plan §8) ---
  /** Cheap capability/source-state description by default; `measure: true`
   *  performs the actual Word-COM verification/layout — only call that once
   *  the workspace is genuinely opened. */
  getSignatureEditor: (documentId: number, measure = false) =>
    request<SignatureEditorRead>(
      'GET',
      `/documents/${documentId}/signature-editor${qs({ measure: measure || undefined })}`,
    ),
  /** The verified current standalone primary PDF (not the combined
   *  included-papers package) — `DocPdfCanvas`'s own `pdfUrl` mode fetches
   *  and base64-decodes this URL itself (`toBase64Url`). */
  signatureEditorPdfUrl: (documentId: number, signatureRevision: number) =>
    `${BASE}/documents/${documentId}/signature-editor/pdf?signature_revision=${signatureRevision}`,
  /** One signature's original embedded image (no crop/rotation transform),
   *  as an IDM-safe base64 blob — the drag overlay's `<img>`. */
  fetchSignatureImageBlob: (
    documentId: number,
    signatureId: string,
    signatureRevision: number,
  ): Promise<Blob> =>
    fetchPermitBlob(
      `/documents/${documentId}/signature-editor/images/${encodeURIComponent(signatureId)}` +
        `?signature_revision=${signatureRevision}`,
    ),
  /** Admin-only legacy candidate thumbnail. */
  fetchSignatureCandidateImageBlob: (documentId: number, candidateId: string): Promise<Blob> =>
    fetchPermitBlob(
      `/documents/${documentId}/signature-editor/candidates/${encodeURIComponent(candidateId)}/image`,
    ),
  /** The standalone primary PDF with only *signatureId* hidden — the drag
   *  preview's `DocPdfCanvas` background, swapped in while that signature is
   *  selected/dragging. Same base64 `pdfUrl` mode as `signatureEditorPdfUrl`. */
  signatureEditorBackgroundUrl: (
    documentId: number,
    signatureId: string,
    signatureRevision: number,
  ) =>
    `${BASE}/documents/${documentId}/signature-editor/background` +
    `?signature_id=${encodeURIComponent(signatureId)}&signature_revision=${signatureRevision}`,
  identifySignature: (documentId: number, body: SignatureIdentifyRequest) =>
    request<SignatureEditorRead>(
      'POST',
      `/documents/${documentId}/signature-identifications`,
      body,
    ),
  moveSignature: (documentId: number, signatureId: string, body: SignaturePositionRequest) =>
    request<SignatureEditorRead>(
      'PUT',
      `/documents/${documentId}/signatures/${encodeURIComponent(signatureId)}/position`,
      body,
    ),
  reassignSignature: (documentId: number, signatureId: string, body: SignatureReassignRequest) =>
    request<SignatureEditorRead>(
      'PUT',
      `/documents/${documentId}/signatures/${encodeURIComponent(signatureId)}/identity`,
      body,
    ),
  getSignatureHistory: (documentId: number) =>
    request<SignatureHistoryRead>('GET', `/documents/${documentId}/signature-history`),
  /** Retained historical copy download URL — the original signing-path
   *  DOCX lock still applies server-side. */
  signatureHistoryDownloadUrl: (documentId: number, revision: number, format: 'docx' | 'pdf') =>
    `${BASE}/documents/${documentId}/signature-history/${revision}/download?format=${format}`,

  // --- monthly time sheet (site JD 908) ---
  /** The printable designation catalog, in the rank order both workbooks
   *  print. `timesheet.view` — reading the print order is not a write. */
  listDesignations: () =>
    request<TimesheetDesignationRead[]>('GET', '/timesheet/designations'),
  createTimesheetDesignation: (input: TimesheetDesignationCreate) =>
    request<TimesheetDesignationRead>('POST', '/timesheet/designations', input),
  updateTimesheetDesignation: (id: number, input: TimesheetDesignationUpdate) =>
    request<TimesheetDesignationRead>(
      'PATCH',
      `/timesheet/designations/${encodeURIComponent(String(id))}`,
      input,
    ),
  setTimesheetRoster: (p: { year: number; month: number } & TimesheetRosterBatch) =>
    request<void>('PUT', `/timesheet/${p.year}/${p.month}/roster`, {
      assignments: p.assignments,
    }),
  /** Re-rank the whole catalog. `timesheet.edit`, and the payload must be
   *  EVERY id exactly once — a partial list is refused with
   *  `DESIGNATION_ORDER_INCOMPLETE`. Answers with the catalog as re-ranked. */
  reorderDesignations: (ids: number[]) =>
    request<TimesheetDesignationRead[]>('PUT', '/timesheet/designations/order', { ids }),
  getTimesheet: (p: TimesheetMonth) =>
    request<TimesheetGridResponse>(
      'GET',
      `/timesheet/${p.year}/${p.month}${qs({ sheet: p.sheet })}`,
    ),
  /** Every month write answers with the REFRESHED grid (200, not 204), so a
   *  caller never needs a second fetch to see the effect of its own write. */
  setTimesheetCell: (p: TimesheetMonth, payload: TimesheetCellUpdate) =>
    request<TimesheetGridResponse>(
      'PUT',
      `/timesheet/${p.year}/${p.month}/cell${qs({ sheet: p.sheet })}`,
      payload,
    ),
  patchTimesheetPeriod: (p: TimesheetMonth, payload: TimesheetPeriodPatch) =>
    request<TimesheetGridResponse>(
      'PATCH',
      `/timesheet/${p.year}/${p.month}${qs({ sheet: p.sheet })}`,
      payload,
    ),
  closeTimesheetMonth: (p: TimesheetMonth) =>
    request<TimesheetGridResponse>(
      'POST',
      `/timesheet/${p.year}/${p.month}/close${qs({ sheet: p.sheet })}`,
    ),
  reopenTimesheetMonth: (p: TimesheetMonth) =>
    request<TimesheetGridResponse>(
      'POST',
      `/timesheet/${p.year}/${p.month}/reopen${qs({ sheet: p.sheet })}`,
    ),
  /** Accepting a joiner's starting point is an acknowledgement, not a
   *  correction: it writes no override row and answers 204. */
  acknowledgeTimesheetStart: (p: TimesheetMonth, employeeId: string) =>
    request<void>('POST', `/timesheet/${p.year}/${p.month}/start-ack`, {
      employee_id: employeeId,
    }),
  /** Producing a month's workbook freezes it unless forced past blocking checks. */
  fetchTimesheetExport: async (
    p: TimesheetMonth & { variant: TimesheetVariant; force?: boolean },
    fallbackName: string,
  ): Promise<DownloadedFile & { draft: boolean }> => {
    const res = await fetchAttachmentResponse(
      `/timesheet/${p.year}/${p.month}/export${qs({ sheet: p.sheet, variant: p.variant, force: p.force || undefined })}`,
    )
    return {
      ...await readAttachment(res, fallbackName),
      draft: res.headers.get('X-Timesheet-Draft') === 'true',
    }
  },
  /** One employee's own sheet. Freezes nothing; `months: 2` is the departure
   *  handover — the month named plus the one before it, in one workbook. */
  fetchTimesheetEmployeeExport: (
    p: { employeeId: string; year: number; month: number; months?: 1 | 2 },
    fallbackName: string,
  ) =>
    fetchAttachment(
      `/timesheet/employee/${encodeURIComponent(p.employeeId)}/${p.year}/${p.month}/export${qs({ months: p.months })}`,
      fallbackName,
    ),

  // --- monthly inmate violation register (wayfinder #91) ---
  /** One Violation month: live entries while open, frozen entries once closed. */
  getInmateRegisterMonth: (p: InmateRegisterMonthParams) =>
    request<InmateRegisterMonth>('GET', `/inmate-violations/statistics/${p.year}/${p.month}`),
  /** The closed inmate nationality list and its known alternate labels. */
  listInmateNationalities: () =>
    request<InmateNationalityList>('GET', '/inmate-violations/nationalities'),
  getInmateRegisterAwaitingClose: () =>
    request<InmateAwaitingClose>('GET', '/inmate-violations/statistics/awaiting-close'),
  getInmateRegisterCandidates: (p: InmateRegisterMonthParams, stage: 'review' | 'approve') =>
    request<InmateWorkflowCandidate[]>(
      'GET',
      `/inmate-violations/statistics/${p.year}/${p.month}/candidates${qs({ stage })}`,
    ),
  prepareInmateRegisterMonth: (p: InmateRegisterMonthParams, body: InmateRegisterPrepare) =>
    request<InmateRegisterMonth>(
      'POST',
      `/inmate-violations/statistics/${p.year}/${p.month}/prepare`,
      body,
    ),
  reviewInmateRegisterMonth: (p: InmateRegisterMonthParams, body: InmateRegisterReview) =>
    request<InmateRegisterMonth>(
      'POST',
      `/inmate-violations/statistics/${p.year}/${p.month}/review`,
      body,
    ),
  returnInmateRegisterMonth: (p: InmateRegisterMonthParams, body: InmateRegisterReturn) =>
    request<InmateRegisterMonth>(
      'POST',
      `/inmate-violations/statistics/${p.year}/${p.month}/return`,
      body,
    ),
  approveInmateRegisterMonth: (p: InmateRegisterMonthParams, body: InmateRegisterApprove) =>
    request<InmateRegisterMonth>(
      'POST',
      `/inmate-violations/statistics/${p.year}/${p.month}/approve`,
      body,
    ),
  /** Reopen a closed month with a recorded reason. */
  reopenInmateRegisterMonth: (p: InmateRegisterMonthParams, body: InmateRegisterReopen) =>
    request<InmateRegisterMonth>(
      'POST',
      `/inmate-violations/statistics/${p.year}/${p.month}/reopen`,
      body,
    ),
  createInmateManualRow: (p: InmateRegisterMonthParams, body: InmateManualRowIn) =>
    request<InmateRegisterMonth>(
      'POST',
      `/inmate-violations/statistics/${p.year}/${p.month}/manual-rows`,
      body,
    ),
  updateInmateManualRow: (rowId: number, body: InmateManualRowPatch) =>
    request<InmateRegisterMonth>(
      'PATCH',
      `/inmate-violations/statistics/manual-rows/${rowId}`,
      body,
    ),
  deleteInmateManualRow: (rowId: number) =>
    request<InmateRegisterMonth>(
      'DELETE',
      `/inmate-violations/statistics/manual-rows/${rowId}`,
    ),
  /** Fill in an uploaded approved copy so its occurrences become countable. */
  completeInmateImport: (bookId: number, body: InmateCompletionIn) =>
    request<InmateRegisterMonth>(
      'POST',
      `/inmate-violations/statistics/completions/${bookId}`,
      body,
    ),
  /** The register workbook. Downloading NEVER closes the month.
   *
   *  `populations` narrows the table blocks; omitted, the server carries every
   *  group, because an export must not silently drop a filed occurrence.
   */
  fetchInmateRegisterExport: (
    p: InmateRegisterMonthParams & {
      language?: 'ar' | 'en'
      populations?: readonly InmatePopulation[]
    },
    fallbackName: string,
  ) => {
    const query = new URLSearchParams()
    if (p.language) query.set('language', p.language)

    for (const key of p.populations ?? []) query.append('populations', key)
    const suffix = query.size > 0 ? `?${query.toString()}` : ''
    return fetchAttachment(
      `/inmate-violations/statistics/${p.year}/${p.month}/export${suffix}`,
      fallbackName,
    )
  },

  // --- notifications (Phase 4 LAN) ---
  /** JSON safety-poll fallback; used when EventSource is unavailable. */
  getNotificationCounts: () =>
    request<NotificationCounts>('GET', '/notifications/counts'),
  getDecisionNotices: (after?: string) =>
    request<DecisionNoticesResponse>('GET', `/notifications/decisions${qs({ after })}`),
  markDecisionsSeen: () =>
    request<void>('POST', '/notifications/decisions/seen'),
  getBookPostNotices: (afterId?: number) =>
    request<PostNotices>('GET', `/book-post/notices${qs({ after_id: afterId })}`),
  markBookPostNoticesSeen: (ids: number[]) =>
    request<void>('POST', '/book-post/notices/seen', { ids }),

  // --- web push (Phase 5 LAN) ---
  getVapidPublicKey: (signal?: AbortSignal) => request<{ public_key: string }>('GET', '/push/vapid-public-key', undefined, signal),
  subscribePush: (sub: {
    endpoint: string
    keys: { p256dh: string; auth: string }
    locale?: string
  }, signal?: AbortSignal) => request<void>('POST', '/push/subscribe', sub, signal),
}

// --- Unified Notify (WhatsApp → SMS fallback) --------------------------------
export interface NotifyStatus {
  id: number
  event_type: string
  event_ref: string
  language: string
  channel: 'whatsapp' | 'sms' | null
  status: 'queued' | 'sent' | 'failed' | 'skipped'
  skip_reason?: 'default_off' | 'user_off' | null
  delivery_state: string | null
  fell_back: boolean
  fallback_reason: string | null
  error: string | null
  created_at: string
}

export interface NotifySendResponse {
  status: string
  channel: string | null
  fell_back: boolean
  message_id: string | null
  error: string | null
}

export function sendNotify(
  eventType: string,
  recordId: number,
): Promise<NotifySendResponse> {
  return request<NotifySendResponse>('POST', '/notify/send', {
    event_type: eventType,
    record_id: recordId,
  })
}

export function getNotifyStatus(
  eventType: string,
  recordId: number,
): Promise<{ enabled: boolean; last: NotifyStatus | null }> {
  return request<{ enabled: boolean; last: NotifyStatus | null }>(
    'GET',
    `/notify/status?event_type=${encodeURIComponent(eventType)}&record_id=${recordId}`,
  )
}

export function refreshNotifyDelivery(notifyId: number): Promise<NotifyMessageRead> {
  return request<NotifyMessageRead>('POST', `/notify/${notifyId}/refresh-delivery`)
}

// ── Debug console (system.admin) ─────────────────────────────────────────────
export type DebugStatus = 'ok' | 'warn' | 'fail'
export interface DebugCheck { id: string; label: string; status: DebugStatus; detail: string; hint: string }
export interface DebugFile { path: string; exists: boolean; size_bytes: number; modified: string | null }
export interface DebugOverview {
  checks: DebugCheck[]
  stats: Record<string, string | number | boolean | null>
  files: Record<string, DebugFile>
  crash_reports: { count: number; latest: string | null }
  scheduler: { running: boolean; disabled_by_env: boolean; jobs: { id: string; name: string; next_run: string | null }[] }
  machine: DebugMachine
}
export interface DebugMachine {
  cpu_percent: number | null; cpu_count: number | null
  ram_total_bytes: number | null; ram_available_bytes: number | null
  boot_uptime_seconds: number | null
  net_received_bytes: number | null; net_sent_bytes: number | null
  services: Record<string, string>
}
export type DebugLogEntry = { ts: string | null; level: string; logger: string; msg: string; exc?: string } & Record<string, unknown>
export type DebugLogSource = 'app' | 'stdout' | 'stderr'
export interface DebugIssue {
  id: string; source: string; level: string; logger: string; title: string
  count: number; first_seen: string | null; last_seen: string | null; sample: DebugLogEntry
}
export interface DebugRequest { ts: string; method: string; path: string; status: number; ms: number }
export interface DebugDiagnosis {
  id: string; engine: string; issue_id: string | null; status: 'running' | 'done' | 'failed'; at: string
  output?: string; error?: string; seconds?: number
}
export interface DebugAskBody { issue_id?: string | null; note?: string; engine?: 'claude' | 'codex' | null }

export const debugApi = {
  overview: () => request<DebugOverview>('GET', '/debug/overview'),
  issues: () => request<DebugIssue[]>('GET', '/debug/issues'),
  requests: () => request<DebugRequest[]>('GET', '/debug/requests'),
  logs: (p: { source: DebugLogSource; level: string; q: string; limit: number }) =>
    request<{ source: string; path: string; size_bytes: number; entries: DebugLogEntry[] }>(
      'GET',
      `/debug/logs?${new URLSearchParams({ ...p, limit: String(p.limit) }).toString()}`,
    ),
  ai: () => request<{ engines: ('claude' | 'codex')[]; runs_as: string | null }>('GET', '/debug/ai'),
  prompt: (body: DebugAskBody) => request<{ prompt: string }>('POST', '/debug/prompt', body),
  diagnose: (body: DebugAskBody) => request<DebugDiagnosis>('POST', '/debug/diagnose', body),
  diagnosis: (id: string) => request<DebugDiagnosis>('GET', `/debug/diagnose/${id}`),
  clientError: (body: { message: string; stack?: string; url?: string; kind?: string }) =>
    request<void>('POST', '/debug/client-error', body),
}
