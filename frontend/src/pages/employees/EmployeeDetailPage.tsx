/**
 * Employee Detail page — `/employees/:id`.
 *
 * Layout: compact navy band (eyebrow + «Employee file» title + mini search that
 * navigates back to the lookup list on focus) → 2-column grid with a sticky
 * sidebar (EmployeeIdCard + EmployeeGapsCard) and a main column with pill-chip
 * tabs (EmployeeTabChips) + active tab body.
 *
 * Default tab: profile.
 * Calls recordRecentEmployee when data loads.
 */

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, Pencil } from 'lucide-react'
import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'

import { useCapabilities } from '@/lib/useCapabilities'
import { useUrlOverlay } from '@/lib/urlState'
import {
  DocumentViewerDialog,
} from '@/components/ui/document-viewer-dialog'
import { statusDetailText } from '@/components/employees/statusDetail'
import { ApiError, api } from '@/lib/api'
import type { EmployeeStatus } from '@/lib/api'
import { ARMORY_VIEW_CAP } from '@/lib/armory'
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
import { EmployeeIdCard } from './EmployeeIdCard'
import type { Tab } from './EmployeeTabChips'
import { EmployeeTabChips } from './EmployeeTabChips'
import { StatusDialog } from './StatusDialog'
import { AbsencesTab } from './tabs/AbsencesTab'
import { ActivityTab } from './tabs/ActivityTab'
import { ArmoryTab } from './tabs/ArmoryTab'
import { AttendanceTab } from './tabs/AttendanceTab'
import { DocumentsTab } from './tabs/DocumentsTab'
import { eligibleFiledPdfs } from './tabs/profilePdfNaming'
import { LeavesTab } from './tabs/LeavesTab'
import { MessagesTab } from './tabs/MessagesTab'
import { ProfileTab } from './tabs/ProfileTab'
import { ViolationsTab } from './tabs/ViolationsTab'
import { UniformTab } from './tabs/UniformTab'

const VALID_TABS = new Set<Tab>([
  'profile',
  'documents',
  'leaves',
  'absences',
  'messages',
  'activity',
  'attendance',
  'violations',
  'uniform',
  'armory',
])

const BELOW_LG_QUERY = '(max-width: 1023px)'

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
  const user = useContext(AuthContext)?.user ?? null
  const isSelf = !!user?.employee_id && user.employee_id === id
  const action = searchParams.get('action')
  const editOverlay = useUrlOverlay('action')
  const docOverlay = useUrlOverlay('doc')
  const canViewUniform = has('uniform.view')
  const canViewArmory = has(ARMORY_VIEW_CAP) && has('employees.view')
  // A shared link to a hidden holdings tab opens the profile instead.
  const requestedTab = tabFromSearch(searchParams)
  const tab = (requestedTab === 'uniform' && !canViewUniform) || (requestedTab === 'armory' && !canViewArmory)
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
  const keydownListenerRef = useRef<((e: KeyboardEvent) => void) | null>(null)
  // One employee's own sheet. `download` never rejects — `onError` has already
  // shown the operator the server's message — so `void` is the whole handler.
  const employeeSheet = useEmployeeSheetDownload()


  // Wire Ctrl+K keyboard shortcut to navigate to employees lookup
  useEffect(() => {
    keydownListenerRef.current = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        navigate('/employees')
      }
    }
    document.addEventListener('keydown', keydownListenerRef.current)
    return () => {
      if (keydownListenerRef.current) {
        document.removeEventListener('keydown', keydownListenerRef.current)
      }
    }
  }, [navigate])

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['employee-detail', id],
    queryFn: () => api.getEmployeeDetail(id!),
    enabled: !!id,
  })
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

  if (isLoading) {
    return (
      <div className="mx-auto max-w-[1180px] px-4 py-6 text-muted-foreground md:px-8">
        {t('common.loading')}
      </div>
    )
  }
  if (error instanceof ApiError && error.status === 404) return <NotFoundPage />
  if (isError || !data) {
    return (
      <div className="mx-auto max-w-[1180px] px-4 py-6 text-accent md:px-8">
        {t('employee.notFound')}
      </div>
    )
  }

  const name = pickEmployeeName(data.employee, i18n.language)
  const canEdit = has('employees.edit')
  const canChangeId = has('employees.change_id')
  const canCreateDoc = has('documents.generate') && has('books.view')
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
    <div className="flex flex-1 flex-col overflow-auto bg-background">
      {/* ── Compact navy band ─────────────────────────────────────────────────── */}
      <div className="relative shrink-0 overflow-hidden text-white" style={{ background: 'var(--hero-grad)' }}>
        <div className="mx-auto flex max-w-[1180px] items-center gap-2 px-3 py-3 sm:gap-6 sm:px-6 md:px-8 md:py-5">
          <div className="shrink-0">
            <div className="hidden text-[0.65em] font-semibold uppercase tracking-[0.22em] opacity-65 sm:block">
              {t('employees.lookup.eyebrow')}
            </div>
            <h1 className="whitespace-nowrap text-[1.02em] font-bold sm:mt-0.5 sm:text-[1.18em]">
              {t('employees.lookup.fileTitle')}
            </h1>
          </div>
          {/* Mini search — focuses then hands off to the lookup list */}
          <div className="flex h-10 min-w-0 flex-1 items-center gap-2 rounded-full border border-white/22 bg-white/10 px-3 sm:h-11 sm:gap-3 sm:px-5">
            <svg
              width="17"
              height="17"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              className="shrink-0 text-white opacity-60"
              aria-hidden
            >
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.3-3.3" />
            </svg>
            <input
              type="search"
              placeholder={t('employees.lookup.miniPlaceholder')}
              aria-label={t('employees.lookup.miniPlaceholder')}
              onFocus={() => navigate('/employees')}
              className="min-w-0 flex-1 border-0 bg-transparent text-[0.84em] text-white outline-none placeholder:text-white/60"
            />
            <kbd className="hidden shrink-0 rounded-md border border-white/25 px-1.5 py-0.5 font-mono text-[0.65em] font-medium text-white/50 md:inline-flex pointer-coarse:hidden">
              Ctrl K
            </kbd>
          </div>
        </div>
      </div>

      {/* ── Main page layout ──────────────────────────────────────────────────── */}
      <div className="mx-auto w-full max-w-[1180px] px-3 py-4 pb-20 sm:px-6 md:px-8 md:py-6">
        <div className="grid items-start gap-4 lg:grid-cols-[350px_1fr] lg:gap-5">
          {isBelowLg ? (
            /* Compact mobile/tablet identity strip so tabs & content stay above the fold. */
            <div className="flex flex-col gap-3">
              <div
                data-testid="employee-mobile-identity"
                className="rounded-2xl p-3.5 text-white"
                style={{ background: 'var(--hero-grad)' }}
              >
                <div className="flex items-center gap-3">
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
                    <div className="truncate text-[0.98em] font-bold leading-snug" dir="auto">
                      {name}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[0.75em]">
                      <bdi dir="ltr" className="font-mono opacity-80">
                        {data.employee.id}
                      </bdi>
                      {canEdit ? (
                        <button
                          type="button"
                          onClick={() => editOverlay.open('status')}
                          aria-label={t('employees.statusDialog.title')}
                          className="inline-flex max-w-full items-center gap-1 rounded-full bg-white/15 px-2 py-0.5 text-start font-semibold transition-colors hover:bg-white/25 pointer-coarse:min-h-[32px] pointer-coarse:px-2.5"
                        >
                          <span
                            className={`h-1.5 w-1.5 shrink-0 rounded-full ${COMPACT_STATUS_DOT[data.employee.status] ?? 'bg-muted'}`}
                            aria-hidden
                          />
                          <span className="truncate">{statusText}</span>
                          <Pencil className="h-2.5 w-2.5 shrink-0 opacity-75" aria-hidden />
                        </button>
                      ) : (
                        <span className="inline-flex max-w-full items-center gap-1 rounded-full bg-white/15 px-2 py-0.5 text-start font-semibold">
                          <span
                            className={`h-1.5 w-1.5 shrink-0 rounded-full ${COMPACT_STATUS_DOT[data.employee.status] ?? 'bg-muted'}`}
                            aria-hidden
                          />
                          <span className="truncate">{statusText}</span>
                        </span>
                      )}
                      {data.missing_fields.length > 0 && (
                        <span className="rounded-full bg-amber-400/20 px-2 py-0.5 font-semibold text-amber-200">
                          {t('employee.gaps.sectionMissing', { count: data.missing_fields.length })}
                        </span>
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-expanded={mobileDetailsOpen}
                    aria-label={
                      mobileDetailsOpen
                        ? t('activityStatement.collapse')
                        : t('activityStatement.expand')
                    }
                    onClick={() => setMobileDetailsOpen((open) => !open)}
                    className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl border border-white/20 bg-white/10 text-white transition-colors hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
                  >
                    <ChevronDown
                      className={`h-4 w-4 transition-transform ${mobileDetailsOpen ? 'rotate-180' : ''}`}
                      aria-hidden
                    />
                  </button>
                </div>

                {!mobileDetailsOpen && hasMobileActions && (
                  <div
                    data-testid="employee-mobile-actions"
                    className="mt-3 flex flex-wrap gap-2"
                  >
                    {canCreateDoc && (
                      <button
                        type="button"
                        onClick={handleGenerate}
                        className="flex min-h-[40px] flex-1 items-center justify-center whitespace-nowrap rounded-full bg-white px-3 py-1.5 text-[0.78em] font-semibold shadow-sm transition-colors hover:bg-white/90 pointer-coarse:min-h-[44px]"
                        style={{ color: 'var(--primary)' }}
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
                <div className="flex flex-col gap-3">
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
                  <EmployeeGapsCard
                    missing={data.missing_fields}
                    completeness={data.completeness}
                    onFix={handleFixGap}
                  />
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
              <EmployeeGapsCard
                missing={data.missing_fields}
                completeness={data.completeness}
                onFix={handleFixGap}
              />
            </div>
          )}

          {/* Main column — chip tabs + active tab body */}
          <div className="min-w-0">
            <EmployeeTabChips
              active={tab}
              counts={{
                documents: documentsChipCount,
                leaves: leavesBadge,
                absences: data.stats.absence_days,
                violations: data.stats.violations,
                activity: data.stats.ledger_count,
                // The chip carries no count: the number that matters is per day,
                // and the tab body owns the month it is showing.
                attendance: null,
                messages: data.recent_sms.length,
                profileGaps: data.missing_fields.length,
              }}
              onChange={handleTabChange}
              showUniform={canViewUniform}
              showArmory={canViewArmory}
            />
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
            {tab === 'armory' && <ArmoryTab key={data.employee.id} employeeId={data.employee.id} />}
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
