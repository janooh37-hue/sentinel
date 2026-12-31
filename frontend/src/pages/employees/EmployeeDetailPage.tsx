/**
 * Employee Detail page — `/employees/:id`.
 *
 * The directory link and Ctrl+K hand off to search. The employee stays in
 * view alongside the selected section on desktop and above it on phones.
 *
 * Default tab: profile.
 * Calls recordRecentEmployee when data loads.
 */

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, Pencil, Search } from 'lucide-react'
import { useCallback, useContext, useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { useShortcutAction } from '@/lib/useKeyboardShortcuts'

import { canOpenPapers } from '@/lib/paperAccess'
import { useCapabilities } from '@/lib/useCapabilities'
import { useUrlOverlay } from '@/lib/urlState'
import {
  DocumentViewerDialog,
} from '@/components/ui/document-viewer-dialog'
import { statusDetailText } from '@/components/employees/statusDetail'
import { ApiError, api } from '@/lib/api'
import type { EmployeeStatus } from '@/lib/api'
import { TRAINING_VIEW_CAP } from '@/lib/training'
import { AuthContext } from '@/lib/authContext'
import { isQuickActionAllowed } from '@/lib/dashboardLayout'
import { NotFoundPage } from '@/pages/NotFoundPage'
import { pickEmployeeName } from '@/lib/employeeName'
import { recordRecentEmployee } from '@/lib/employeeRecents'
import {
  generatedDocViewerItem,
  type PreviewDoc,
} from '@/lib/docPreview'
import { useEmployeeSheetDownload } from '@/pages/timesheet/useTimesheet'

import { EmployeeGapsCard } from './EmployeeGapsCard'
import { EmployeeLoadError } from './EmployeeLoadError'
import { EmployeeNotes } from './EmployeeNotes'
import { EmployeeIdCard } from './EmployeeIdCard'
import type { Tab } from './EmployeeTabChips'
import { EmployeeTabChips } from './EmployeeTabChips'
import { StatusDialog } from './StatusDialog'
import { AbsencesTab } from './tabs/AbsencesTab'
import { ActivityTab } from './tabs/ActivityTab'
import { AttendanceTab } from './tabs/AttendanceTab'
import { DocumentsTab } from './tabs/DocumentsTab'
import { eligibleFiledPdfs } from './tabs/profilePdfNaming'
import { LeavesTab } from './tabs/LeavesTab'
import { sendingPoll } from '@/lib/smsDelivery'
import { useScopedRead } from './useScopedRead'
import { MessagesTab } from './tabs/MessagesTab'
import { ProfileTab } from './tabs/ProfileTab'
import { TrainingTab } from './tabs/TrainingTab'
import { ViolationsTab } from './tabs/ViolationsTab'
import { UniformTab } from './tabs/UniformTab'

const VALID_TABS = new Set<Tab>([
  'profile',
  'documents',
  'leaves',
  'training',
  'absences',
  'messages',
  'activity',
  'attendance',
  'violations',
  'uniform',
])

const BELOW_LG_QUERY = '(width < 64rem)'

const COMPACT_STATUS_DOT: Record<EmployeeStatus, string> = {
  Active: 'bg-success',
  Resigned: 'bg-warning',
  Terminated: 'bg-destructive',
  Transferred: 'bg-info',
  Loaned: 'bg-success',
}

function useIsBelowLg(): boolean {
  const [belowLg, setBelowLg] = useState(
    () => typeof window !== 'undefined' && window.matchMedia(BELOW_LG_QUERY).matches,
  )
  useEffect(() => {
    if (typeof window === 'undefined') return
    const mql = window.matchMedia(BELOW_LG_QUERY)
    const onChange = (): void => setBelowLg(mql.matches)
    mql.addEventListener('change', onChange)
    return () => mql.removeEventListener('change', onChange)
  }, [])
  return belowLg
}

function formatCompactDays(days: number, language: string): string {
  try {
    // Latin digits in Arabic too, like the rest of the app; the default
    // numbering for 'ar' differs between ICU builds (5 vs ٥).
    return new Intl.NumberFormat(language || 'en', {
      style: 'unit',
      unit: 'day',
      unitDisplay: 'narrow',
      numberingSystem: 'latn',
    }).format(days)
  } catch {
    return String(days)
  }
}

function compactInitials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('')
}

function tabFromSearch(params: URLSearchParams): Tab {
  const value = params.get('tab')
  return value && VALID_TABS.has(value as Tab) ? (value as Tab) : 'profile'
}
export function EmployeeDetailPage(): React.JSX.Element {

  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const { i18n, t } = useTranslation()
  const { has, isLoading: capabilitiesLoading } = useCapabilities()
  const isBelowLg = useIsBelowLg()
  const [mobileDetailsOpen, setMobileDetailsOpen] = useState(false)
  const mobileDetailsId = useId()
  const user = useContext(AuthContext)?.user ?? null
  const isSelf = !!user?.employee_id && user.employee_id === id
  const action = searchParams.get('action')
  const editOverlay = useUrlOverlay('action')
  const docOverlay = useUrlOverlay('doc')
  const canViewUniform = has('uniform.view')
  const canViewTraining = has(TRAINING_VIEW_CAP)
  const canViewAbsences = has('leaves.view')
  // A shared link to a hidden tab opens the profile instead.
  const requestedTab = tabFromSearch(searchParams)
  const tab = (requestedTab === 'uniform' && !canViewUniform)
    || (requestedTab === 'training' && !canViewTraining)
    || (requestedTab === 'absences' && !canViewAbsences)
    ? 'profile'
    : requestedTab
  const rawOpenId = searchParams.get('open')
  const parsedOpenId = rawOpenId && /^\d+$/.test(rawOpenId) ? Number(rawOpenId) : null
  const violationOpenId =
    tab === 'violations' && Number.isSafeInteger(parsedOpenId) && (parsedOpenId ?? 0) > 0
      ? parsedOpenId
      : null
  const handleTabChange = useCallback(
    (nextTab: Tab) => {
      setSearchParams((previous) => {
        const next = new URLSearchParams(previous)
        if (nextTab === 'profile') next.delete('tab')
        else next.set('tab', nextTab)
        next.delete('open')
        return next
      }, { replace: true })
    },
    [setSearchParams],
  )
  const consumeViolationOpen = useCallback(() => {
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous)
      next.set('tab', 'violations')
      next.delete('open')
      return next
    }, { replace: true })
  }, [setSearchParams])
  const openViolation = useCallback(
    (violationId: number) => {
      setSearchParams((previous) => {
        const next = new URLSearchParams(previous)
        next.set('tab', 'violations')
        next.set('open', String(violationId))
        return next
      })
    },
    [setSearchParams],
  )
  // Gaps-card → ProfileTab handoff: which field to open an inline editor for.
  const [fixField, setFixField] = useState<string | null>(null)
  const [localPreview, setLocalPreview] = useState<{
    docs: PreviewDoc[]
    index: number
  } | null>(null)
  const handleFixHandled = useCallback(() => setFixField(null), [])
  const qc = useQueryClient()
  // One employee's own sheet. `download` never rejects — `onError` has already
  // shown the operator the server's message — so `void` is the whole handler.
  const employeeSheet = useEmployeeSheetDownload()


  useShortcutAction('focusSearch', () => {
    // Never leave a modal (including a pending batch upload) behind.
    if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return false
    void navigate('/employees', { state: { focusEmployeeSearch: true } })
  })

  const { snapshot: data, data: current, isPending, error, refetch } = useScopedRead(
    ['employee-detail', id, 'profile'],
    (signal) => api.getEmployeeDetail(id!, signal),
    (detail, failure) => sendingPoll(detail?.recent_sms, failure),
  )
  const {
    data: vaultTree,
    isLoading: vaultLoading,
    isError: vaultError,
    refetch: refetchVault,
  } = useQuery({
    queryKey: ['vault', id],
    queryFn: () => api.getVault(id!),
    enabled: !!id,
  })
  const statusOpen = action === 'status' && has('employees.edit')
  const recentPreviewDocs: PreviewDoc[] = data?.recent_documents.map((doc) => ({
    id: doc.id,
    name: doc.ref_number || doc.template_id,
  })) ?? []
  const linkedDocIndex = recentPreviewDocs.findIndex((doc) => String(doc.id) === docOverlay.value)
  const preview = localPreview ?? (
    linkedDocIndex >= 0 ? { docs: recentPreviewDocs, index: linkedDocIndex } : null
  )

  const openDocPreview = useCallback((docs: PreviewDoc[], index = 0) => {
    const doc = docs[index]
    if (!doc) return
    setLocalPreview({ docs, index })
    // Only documents resolvable from the record get a shareable `?doc=`.
    if (data?.recent_documents.some((item) => item.id === doc.id)) docOverlay.open(String(doc.id))
  }, [data?.recent_documents, docOverlay.open])

  useEffect(() => {
    if (!data || capabilitiesLoading) return
    if (action === 'status') {
      if (!has('employees.edit')) editOverlay.close()
    } else if (action) {
      editOverlay.close()
    }
  }, [action, capabilitiesLoading, data, editOverlay.close, has])

  useEffect(() => {
    if (data && docOverlay.value && linkedDocIndex < 0) docOverlay.close()
  }, [data, docOverlay.close, docOverlay.value, linkedDocIndex])

  // Record this profile in recents (for the lookup-page "recently opened" card).
  useEffect(() => {
    if (data?.employee) {
      recordRecentEmployee(data.employee)
    }
  }, [data?.employee])

  if (isPending && !data) {
    return (
      <div className="mx-auto max-w-[1180px] px-4 py-6 text-muted-foreground md:px-8">
        {t('common.loading')}
      </div>
    )
  }
  if (error instanceof ApiError && error.status === 404) return <NotFoundPage />
  const loadError = error && <EmployeeLoadError error={error} retry={() => void refetch()} />
  // A transient refresh failure must not unmount an editor or upload queue.
  if (!data || (error instanceof ApiError && error.status < 500)) return <>{loadError}</>

  const name = pickEmployeeName(data.employee, i18n.language)
  const canEdit = has('employees.edit')
  const canChangeId = has('employees.change_id')
  const canCreateDoc = has('documents.generate') && canOpenPapers(has)
  const canAddLeave = isQuickActionAllowed('Leave Application Form', has)
  const hasMobileActions = canCreateDoc || canAddLeave || canEdit || canChangeId
  const statusText = statusDetailText(t, data.employee)
  const photoSrc = `/api/v1/employees/${encodeURIComponent(data.employee.id)}/photo?v=${data.employee.photo_version ?? ''}`
  const leavesBadge = formatCompactDays(data.stats.leaves_taken_days, i18n.language)
  const vaultReady =
    !vaultLoading &&
    !vaultError &&
    vaultTree !== undefined &&
    vaultTree.employee_id === data.employee.id
  const filedPdfs = vaultReady ? eligibleFiledPdfs(vaultTree, data.employee.id) : []
  const documentsChipCount = vaultReady ? data.stats.documents + filedPdfs.length : null

  const handleEdit = (): void => {
    void navigate(`/employees/${encodeURIComponent(data.employee.id)}/edit`)
  }
  const handleAddLeave = (): void => {
    void navigate(`/services/leave_application?employee_id=${encodeURIComponent(data.employee.id)}`)
  }
  const handleGenerate = (): void => {
    void navigate(`/services?employee_id=${encodeURIComponent(data.employee.id)}`)
  }
  const handleFixGap = (field?: string): void => {
    if (field) {
      handleTabChange('profile')
      setFixField(field)
      setMobileDetailsOpen(false)
    } else {
      handleEdit()
    }
  }

  return (
    // Single column root: the app shell lays route children out horizontally,
    // so a fragment would place the band beside the content instead of above it.
    <div className="flex flex-1 flex-col overflow-auto bg-background max-md:min-w-0">
      <header className="shrink-0 border-b border-hairline bg-surface">
        <div className="mx-auto flex max-w-[1180px] flex-wrap items-center justify-between gap-x-4 px-3 py-2 sm:px-6 md:px-8">
          <h1 className="text-lg font-semibold">{t('employees.lookup.fileTitle')}</h1>
          <Link
            to="/employees"
            state={{ focusEmployeeSearch: true }}
            aria-keyshortcuts="Control+k Meta+k"
            className="inline-flex min-h-11 items-center gap-2 rounded-md px-2 text-sm font-medium text-primary-text hover:bg-surface-tinted"
          >
            <Search className="size-4 shrink-0" aria-hidden />
            {t('employees.lookup.searchDirectory')}
            <kbd aria-hidden dir="ltr" className="hidden rounded border px-1.5 py-0.5 text-xs text-muted-foreground md:inline-flex pointer-coarse:hidden">
              Ctrl K
            </kbd>
          </Link>
        </div>
      </header>
      {loadError}

      {/* ── Main page layout ──────────────────────────────────────────────────── */}
      <div className="mx-auto w-full max-w-[1180px] px-3 py-4 pb-20 sm:px-6 md:px-8 md:py-6">
        <div className="grid items-start gap-4 max-md:grid-cols-1 lg:grid-cols-[350px_1fr] lg:gap-5">
          {isBelowLg ? (
            /* Compact mobile/tablet identity strip so tabs & content stay above the fold. */
            <div className="flex flex-col gap-3 max-md:min-w-0">
              <div
                data-testid="employee-mobile-identity"
                className="rounded-2xl p-3.5 text-white"
                style={{ background: 'var(--hero-grad)' }}
              >
                <div className="flex items-center gap-3 max-md:grid max-md:grid-cols-[auto_minmax(0,1fr)] max-md:items-start">
                  <div className="relative h-12 w-12 shrink-0 overflow-hidden rounded-xl bg-white/15 ring-1 ring-white/20">
                    {data.employee.has_photo ? (
                      <img
                        src={photoSrc}
                        alt=""
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <span
                        aria-hidden
                        className="flex h-full w-full items-center justify-center text-sm font-bold"
                      >
                        {compactInitials(name)}
                      </span>
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-[0.98em] font-bold leading-snug max-md:wrap-anywhere md:truncate" dir="auto">
                      {name}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[0.75em]">
                      <bdi dir="ltr" className="font-mono opacity-80 max-md:min-w-0 max-md:wrap-anywhere">
                        {data.employee.id}
                      </bdi>
                      {canEdit ? (
                        <button
                          type="button"
                          onClick={() => editOverlay.open('status')}
                          aria-label={t('employees.statusDialog.title')}
                          className="inline-flex max-w-full items-center gap-1 rounded-full bg-white/15 px-2 py-0.5 text-start font-semibold transition-colors hover:bg-white/25 pointer-coarse:min-h-[32px] pointer-coarse:px-2.5 max-md:min-h-11"
                        >
                          <span
                            className={`h-1.5 w-1.5 shrink-0 rounded-full ${COMPACT_STATUS_DOT[data.employee.status] ?? 'bg-muted'}`}
                            aria-hidden
                          />
                          <span className="max-md:min-w-0 max-md:wrap-anywhere md:truncate">{statusText}</span>
                          <Pencil className="h-2.5 w-2.5 shrink-0 opacity-75" aria-hidden />
                        </button>
                      ) : (
                        <span className="inline-flex max-w-full items-center gap-1 rounded-full bg-white/15 px-2 py-0.5 text-start font-semibold">
                          <span
                            className={`h-1.5 w-1.5 shrink-0 rounded-full ${COMPACT_STATUS_DOT[data.employee.status] ?? 'bg-muted'}`}
                            aria-hidden
                          />
                          <span className="max-md:min-w-0 max-md:wrap-anywhere md:truncate">{statusText}</span>
                        </span>
                      )}
                      {data.missing_fields.length > 0 && (
                        <span className="rounded-full bg-amber-400/20 px-2 py-0.5 font-semibold text-amber-200 max-md:min-w-0 max-md:wrap-anywhere">
                          {t('employee.gaps.sectionMissing', { count: data.missing_fields.length })}
                        </span>
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-expanded={mobileDetailsOpen}
                    aria-controls={mobileDetailsOpen ? mobileDetailsId : undefined}
                    aria-label={
                      mobileDetailsOpen
                        ? t('activityStatement.collapse')
                        : t('activityStatement.expand')
                    }
                    onClick={() => setMobileDetailsOpen((open) => !open)}
                    className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl border border-white/20 bg-white/10 text-white transition-colors hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 max-md:col-span-full max-md:w-full max-md:justify-between max-md:gap-2 max-md:px-3 max-md:py-1.5 max-md:text-start max-md:text-sm"
                  >
                    <span className="md:hidden">{t(mobileDetailsOpen ? 'activityStatement.collapse' : 'activityStatement.expand')}</span>
                    <ChevronDown
                      className={`h-4 w-4 shrink-0 transition-transform ${mobileDetailsOpen ? 'rotate-180' : ''}`}
                      aria-hidden
                    />
                  </button>
                </div>

                {!mobileDetailsOpen && hasMobileActions && (
                  <div
                    data-testid="employee-mobile-actions"
                    className="mt-3 flex flex-wrap gap-2 max-md:[&>button]:min-h-11 max-md:[&>button]:flex-auto max-md:[&>button]:text-center max-md:[&>button]:whitespace-normal max-md:[&>button]:wrap-anywhere"
                  >
                    {canCreateDoc && (
                      <button
                        type="button"
                        onClick={handleGenerate}
                        className="flex min-h-11 min-w-0 flex-1 items-center justify-center rounded-full bg-primary-soft px-3 py-1.5 text-[0.78em] font-semibold text-primary-on-soft transition-colors hover:underline"
                      >
                        {t('employee.card.createDoc')}
                      </button>
                    )}
                    {canAddLeave && (
                      <button
                        type="button"
                        onClick={handleAddLeave}
                        className="flex min-h-[40px] flex-1 items-center justify-center whitespace-nowrap rounded-full border border-white/25 bg-white/15 px-3 py-1.5 text-[0.78em] font-medium transition-colors hover:bg-white/25 pointer-coarse:min-h-[44px]"
                      >
                        {t('employee.card.addLeave')}
                      </button>
                    )}
                    {(canEdit || canChangeId) && (
                      <button
                        type="button"
                        onClick={handleEdit}
                        className="flex min-h-[40px] flex-1 items-center justify-center whitespace-nowrap rounded-full border border-white/25 bg-white/15 px-3 py-1.5 text-[0.78em] font-medium transition-colors hover:bg-white/25 pointer-coarse:min-h-[44px]"
                      >
                        {t(canEdit ? 'employee.card.edit' : 'employees.idChange.correct')}
                      </button>
                    )}
                  </div>
                )}
              </div>

              {mobileDetailsOpen && (
                <div id={mobileDetailsId} className="flex flex-col gap-3 max-md:min-w-0">
                  <EmployeeIdCard
                    employee={data.employee}
                    onEdit={handleEdit}
                    onAddLeave={handleAddLeave}
                    onGenerate={handleGenerate}
                    onTimesheet={(span) =>
                      void employeeSheet.download({ employeeId: data.employee.id, ...span })
                    }
                    onChangeStatus={() => editOverlay.open('status')}
                  />
                  {canEdit && (
                    <EmployeeGapsCard
                      missing={data.missing_fields}
                      completeness={data.completeness}
                      onFix={handleFixGap}
                    />
                  )}
                </div>
              )}
            </div>
          ) : (
            /* Desktop sidebar — sticky on lg+ */
            <div className="flex flex-col gap-4 lg:sticky lg:top-5">
              <EmployeeIdCard
                employee={data.employee}
                onEdit={handleEdit}
                onAddLeave={handleAddLeave}
                onGenerate={handleGenerate}
                onTimesheet={(span) =>
                  void employeeSheet.download({ employeeId: data.employee.id, ...span })
                }
                onChangeStatus={() => editOverlay.open('status')}
              />
              {canEdit && (
                <EmployeeGapsCard
                  missing={data.missing_fields}
                  completeness={data.completeness}
                  onFix={handleFixGap}
                />
              )}
            </div>
          )}

          {/* Main column — chip tabs + active tab body */}
          <div className="min-w-0" key={data.employee.id}>
            <EmployeeNotes employeeId={data.employee.id} />
            <EmployeeTabChips
              active={tab}
              counts={{
                documents: documentsChipCount,
                leaves: leavesBadge,
                absences: current?.stats.absence_days ?? null,
                violations: data.stats.violations,
                // The chip carries no count: the number that matters is per day,
                // and the tab body owns the month it is showing.
                attendance: null,
                messages: data.recent_sms.length,
                profileGaps: data.missing_fields.length,
              }}
              onChange={handleTabChange}
              showTraining={canViewTraining}
              showAbsences={canViewAbsences}
              showUniform={canViewUniform}
            />
            <div id="employee-tab-panel" role="tabpanel" aria-labelledby={`employee-tab-${tab}`} tabIndex={0}>
            {tab === 'profile' && (
              <ProfileTab
                employee={data.employee}
                missing={data.missing_fields}
                requestedFixField={fixField}
                onFixHandled={handleFixHandled}
              />
            )}
            {tab === 'documents' && (
              <DocumentsTab
                key={data.employee.id}
                employeeId={data.employee.id}
                docs={data.recent_documents}
                employeeName={name}
                totalCount={data.stats.documents}
                filedPdfs={filedPdfs}
                vaultLoading={vaultLoading}
                vaultError={vaultError}
                onRetryVault={() => {
                  void refetchVault()
                }}
                onPreviewDocs={openDocPreview}
              />
            )}
            {tab === 'leaves' && (
              <LeavesTab
                employeeId={data.employee.id}
                leaves={data.recent_leaves}
                onPreviewDocs={openDocPreview}
              />
            )}
            {tab === 'training' && <TrainingTab employeeId={data.employee.id} />}
            {tab === 'absences' && <AbsencesTab employeeId={data.employee.id} />}
            {tab === 'violations' && (
              <ViolationsTab
                employeeId={data.employee.id}
                violations={data.recent_violations}
                totalCount={data.stats.violations}
                openId={violationOpenId}
                onOpenConsumed={consumeViolationOpen}
                onPreviewDocs={openDocPreview}
              />
            )}
            {tab === 'activity' && (
              <ActivityTab
                employeeId={data.employee.id}
                onPreviewDocs={openDocPreview}
                onOpenViolation={openViolation}
                onOpenTab={handleTabChange}
              />
            )}
            {tab === 'attendance' && id && <AttendanceTab employeeId={id} employeeName={name} isSelf={isSelf} />}
            {tab === 'uniform' && <UniformTab employeeId={data.employee.id} />}
            {tab === 'messages' && (
              <MessagesTab
                messages={data.recent_sms}
                onRecheck={async () => {
                  await qc.invalidateQueries({ queryKey: ['employee-detail', id] })
                }}
              />
            )}
            </div>
          </div>
        </div>
      </div>

      {statusOpen && (
        <StatusDialog
          open
          employee={data.employee}
          onOpenChange={(open) => { if (!open) editOverlay.close() }}
        />
      )}
      {preview ? (
        <DocumentViewerDialog
          items={preview.docs.map(generatedDocViewerItem)}
          startIndex={preview.index}
          onClose={() => {
            if (docOverlay.value) docOverlay.close()
            setLocalPreview(null)
          }}
        />
      ) : null}
    </div>
  )
}
