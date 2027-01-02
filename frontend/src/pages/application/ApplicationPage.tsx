/**
 * ApplicationPage — document generation tab (TAMM vocabulary).
 *
 * Two views driven by `selectedTemplate`:
 *   - null  → Searchable service directory, grouped by task.
 *   - set   → Form detail and document review.
 *
 * State machine:
 *   - selectedTemplate → triggers field schema fetch
 *   - selectedEmployee → required before submission
 *   - activeTab: fields | preview | notification | email-draft (URL-backed)
 *   - activeJobId → mounts <JobStatus>, switches to preview tab on generate
 *
 * URL (the source of truth for which service is open):
 *   - /services            → gallery; ?q= is the search box
 *   - /services/<slug>     → that service's form (push, so Back returns to the gallery)
 *   - ?employee_id=<G-id>  pre-selects an employee
 *   - ?tab=notification|email-draft → service template editor
 *   - ?revise=<bookId>     revise mode (regenerates a new version of that book)
 *   - ?mode=stats&stats_month=YYYY-MM → inmate violations monthly register
 *   - ?mode=upload → Inmate Conduct Violations opens on "import a signed paper violation"
 *   - ?group=<id> → gallery opened inside that service folder (see serviceGroups.ts)
 *
 * The directory lists every folder; each folder header collapses or expands it,
 * remembered per account (serviceGroupCollapse.ts). Search lists every match.
 *
 * The RHF useForm instance is reset whenever the selected template changes.
 */

import { ACTIVITY_STATEMENT_QUERY } from '@/pages/employees/statement/statementModel'
import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { ChevronDown, ChevronLeft, ChevronRight, Eye, Mail, Pencil, QrCode, RotateCcw, Search, ArrowRight, ArrowLeft } from 'lucide-react'
import { toast } from '@/lib/toast'
import { searchKey } from '@/lib/searchKey'

import { effectiveNotify, notifyEmployeeField } from '@/lib/notifyChoice'
import { shouldShowNotifyToggle } from './notifyToggle'
import { GeneratedSaveActions } from './GeneratedSaveActions'
import { savedGenerationFromJob, type SavedGeneration } from './savedGeneration'
import { ApprovedViolationUpload } from './ApprovedViolationUpload'
import { InmateViolationGroupPicker } from './InmateViolationGroupPicker'
import { StatisticsTab } from './statistics/StatisticsTab'
import { parseMonthKey } from './statistics/registerModel'
import { InmateReporterApplication } from './InmateReporterApplication'
import { FleetReporterApplication } from './FleetReporterApplication'
import { scopedRoleOf } from '@/lib/scopedRole'
import { SavedRecordActions, type NotificationChoice } from '@/components/books/SavedRecordActions'
import { ConfidentialitySelect } from '@/components/books/ConfidentialitySelect'
import { StationerySelect } from '@/components/stationery/StationerySelect'
import { api, apiErrorMessage } from '@/lib/api'
import { AuthContext } from '@/lib/authContext'
import { booksLedgerHref, createdRecordState, isLedgerPaperService, ledgerReturnState, readLedgerReturn } from '@/pages/ledger/booksLedgerReturn'
import type {
  ApprovedViolationImportRead,
  Confidentiality,
  DocumentGenerateRequest,
  JobStatusResponse,
  StagedAttachmentRead,
  TemplateMeta,
  WordBookCreate,
} from '@/lib/api'
import type { ExtractionResponse } from '@/lib/extraction'
import { stationeryFor, type StationeryId } from '@/lib/stationery'
import { useFormPapers } from '@/lib/useStationery'
import type { TemplateDetailResponse, TemplateField } from '@/components/application/types'
import { buildZodSchema } from '@/lib/applicationFormSchema'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ServiceArtwork, type ServiceArtworkId } from '@/components/ui/service-artwork'
import { TemplateForm } from '@/components/application/TemplateForm'
import { AttachmentsBlock } from '@/components/application/AttachmentsBlock'
import { ServiceNotificationTab } from '@/components/templates/ServiceNotificationTab'
import { ServiceDraftTab } from '@/components/templates/ServiceDraftTab'
import { NotFoundPage } from '@/pages/NotFoundPage'
import { TEMPLATES_CAP, useMessageTemplates } from '@/lib/messageTemplates'
import { draftKeysForService, useDraftVariants } from '@/lib/draftTemplates'
import {
  attachmentsWithSeed,
  emptyAttachmentsState,
  filterStateToSlots,
  missingRequired,
  parseAttachmentsState,
  toGenerateSpecs,
  visibleAttachmentSlots,
} from '@/components/application/attachmentsState'
import type { AttachmentsState } from '@/components/application/attachmentsState'
import { ApiError, CONFIDENTIALITY_LEVELS } from '@/lib/api'
import {
  clearDraft, draftVersion, loadDraft, markDraft, markDraftSent, saveDraft, settleDraftJob, unmarkDraft,
} from '@/lib/formDrafts'
import { isFinalError } from '@/lib/smsDelivery'
import { wordTemplateState } from '@/components/application/wordTemplateState'
import { addToBasket, basketLabel, countByFormKind, type EmailBasketItem } from '@/lib/emailBasket'
import { violationDetailsAr } from '@/lib/violationTypes'
import { useEmailBasket } from '@/hooks/useEmailBasket'
import { isQuickActionAllowed } from '@/lib/dashboardLayout'
import { TRAINING_PATH, TRAINING_VIEW_CAP } from '@/lib/training'
import { canViewDutyCover, DUTY_COVER_SERVICE_PATH } from '@/lib/dutyCover'
import { prefetchRouteForPath } from '@/lib/prefetchRoute'
import { useCapabilities } from '@/lib/useCapabilities'
import { OwnReportSigner } from '@/components/application/OwnReportSigner'
import { canViewFridayDuty, fridayDutyHref } from '@/lib/fridayDutyAccess'
import { RECORDS_CAP, canOpenPapers, canSendEmail, canStartService, canStartWordPaper, canWriteCategory, editsOnlyOwnPapers } from '@/lib/paperAccess'
import { canUseDocumentServices } from '@/lib/servicePermissions'
import { useIsMobile } from '@/lib/useIsMobile'

import { useShortcutAction } from '@/lib/useKeyboardShortcuts'

import { EmployeeHeader } from './EmployeeHeader'
import { JobStatus } from './JobStatus'
import {
  artworkForTemplate,
  emojiForTemplate,
  resolveTemplateIdFromSlug,
} from './formEmoji'
import { useSearchParam } from '@/lib/urlState'
import { serviceHref } from '@/lib/quickActions'
import {
  DUTY_COVER_SERVICE_ID,
  DUTY_LOCATIONS_ID,
  EMPLOYEE_ABSENCE_ID,
  FRIDAY_DUTY_ID,
  INMATE_IMPORT_SIGNED_ID,
  INMATE_MONTHLY_STATS_ID,
  TRAINING_ID,
  OTHER_GROUP_ICON,
  OTHER_GROUP_ID,
  SERVICE_GROUPS,
} from './serviceGroups'
import { setServiceGroupCollapsed, useCollapsedServiceGroups } from './serviceGroupCollapse'
import {
  nowHM,
  restoreThenSeedResignationDate,
  seedReportDateTime,
  todayIso,
} from './resignationDate'
import { differs, held, paperValues, snapshot, type FormSnapshot } from './draftChange'
import { FieldDefaultContext, FieldLoadingContext } from '@/components/application/fieldDefaults'
import { RecordEmployeesContext, type RecordEmployee } from '@/components/application/recordEmployees'

type InmateEntryMode = 'create' | 'upload' | 'stats'

/** One openable tile of the Services gallery (a template form or a shortcut). */
interface GalleryTile {
  id: string
  name: string
  /** Lower-cased on match; template tiles match either language and the id. */
  searchText: string
  category: string
  emoji?: string
  artwork?: ServiceArtworkId
  basketCount?: number
  hasCode?: boolean
  onSelect: () => void
  onPrefetch?: () => void
}

// Search vocabulary, not display labels. Index it only for permitted destinations.
const taskTerms: Record<string, string> = {
  'General Book': 'letter correspondence memo word كتاب خطاب مراسلة مذكرة',
  Report: 'incident word تقرير واقعة',
  'Leave Application Form': 'vacation annual sick medical certificate إجازة سنوية مرضية شهادة طبية',
  'Duty Resumption Form': 'return to work back from leave مباشرة عودة من إجازة',
  'Salary Transfer Request': 'bank account iban حساب بنكي آيبان',
  'Employee Clearance Form': 'end of service offboarding إخلاء طرف نهاية الخدمة',
  'Employee Performance Appraisal Form': 'evaluation review تقييم الأداء',
  'Material Request Form': 'supplies stock store طلب مواد مخزن مستلزمات',
  'Material Request Form (Arabic)': 'supplies stock store طلب مواد مخزن مستلزمات',
  'UAE ID Release List': 'emirates identity بطاقة الهوية الإماراتية',
  [EMPLOYEE_ABSENCE_ID]: 'absent absence no show غياب موظف',
  [TRAINING_ID]: 'course training program workshop weapons new guard national service دورة تدريب ورشة أسلحة حراس خدمة وطنية',
  [FRIDAY_DUTY_ID]: 'friday duty weekly office roster rotation schedule دوام الجمعة جدول دوام المكتب التناوب',
  [DUTY_LOCATIONS_ID]: 'post transfer duty location نقل تغيير موقع العمل',
  [INMATE_IMPORT_SIGNED_ID]: 'upload import approved signed paper violation scan رفع إدراج مخالفة موقعة معتمدة',
  [INMATE_MONTHLY_STATS_ID]: 'monthly statistics register violations report سجل إحصائيات شهري مخالفات',
}

/** Services printed on an English or an Arabic paper: one gallery tile, and a
 *  language tab in the form choosing which backend form kind is generated. */
const PAPER_LANGUAGES = [
  { en: 'Material Request Form', ar: 'Material Request Form (Arabic)' },
] as const

const paperPairOf = (templateId: string | null): (typeof PAPER_LANGUAGES)[number] | null =>
  PAPER_LANGUAGES.find((p) => p.en === templateId || p.ar === templateId) ?? null

/** The two papers of a service share one draft, under the English id. */
const draftIdOf = (templateId: string): string => paperPairOf(templateId)?.en ?? templateId

/** Segmented tab: the shared underline trigger reshaped into a pill (as on Permits). */
const paperTabCls =
  'mb-0 h-9 rounded-md border-0 px-3 text-[0.82em] pointer-coarse:min-h-[44px] focus-visible:ring-offset-0 motion-reduce:transition-none md:h-8 md:px-4 md:text-[0.86em] ' +
  'data-[state=inactive]:hover:bg-surface/60 ' +
  'data-[state=active]:bg-surface data-[state=active]:font-semibold data-[state=active]:text-primary data-[state=active]:shadow-sm ' +
  '[[data-theme=dark]_&]:data-[state=active]:bg-surface-tinted [[data-theme=dark]_&]:data-[state=active]:text-foreground [[data-theme=dark]_&]:data-[state=active]:shadow-none'

// Adapter: translate the api response into the shape TemplateForm expects
function adaptSchema(raw: Awaited<ReturnType<typeof api.getTemplateFields>>): TemplateDetailResponse {
  return {
    meta: raw.meta,
    needs_manager: raw.needs_manager,
    needs_submitter: raw.needs_submitter,
    fields: raw.fields as TemplateField[],
  }
}

/** What Intake passes in router state with a scan. */
interface IntakeHandover {
  injectedExtraction?: ExtractionResponse
  injectedAttachment?: { slotKey: string; staged: StagedAttachmentRead }
  /** Carried along by an employee change: not this employee's work. */
  moved?: boolean
}

/** What an employee wrote and sent on their own page, for the form that finishes it. */
interface EmployeeRequestHandover {
  ownerId: number
  values: Record<string, string>
  papers: { slotKey: string; staged: StagedAttachmentRead }[]
}

// Field types whose components span the full form width and carry many columns;
// the form track widens to accommodate them.
const WIDE_FIELD_TYPES = new Set([
  'clearance_table',
  'items_table',
  'violation_checkboxes',
  'employees_table',
  'inmates_table',
])

function formWidthClass(fields: readonly TemplateField[] | undefined): string {
  if (fields?.some((field) => field.type === 'arabic_rich_full' || WIDE_FIELD_TYPES.has(field.type))) {
    return 'max-w-5xl'
  }
  return 'max-w-3xl'
}

export function ApplicationPage(): React.JSX.Element {
  const auth = useContext(AuthContext)
  const role = scopedRoleOf(auth?.user)
  if (role === 'inmate_reporter' && auth?.user) return <InmateReporterApplication user={auth.user} />
  if (role === 'fleet_reporter' && auth?.user) {
    return <FleetReporterApplication user={auth.user} generalBookForm={<StandardApplicationPage />} />
  }
  return <StandardApplicationPage />
}

function StandardApplicationPage(): React.JSX.Element {
  const { slug } = useParams()
  const [params] = useSearchParams()
  const [sequence, setSequence] = useState(0)
  const operatorId = useContext(AuthContext)?.user?.id
  const place = JSON.stringify([operatorId, slug, params.get('employee_id'), sequence])
  const revision = params.get('revise') ?? ''
  // A saved revision drops `revise` from the address and stays on its form.
  const [filed, setFiled] = useState<{ place: string; revision: string } | null>(null)
  if (filed && (filed.place !== place || (revision && revision !== filed.revision))) setFiled(null)

  // A Report is corrected in Word from its record; this form would start a second one.
  if (slug?.toLowerCase() === 'report' && /^\d+$/.test(revision)) return <Navigate to={`/books/${revision}`} replace />

  // A new destination, employee, account or revision gets its own form, upload callbacks and jobs.
  return (
    <ServiceWorkspace
      key={place + (revision || (filed?.place === place ? filed.revision : ''))}
      restart={() => setSequence((value) => value + 1)}
      onRevisionFiled={() => setFiled({ place, revision })}
    />
  )
}

function ServiceWorkspace({ restart, onRevisionFiled }: {
  restart: () => void
  onRevisionFiled: () => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const isAr = i18n.language.startsWith('ar')
  const { has, isLoading: capabilitiesLoading } = useCapabilities()
  const canUseDocumentCatalog = canUseDocumentServices(has)
  const canSendMail = canSendEmail(has)
  const operator = useContext(AuthContext)?.user
  const scoped = scopedRoleOf(operator) !== null

  // Per-template email-basket counts → the marker on each gallery tile.
  const { baskets } = useEmailBasket()
  const basketCounts = useMemo(() => countByFormKind(baskets), [baskets])

  // Router — location state carries `injectedExtraction` from the intake flow.
  const location = useLocation()
  const navigate = useNavigate()

  // Consume injected extraction once on mount; clear history state so a refresh
  // or back-navigation doesn't re-trigger the panel.
  const [handedOver] = useState((): IntakeHandover | undefined => {
    const s = location.state as IntakeHandover | null
    return s?.injectedExtraction || s?.injectedAttachment
      ? { injectedExtraction: s.injectedExtraction, injectedAttachment: s.injectedAttachment, moved: s.moved }
      : undefined
  })
  const [pendingInjection, setPendingInjection] = useState(handedOver?.injectedExtraction)
  // Intake scan auto-carry — the IntakePanel stages the scan and passes a token
  // in router state so ApplicationPage can seed the medical_certificate slot once
  // the form schema loads (Task 4).
  const [pendingAttachment, setPendingAttachment] = useState(handedOver?.injectedAttachment)
  // Until the scan is filed. While no draft holds it either, a form started over
  // for another employee takes it along.
  const unfiledScanRef = useRef(handedOver)
  // This form kept a file of its own in the scan's place, so the scan is not in it.
  const scanLeftOutRef = useRef(false)

  // An employee's own request. Never carried to another employee's form.
  const [handover] = useState(
    () => (location.state as { fromRequest?: EmployeeRequestHandover } | null)?.fromRequest,
  )
  const fromRequest = handover && handover.ownerId === operator?.id && has('portal.manage') ? handover : undefined
  // A saved draft already in this form: ask before a request replaces or
  // blends with it. The stored draft stays untouched until the operator chooses.
  const [requestChoice, setRequestChoice] = useState<'asked' | 'resume' | 'replace' | null>(null)
  const requestInitRef = useRef(false)
  const handoverClearedRef = useRef(false)
  const clearRequestHandover = useCallback(() => {
    if (handoverClearedRef.current) return
    handoverClearedRef.current = true
    navigate(location.pathname + location.search, { replace: true, state: {} })
  }, [location.pathname, location.search, navigate])
  // Values brought over by the other paper's tab or the Store's HQ request are
  // not a return to an unfinished draft, so no notice announces them.
  const [carriedDraft] = useState(() => !!(location.state as { carriedDraft?: boolean } | null)?.carriedDraft)
  // After a refresh: the draft's employee was picked on this page, after clearing another.
  const [employeePicked] = useState(() => !!(location.state as { employeePicked?: boolean } | null)?.employeePicked)

  // Revise mode — "Revise & regenerate" links to `/services/<slug>?revise=<id>`.
  // We prefill the originating form and thread `revise_of_book_id` into the
  // committed save so it regenerates a NEW version under the same ref. The API
  // authorizes the book; the URL only selects it.
  const [reviseParam, setReviseParam] = useSearchParam('revise')
  // Interface language is a default for a new paper, never a command to replace it.
  const [preferArabicPaper] = useState(isAr && !reviseParam)
  const reviseBookId = /^\d+$/.test(reviseParam) ? Number(reviseParam) : null
  useEffect(() => {
    if (!fromRequest && (handover || pendingInjection || pendingAttachment || carriedDraft)) {
      handoverClearedRef.current = true
      navigate(location.pathname + location.search, { replace: true, state: {} })
    }
    // Run once on mount only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const { slug } = useParams<{ slug?: string }>()
  const [searchParams, setSearchParams] = useSearchParams()
  const employeeIdFromUrl = searchParams.get('employee_id')

  // Page state
  const [selectedEmployee, setSelectedEmployee] = useState<string | null>(
    employeeIdFromUrl || null,
  )
  const [requestedTab, setActiveTab] = useSearchParam('tab', { fallback: 'fields' })
  const [activeJobId, setActiveJobId] = useState<string | null>(null)
  // Latest polled job status — drives Save book enablement on the Preview tab.
  // The Preview tab's Save button only lights up when status === 'done', so the
  // operator literally cannot save without first seeing a successful preview.
  const [previewJobStatus, setPreviewJobStatus] =
    useState<JobStatusResponse['status'] | null>(null)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [uploading, setUploading] = useState(false)
  // Fields still fetching what they are about to put in the form.
  const [loadingFields, setLoadingFields] = useState(0)
  const holdForm = useCallback(() => {
    setLoadingFields((count) => count + 1)
    return () => setLoadingFields((count) => count - 1)
  }, [])
  const [previewChanged, setPreviewChanged] = useState(false)
  const [saveComplete, setSaveComplete] = useState(false)
  const [review, setReview] = useState<DocumentGenerateRequest | null>(null)
  const [previewRevision, setPreviewRevision] = useState<number | null>(null)
  const reviewHeading = useRef<HTMLHeadingElement>(null)
  const [query, setQuery] = useSearchParam('q')
  // A group link narrows the directory. Search always covers all services.
  const [groupId, setGroupId] = useSearchParam('group', { push: true })
  const collapsedGroups = useCollapsedServiceGroups(operator?.id)
  // General Book: classification code selected by the picker. Required for
  // every ref-allocating submit (both body modes); null only while unpicked.
  const [pickedClassificationCode, setClassificationCode] = useState<string | null>(null)
  // Record level (عام/شخصي/سري/موجه) picked at creation; a revision keeps the
  // book's level, so revise mode neither shows nor sends it.
  const [confidentiality, setConfidentiality] = useState<Confidentiality>('general')
  // The company form picked by hand; undefined until touched, so a revision
  // starts from the choice made on the version it corrects.
  const [pickedStationery, setPickedStationery] = useState<StationeryId | null>()
  // Whom the revision just filed names; the form stays open about them.
  const [filedEmployees, setFiledEmployees] = useState<readonly RecordEmployee[]>([])
  // General Book plain-path body-mode toggle (M5-1: editor hidden, word-only).
  // 'word' = body written in Word; kept typed so revert is one char change.
  const [chosenBodyMode, setBodyMode] = useState<'editor' | 'word'>('word')
  // A revision works on a filed record, so it never owns the stored draft, not
  // even once its save has ended revise mode.
  const [mayDraft] = useState(reviseBookId === null)
  // Correcting a General Book regenerates it from its fields as a new version of the
  // same book. Word would start, and number, a second one.
  const bodyMode = mayDraft ? chosenBodyMode : 'editor'
  // General Book Word mode: selected boilerplate template (or null for blank).
  const [templateName, setTemplateName] = useState<string | null>(null)
  // A restored name waits for a list read since this visit began; 0 once picked.
  const [visitedAt] = useState(Date.now)
  const [templateSince, setTemplateSince] = useState(0)
  // Per-book notify switch: the operator's choice (null = untouched) over the
  // event's default-send setting reported by the message preview. Resets per
  // form. Only surfaced for notifying forms when global autosend is on (see notifyToggle.ts).
  const [notifyChoice, setNotifyChoice] = useState<boolean | null>(null)
  const [notifyDefault, setNotifyDefault] = useState<boolean | undefined>(undefined)
  const notifyEmployee = effectiveNotify(notifyChoice, notifyDefault)
  // Draft/Save split: tracks which mode the in-flight job is in. The toast +
  // localStorage-clear in JobStatus.onDone branch on this. Stored in a ref
  // (not state) so we don't re-render the form just to flip the flag.
  const pendingCommitRef = useRef<boolean>(false)
  const pendingCommitToastRef = useRef<string | number | undefined>(undefined)
  const pendingNotificationRef = useRef<NotificationChoice | undefined>(undefined)

  // Last successfully committed document — used to populate the basket item.
  const [lastSaved, setLastSaved] = useState<
    (SavedGeneration & { notification?: NotificationChoice }) | null
  >(null)
  const [approvedImport, setApprovedImport] = useState<(ApprovedViolationImportRead & { reportMonth: string }) | null>(null)
  const [approvedImportBusy, setApprovedImportBusy] = useState(false)
  const approvedImportSuccessRef = useRef<HTMLHeadingElement | null>(null)

  useEffect(() => {
    if (approvedImport?.book_id) approvedImportSuccessRef.current?.focus()
  }, [approvedImport?.book_id])

  // Invalidate the Books ('Records') list once the generation job completes —
  // every generated form is now also a Book row (see document_service step 11b),
  // so the Records page must refresh to show it.
  const qc = useQueryClient()

  // Template list — used to (a) hydrate from ?form=, (b) show count in meta,
  // and (c) render the gallery tiles.
  const templatesQuery = useQuery({
    queryKey: ['templates'],
    queryFn: () => api.listTemplates(),
    enabled: canUseDocumentCatalog,
    staleTime: Infinity,
  })
  const allTemplates: TemplateMeta[] = useMemo(
    () => (canUseDocumentCatalog ? templatesQuery.data?.items : undefined) ?? [],
    [canUseDocumentCatalog, templatesQuery.data],
  )
  const templates = useMemo(
    () =>
      allTemplates.filter(
        (template) =>
          !template.feature_minted && isQuickActionAllowed(template.id, has),
      ),
    [allTemplates, has],
  )

  const selectedTemplate = slug && !capabilitiesLoading ? resolveTemplateIdFromSlug(slug, templates) : null
  const selectedMeta = templates.find((tpl) => tpl.id === selectedTemplate) ?? null
  const isAdminCategory = selectedMeta?.category === 'admin'
  const isInmateService = selectedTemplate === 'Inmate Conduct Violations'
  const mode = searchParams.get('mode')
  const inmateEntryMode: InmateEntryMode = isInmateService && mode === 'stats' && has(RECORDS_CAP)
    ? 'stats'
    : isInmateService && mode === 'upload' ? 'upload' : 'create'
  const statsMonth = searchParams.get('stats_month') ?? ''
  const currentMonth = todayIso().slice(0, 7)

  const switchEntryMode = (next: InmateEntryMode): void => {
    if (approvedImportBusy || next === inmateEntryMode) return
    const params = new URLSearchParams(searchParams)
    params.delete('tab')
    if (next === 'create') params.delete('mode')
    else params.set('mode', next)
    if (next === 'stats') params.set('stats_month', approvedImport?.reportMonth ?? currentMonth)
    else params.delete('stats_month')
    setApprovedImport(null)
    setSearchParams(params, { replace: true })
  }

  useEffect(() => {
    if (!isInmateService || approvedImportBusy) return
    const canonicalMode = inmateEntryMode === 'create' ? null : inmateEntryMode
    const month = inmateEntryMode === 'stats' ? (parseMonthKey(statsMonth) ? statsMonth : currentMonth) : null
    if (mode === canonicalMode && searchParams.get('stats_month') === month) return
    const params = new URLSearchParams(searchParams)
    if (canonicalMode) params.set('mode', canonicalMode)
    else params.delete('mode')
    if (month) params.set('stats_month', month)
    else params.delete('stats_month')
    setSearchParams(params, { replace: true })
  }, [approvedImportBusy, currentMonth, inmateEntryMode, isInmateService, mode, searchParams, setSearchParams, statsMonth])

  // Employee data for basket item — dedupes with EmployeeHeader's query.
  const employeeQuery = useQuery({
    queryKey: ['employee-lookup', selectedEmployee],
    queryFn: () => api.getEmployeeLookup(selectedEmployee as string),
    enabled: !scoped && !!selectedEmployee && !!selectedMeta && !isAdminCategory,
    staleTime: 5 * 60 * 1000,
  })

  // Global notify setting — hides the per-book switch when notifications are
  // off app-wide. Same query key/fn as the shell (TopNav/NavDrawer) so it's cached.
  const settingsQuery = useQuery({
    queryKey: ['settings'],
    queryFn: api.getSettings,
    enabled: !scoped && !!selectedTemplate,
    staleTime: 5 * 60 * 1000,
  })

  // Fetch template field schema when a template is selected
  const schemaQuery = useQuery({
    queryKey: ['template-fields', selectedTemplate],
    queryFn: () => api.getTemplateFields(selectedTemplate!),
    enabled: !!selectedTemplate,
    staleTime: Infinity,
  })
  const schema = schemaQuery.data ? adaptSchema(schemaQuery.data) : null
  if (schema && scoped) {
    schema.fields = schema.fields.filter((field) =>
      field.type !== 'manager_picker' &&
      field.id !== 'hand_sign_manager' &&
      (selectedTemplate !== 'Report' || !['recipient_picker', 'recipient_multi_picker'].includes(field.type)),
    )
    schema.needs_manager = false
  }
  // Their Report carries their own name and signature: nothing to pick or switch off.
  const ownSigner = selectedTemplate === 'Report' && editsOnlyOwnPapers(has, operator) ? operator ?? null : null
  if (schema && ownSigner) {
    schema.fields = schema.fields.filter((field) => field.id !== 'signer_id' && field.id !== 'sign')
  }
  const messageTemplates = useMessageTemplates(selectedTemplate !== null)
  // Template tabs exist only for users who may edit them (see the permissions skill).
  const canManageTemplates = has(TEMPLATES_CAP)
  const draftVariants = useDraftVariants(canManageTemplates && selectedTemplate !== null)
  const hasNotificationTab = canManageTemplates && selectedTemplate !== null && (
    messageTemplates.data?.some((template) => template.services.includes(selectedTemplate)) ||
    selectedMeta?.notifies_employee === true
  )
  const hasDraftTab = canManageTemplates && selectedTemplate !== null &&
    draftKeysForService(draftVariants, selectedTemplate).length > 0
  const activeTab =
    (requestedTab === 'notification' && hasNotificationTab) ||
    (requestedTab === 'email-draft' && hasDraftTab) ||
    (requestedTab === 'preview' && activeJobId)
      ? requestedTab
      : 'fields'

  // The loading notice belongs to the mounted preview's job monitoring.
  // Leaving the preview, replacing its job, or leaving this page abandons it.
  useEffect(() => {
    if (activeTab !== 'preview' || !activeJobId || !pendingCommitRef.current) return
    const id = toast.loading(t('application.toast.saving'))
    pendingCommitToastRef.current = id
    return () => {
      if (pendingCommitToastRef.current !== id) return
      toast.dismiss(id)
      pendingCommitToastRef.current = undefined
    }
  }, [activeJobId, activeTab, t])
  const paperPair = paperPairOf(selectedTemplate)
  // The tab needs both papers allowed; a revision stays on its book's paper.
  const paperChoice =
    paperPair &&
    reviseBookId === null &&
    templates.some((tpl) => tpl.id === paperPair.en) &&
    templates.some((tpl) => tpl.id === paperPair.ar)
      ? paperPair
      : null
  const notifyContext = {
    notifiesEmployee: selectedMeta?.notifies_employee ?? false,
    autosendEnabled: settingsQuery.data?.sms_autosend_enabled ?? false,
    isRevision: reviseBookId !== null,
  }
  const showNotifyEmployee = shouldShowNotifyToggle(notifyContext)
  const showNotifyPreview = shouldShowNotifyToggle({ ...notifyContext, isRevision: false })

  // Attachments (spec 2026-06-11 §6) — named slots come from the template
  // policy on the detail response; the block itself renders on EVERY form
  // (no slots = just the free-form extras row). The state is page-owned so
  // it can ride the localStorage draft and the commit payload.
  const attachmentSlots = useMemo(
    () => schemaQuery.data?.attachment_slots ?? [],
    [schemaQuery.data],
  )
  const [attachmentsState, setAttachmentsState] = useState<AttachmentsState>(
    emptyAttachmentsState,
  )
  // Shut until the user's first action in the form (or a restored draft), and
  // open from then on: until then every value is the form's own.
  const openedRef = useRef(false)
  const openDraftGate = useCallback(() => { openedRef.current = true }, [])
  // The values as the form itself left them, late defaults included.
  const baselineRef = useRef<FormSnapshot | null>(null)
  const noteFieldDefault = useCallback((name: string, value: unknown) => {
    if (baselineRef.current) baselineRef.current[name] = held(value)
  }, [])
  // Something here is the user's work: from then on every change is saved.
  const changedRef = useRef(false)
  // The form holds the stored draft it restored.
  const restoredRef = useRef(false)
  const ownsDraft = useCallback(
    () => mayDraft && (changedRef.current || restoredRef.current),
    [mayDraft],
  )
  // The stored draft as this form last wrote or restored it, and as it was when
  // the form was last sent. A removal names one, so anything newer stays.
  const heldVersionRef = useRef<string | null>(null)
  const sentVersionRef = useRef<string | null>(null)
  // The autosave that is still waiting out its delay.
  const draftWrite = useRef<{ timer: number; run: () => void } | null>(null)
  const cancelDraftWrite = useCallback(() => {
    window.clearTimeout(draftWrite.current?.timer)
    draftWrite.current = null
  }, [])
  const flushDraftWrite = useCallback(() => {
    const pending = draftWrite.current
    cancelDraftWrite()
    pending?.run()
  }, [cancelDraftWrite])
  const holdSentVersion = (): void => {
    flushDraftWrite()
    sentVersionRef.current = heldVersionRef.current
  }
  // The server took what was sent. What is still waiting is written first, so
  // text typed since stays.
  const removeSentDraft = useCallback((templateId: string) => {
    flushDraftWrite()
    clearDraft(draftIdOf(templateId), sentVersionRef.current)
  }, [flushDraftWrite])
  // The user dropped the form, what is still waiting included.
  const discardDraft = useCallback((templateId: string) => {
    cancelDraftWrite()
    clearDraft(draftIdOf(templateId), heldVersionRef.current)
  }, [cancelDraftWrite])
  const [draftRestored, setDraftRestored] = useState(false)
  // The draft was sent to be saved and the outcome is not known.
  const [maybeSaved, setMaybeSaved] = useState(false)
  const invalidateReview = useCallback(() => {
    if (!activeJobId || previewJobStatus === 'queued') return
    setPreviewChanged(previewJobStatus === 'done' && !saveComplete)
    setActiveJobId(null)
    setPreviewJobStatus(null)
    setLastSaved(null)
    setSaveComplete(false)
    setReview(null)
    setNotifyChoice(null)
    setNotifyDefault(undefined)
  }, [activeJobId, previewJobStatus, saveComplete])
  const handleAttachmentsChange = useCallback((next: AttachmentsState) => {
    changedRef.current = true
    invalidateReview()
    setAttachmentsState(next)
  }, [invalidateReview])
  // General Book — the only form carrying the rich Arabic body editor. Its
  // classification picker is REQUIRED: every book (rich-editor or Word) takes
  // its ref from the classified register (1/{tab}/GSSG/{serial}).
  const isGeneralBookForm = !!schema?.fields.some((f) => f.type === 'arabic_rich_full') && selectedTemplate !== 'Report'
  // Report: body authored in Word, with finish/discard on the Word session page.
  const isReportForm = selectedTemplate === 'Report'
  const startsWord = isReportForm || (isGeneralBookForm && bodyMode === 'word')

  // Build Zod schema + RHF instance
  const zodSchema = schema ? buildZodSchema(schema.fields, t) : null

  const form = useForm({
    resolver: zodSchema ? zodResolver(zodSchema) : undefined,
    defaultValues: {},
  })

  // Filed: these values are the record's now, and only a change to them is new work.
  const settleDraft = useCallback(() => {
    if (!scanLeftOutRef.current) unfiledScanRef.current = undefined
    changedRef.current = false
    restoredRef.current = false
    baselineRef.current = snapshot(form.getValues())
  }, [form])

  // The values the preview on screen, or on its way, was asked for. Save files
  // exactly that preview, so any other value retires it.
  const previewedRef = useRef<FormSnapshot>({})
  const previewOutdated = useCallback(() => differs(previewedRef.current, snapshot(form.getValues())), [form])
  const exitPreview = useCallback(() => {
    setActiveJobId(null)
    setPreviewJobStatus(null)
    setReview(null)
    setActiveTab('fields')
  }, [setActiveTab])

  const retireOutdatedPreview = useCallback((): boolean => {
    if (!previewOutdated()) return false
    exitPreview()
    setPreviewChanged(true)
    return true
  }, [previewOutdated, exitPreview])

  // Form edits include programmatic setValue calls (scan, table and date helpers),
  // late server answers and the rich editor.
  useEffect(() => {
    if (!activeJobId) return
    const subscription = form.watch(() => {
      if (!pendingCommitRef.current && previewOutdated()) invalidateReview()
    })
    return () => subscription.unsubscribe()
  }, [activeJobId, form, invalidateReview, previewOutdated])

  const leaveType = form.watch('leave_type') as string | undefined
  const visibleSlots = useMemo(
    () => visibleAttachmentSlots(attachmentSlots, leaveType),
    [attachmentSlots, leaveType],
  )

  // Save-book gating: every required slot must be filled before commit.
  // Preview stays available regardless and includes every attachment supplied.
  const missingSlotKeys = missingRequired(visibleSlots, attachmentsState)
  const firstMissingSlot =
    visibleSlots.find((s) => s.key === missingSlotKeys[0]) ?? null
  const firstMissingSlotLabel = firstMissingSlot
    ? isAr
      ? firstMissingSlot.label_ar || firstMissingSlot.label_en
      : firstMissingSlot.label_en
    : ''

  // Revise mode — fetch the originating book and prefill the form ONCE from its
  // latest version's stored field snapshot. The detail payload omits the raw
  // fields blob (only `has_fields`), so we fetch them via the dedicated endpoint.
  const reviseBookQuery = useQuery({
    queryKey: ['books', 'detail', reviseBookId],
    queryFn: () => api.getBook(reviseBookId!),
    enabled: reviseBookId !== null,
  })
  // A revision starts from its book's classification.
  const classificationCode = pickedClassificationCode ?? reviseBookQuery.data?.classification_code ?? null
  // Two-stage to avoid a race: the snapshot is fetched here; the schema-gated
  // effect below applies `form.reset` only once the fields are actually
  // registered. Resetting the instant the fetch resolves silently drops values
  // for not-yet-mounted fields when the fields-fetch beats the schema query —
  // the same reason the localStorage restore waits for `schemaReady`.
  // Fetch the version snapshot via a query rather than a manual fetch: under
  // React StrictMode the effect double-invokes in dev, and a manual fetch +
  // `active` cancellation silently drops the result (cleanup flips `active`
  // before the promise resolves). The query is resilient to that. It's applied
  // to the form by the schema-gated effect below, once the fields are registered.
  const reviseFieldsQuery = useQuery({
    queryKey: ['books', reviseBookId, 'revise-fields'],
    enabled: reviseBookId !== null && !!reviseBookQuery.data,
    staleTime: Infinity,
    queryFn: async (): Promise<{
      fields: Record<string, unknown>
      stationery: StationeryId | null
      employees: RecordEmployee[]
    } | null> => {
      const versions = reviseBookQuery.data?.versions ?? []
      const latest = versions[versions.length - 1]
      if (!latest) return null
      const { fields, employees, manager_id } = await api.getBookVersionFields(reviseBookId!, latest.id)
      const { _stationery, ...rest } = fields as Record<string, unknown>
      return {
        // A revision starts from the manager already chosen for the record.
        fields: manager_id != null ? { ...rest, manager_id } : rest,
        stationery: (_stationery as StationeryId | undefined) ?? null,
        employees,
      }
    },
  })
  const reviseFields = reviseFieldsQuery.data?.fields ?? null
  const recordEmployees = reviseFieldsQuery.data?.employees ?? filedEmployees
  const employeeOnForm = employeeQuery.data ?? recordEmployees.find((employee) => employee.id === selectedEmployee)
  const stationery = pickedStationery === undefined ? reviseFieldsQuery.data?.stationery ?? null : pickedStationery
  const { data: paperRules } = useFormPapers({ enabled: !scoped }) // A scoped role may not read them and gets no choice.
  // Left to the numbers, a release list follows the people on it: its form is
  // known only once it is filled. Company forms are never about one employee.
  // Before an employee is picked, a form about one employee has none either.
  const setInSettings = !!selectedTemplate && !!paperRules?.forms?.[selectedTemplate]
  const automaticStationery =
    !selectedTemplate || (!setInSettings && selectedTemplate.endsWith('Release List')) ? undefined
      : !setInSettings && !isAdminCategory && !selectedEmployee ? null
      : stationeryFor(selectedTemplate, isAdminCategory ? null : selectedEmployee, paperRules).id

  // Generate mutation — drives both Preview (commit=false) and Save (commit=true).
  // The POST only carries job_id; the saved reference arrives via JobStatus.
  // The mounted preview owns the save notice; handleJobDone resolves it.
  const generateMutation = useMutation({
    mutationFn: (body: DocumentGenerateRequest) => api.generateDocument(body),
    // Marked before the request goes: its answer may be lost, or the page gone.
    onMutate: (payload) => {
      if (!payload.commit) return undefined
      const sent = { name: String(Math.random()), version: sentVersionRef.current }
      markDraftSent(draftIdOf(payload.template_id), sent.version, sent.name)
      return sent
    },
    onSuccess: (resp, payload, sent) => {
      if (!payload.commit) {
        setReview(payload)
        setPreviewRevision(reviseBookId)
      }
      setActiveJobId(resp.job_id)
      // New job → preview tab is not yet "done"; the Save button on the
      // Preview tab stays disabled until JobStatus reports a successful
      // render.
      setPreviewJobStatus('queued')
      setPreviewChanged(false)
      setSaveComplete(false)
      setLastSaved(null)
      setActiveTab('preview')
      setSubmitError(null)
      // The server now has this document, and the job may still fail. What was
      // sent stays, marked, so a later visit asks the job before offering it.
      if (sent) {
        flushDraftWrite()
        markDraft(draftIdOf(payload.template_id), sent.version, sent.name, resp.job_id)
      }
    },
    onError: (err, payload, sent) => {
      pendingCommitRef.current = false
      pendingNotificationRef.current = undefined
      // What changed while the Save waited is not in the preview.
      if (payload.commit) retireOutdatedPreview()
      // A Save that was not refused may have gone through.
      if (sent && !isFinalError(err)) {
        if (sent.version !== null) {
          setMaybeSaved(true)
          setDraftRestored(true)
        }
        const message = t('application.draft.maybeSaved')
        setSubmitError(message)
        toast.error(message)
        return
      }
      if (sent) unmarkDraft(draftIdOf(payload.template_id), sent.name)
      if (err instanceof ApiError && err.code === 'LEAVE_ALREADY_ISSUED') {
        const ref = String(err.details.ref_number ?? '')
        const message = t('application.leaveAlreadyIssuedNoRef')
        setSubmitError(message)
        toast.error(message, { reference: ref })
        return
      }
      setSubmitError(apiErrorMessage(err))
      toast.error(apiErrorMessage(err))
    },
  })

  // New book or report from Books Ledger: only a fresh one carries the desk
  // place on, and only to its own Word session.
  const ledgerReturn = useMemo(() => isLedgerPaperService(selectedTemplate) && reviseBookId === null
    ? readLedgerReturn(location.state, has, operator)
    : null, [selectedTemplate, reviseBookId, location.state, has, operator])
  const returnToDesk = (): void => {
    if (ledgerReturn && 'draftId' in ledgerReturn) navigate(booksLedgerHref(ledgerReturn), { replace: true })
    else if (window.history.state?.idx > 0) navigate(-1)
    else if (ledgerReturn) navigate(booksLedgerHref(ledgerReturn), { replace: true })
  }
  // Scoped authors finish inline; the full Word page requires books.edit.
  const wordSessionMutation = useMutation({
    mutationFn: (body: WordBookCreate) => api.createWordBook(body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['books'] })
      // Clear the draft now the book exists — the body lives in Word from here,
      // so a stale localStorage draft only resurrects last time's values on the
      // next book. Critically it stops a once-unticked Report "توقيع الآن"
      // (sign=false) from persisting and silently defaulting every later report
      // to unsigned. Mirrors the non-word path (handleJobDone → clearDraft).
      if (selectedTemplate) removeSentDraft(selectedTemplate)
      setDraftRestored(false)
      settleDraft()
      setAttachmentsState(emptyAttachmentsState())
    },
    onError: (err) => {
      setSubmitError(apiErrorMessage(err))
      toast.error(apiErrorMessage(err))
    },
  })

  // Navigate only while the submitting form is mounted. Word itself opens
  // from the user's click on the session page, not from an async callback.
  const createWordBook = (body: WordBookCreate): void => {
    holdSentVersion()
    wordSessionMutation.mutate(body, {
      onSuccess: ({ book_id }) => navigate(
        `/books/${book_id}/word`,
        ledgerReturn ? { replace: true, state: ledgerReturnState(ledgerReturn) } : undefined,
      ),
    })
  }

  const busy = uploading || loadingFields > 0 || generateMutation.isPending || wordSessionMutation.isPending ||
    previewJobStatus === 'queued'
  const failedQuery = [schemaQuery, reviseBookQuery, reviseFieldsQuery].find((query) => query.isError)
  const awaitingRevision = reviseBookId !== null && !reviseFields
  useEffect(() => {
    if (activeTab === 'preview') reviewHeading.current?.focus()
  }, [activeTab, activeJobId])

  const buildPayload = (values: Record<string, unknown>): DocumentGenerateRequest | null => {
    if (!selectedTemplate) return null

    // Extract manager_id and submitter_id from field values
    const managerField = schema?.fields.find((f) => f.type === 'manager_picker')
    const submitterField = schema?.fields.find((f) => f.type === 'submitter_picker')

    // Separate picker values from template fields
    const managerId = managerField ? (values[managerField.id] as number | null | undefined) ?? null : null
    const submitterId = submitterField ? (values[submitterField.id] as number | null | undefined) ?? null : null

    // embed_signature: collect all `hand_sign_*` checkbox fields. Field IDs
    // remain "hand_sign_<entity>" for backwards-compat with _fields.json, but
    // Round 2 — Fix E inverted the semantics: a checked box now means
    // "embed the saved signature image". The payload key is the bare entity
    // ("employee" / "manager"). A field with `default: "true"` is treated as
    // checked unless the
    // operator explicitly unticks it — same `value !== false` rule as the
    // Report form's `sign` field below, generalized via the per-field default
    // instead of a hardcoded field id.
    const embedSignature: Record<string, boolean> = {}
    for (const field of schema?.fields ?? []) {
      if (field.type === 'hand_sign_checkbox') {
        const entity = field.id.replace(/^hand_sign_/, '')
        if (scoped && entity === 'manager') continue
        embedSignature[entity] =
          field.default === 'true' ? values[field.id] !== false : Boolean(values[field.id])
      }
    }

    // fields: everything except picker fields (backend resolves those separately)
    const pickerIds = new Set<string>()
    if (managerField) pickerIds.add(managerField.id)
    if (submitterField) pickerIds.add(submitterField.id)
    for (const field of schema?.fields ?? []) {
      if (field.type === 'hand_sign_checkbox') pickerIds.add(field.id)
    }
    const templateFields: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(values)) {
      // Trim short text fields on submit so trailing/leading whitespace doesn't
      // reach the DOCX token / DB. Rich-text / textarea bodies keep their
      // significant whitespace, so only trim plain strings without newlines.
      if (!pickerIds.has(k)) {
        templateFields[k] = typeof v === 'string' && !v.includes('\n') ? v.trim() : v
      }
    }

    // Preview and Save use the same attachment set. Keep empty lists undefined
    // so a revise with untouched attachments reuses the book's merged set
    // (the backend treats None as "keep").
    const attachmentSpecs = toGenerateSpecs(filterStateToSlots(attachmentsState, visibleSlots))

    return {
      // Admin-category forms generate unattached — see document_service.
      employee_id: isAdminCategory ? null : selectedEmployee,
      template_id: selectedTemplate,
      fields: templateFields,
      // Null says that nobody is named; left out, a revision would keep its manager.
      manager_id: scoped ? undefined : managerId,
      submitter_id: scoped ? undefined : submitterId ?? undefined,
      embed_signature:
        Object.keys(embedSignature).length > 0 ? embedSignature : undefined,
      commit: false,
      // Per-book notify choice — only when the switch is shown, and then only when
      // it departs from the event default (or the default is unknown); omitted,
      // the backend applies the default.
      notify_employee: showNotifyEmployee ? notifyEmployeeField(notifyChoice, notifyDefault) : undefined,
      attachments: attachmentSpecs.length > 0 ? attachmentSpecs : undefined,
      // Revise mode: only the committed save regenerates a new version under
      // the existing book's ref (the backend requires commit=True for it). A
      // scoped author's preview carries it too: it authorizes that preview.
      revise_of_book_id: scoped ? reviseBookId ?? undefined : undefined,
      // Revise mode keeps the book's level server-side; state stays 'general' there.
      confidentiality,
      stationery: stationery ?? undefined,
      // General Book: the classification drives the classified-register ref.
      classification_code: isGeneralBookForm ? classificationCode ?? undefined : undefined,
    }
  }

  const notifyPayload = showNotifyPreview ? review : null

  // Save the validated document we actually previewed. The notification choice
  // is made at review time, and revision authorization is required on commit.
  const handleSave = (): void => {
    if (busy || saveComplete || !review || previewRevision !== reviseBookId || previewJobStatus !== 'done' || missingSlotKeys.length) return
    if (isGeneralBookForm && classificationCode == null) {
      setSubmitError(t('books.word.classificationRequired'))
      setActiveTab('fields')
      return
    }
    // Still the previewed values, so the version taken now holds nothing newer,
    // however the form has since spelled an empty one.
    if (retireOutdatedPreview()) return
    holdSentVersion()
    pendingCommitRef.current = true
    pendingNotificationRef.current = showNotifyEmployee
      ? notifyEmployee ? 'enabled' : 'skipped'
      : undefined
    generateMutation.mutate({
      ...review,
      commit: true,
      revise_of_book_id: reviseBookId ?? undefined,
      notify_employee: showNotifyEmployee ? notifyEmployeeField(notifyChoice, notifyDefault) : undefined,
    })
  }

  const submitForm = () => {
    // General Book Word mode: the create needs only classification + subject —
    // it must NOT route through form.handleSubmit, whose Zod schema belongs to
    // the editor path (it validates fields Word mode never renders, and a
    // failure silently swallows the submit with no feedback near the button).
    // Every requirement is checked explicitly with a toast instead.
    if (isGeneralBookForm && bodyMode === 'word') {
      return (e?: React.BaseSyntheticEvent) => {
        e?.preventDefault()
        if (classificationCode == null) {
          document.getElementById('classification_code')?.focus()
          setSubmitError(t('books.word.classificationRequired'))
          return
        }
        const values = form.getValues() as Record<string, unknown>
        const subject = typeof values['subject'] === 'string' ? values['subject'].trim() : ''
        if (!subject) {
          form.setError('subject', { message: t('books.word.subjectRequired') }, { shouldFocus: true })
          setSubmitError(t('books.word.subjectRequired'))
          return
        }
        const managerField = schema?.fields.find((f) => f.type === 'manager_picker')
        if (managerField?.required && !values[managerField.id]) {
          form.setError(managerField.id, { message: t('books.word.managerRequired') })
          document.getElementById(`${managerField.id}-input`)?.focus()
          setSubmitError(t('books.word.managerRequired'))
          return
        }
        if (missingSlotKeys.length > 0) {
          toast.error(t('application.attachments.requiredHint', { slot: firstMissingSlotLabel }))
          return
        }
        // Never submit on a template that is not known to be available.
        const template = templateName
          ? wordTemplateState(qc.getQueryState(['word-templates']), templateName, templateSince)
          : 'ready'
        if (template !== 'ready') {
          setSubmitError(t(
            template === 'gone' ? 'books.word.templateUnavailable'
              : template === 'loading' ? 'common.loading' : 'common.loadError',
          ))
          return
        }
        const attachmentSpecs = toGenerateSpecs(filterStateToSlots(attachmentsState, visibleSlots))
        const recipientField = schema?.fields.find((f) => f.type === 'recipient_picker')
        const ccField = schema?.fields.find((f) => f.type === 'recipient_multi_picker')
        const tableRowsValue = form.getValues('table_rows') as Record<string, string>[] | undefined
        const table_rows =
          Array.isArray(tableRowsValue) && tableRowsValue.length > 0 ? tableRowsValue : undefined
        createWordBook({
          classification_code: classificationCode,
          recipient_id: recipientField ? ((values[recipientField.id] as number | null | undefined) ?? null) : null,
          subject,
          cc: Array.isArray(values[ccField?.id ?? '']) ? (values[ccField!.id] as string[]) : [],
          manager_id: scoped ? null : managerField ? ((values[managerField.id] as number | null | undefined) ?? null) : null,
          template_name: templateName ?? undefined,
          table_rows,
          sign: true,
          confidentiality,
          stationery: stationery ?? undefined,
          attachments: attachmentSpecs.length > 0 ? attachmentSpecs : undefined,
        })
      }
    }

    // Report form: author body in Word — route through the Word handoff, same as General Book word mode.
    if (isReportForm) {
      return form.handleSubmit((values) => {
        if (missingSlotKeys.length > 0) {
          toast.error(t('application.attachments.requiredHint', { slot: firstMissingSlotLabel }))
          return
        }
        const attachmentSpecs = toGenerateSpecs(filterStateToSlots(attachmentsState, visibleSlots))
        createWordBook({
          subject: String(values.subject ?? '').trim(),
          recipient_id: scoped ? null : (values.recipient_id as number | null | undefined) ?? null,
          signer_employee_id: ownSigner ? ownSigner.employee_id ?? '' : String(values.signer_id ?? ''),
          sign: ownSigner !== null || values.sign !== false,
          date: (values.report_date as string | undefined) ?? null,
          cc: [],
          confidentiality,
          stationery: stationery ?? undefined,
          attachments: attachmentSpecs.length > 0 ? attachmentSpecs : undefined,
        })
      })
    }

    return form.handleSubmit((values) => {
      // Personnel-category forms still require an employee; admin-category
      // ones (General Book) submit with employee_id=null. The primary button
      // is disabled in this state, but guard + surface it in case that's ever
      // bypassed so it isn't a silent no-op.
      if (!isAdminCategory && !selectedEmployee) {
        toast.error(t('application.noEmployeeSelected'))
        return
      }

      const payload = buildPayload(values)
      if (!payload) return
      pendingCommitRef.current = false
      previewedRef.current = snapshot(form.getValues())
      generateMutation.mutate(payload)
    })
  }

  const handlePreview = submitForm()

  // What this form takes from a stored draft.
  const readRestore = (saved: Record<string, unknown> | null) => {
    const draft = saved?.__ownerId != null && saved.__ownerId !== operator?.id ? null : saved
    // A picker selection has no URL parameter. Only resume it for the same
    // operator; an explicit employee link or an incoming scan always wins.
    const scanned = !!(pendingAttachment || pendingInjection)
    const resumeEmployee = !scanned && (employeeIdFromUrl === null || employeePicked) && !isAdminCategory && !scoped && operator &&
      draft?.__ownerId === operator.id && typeof draft.__employeeId === 'string'
      ? draft.__employeeId : null
    // A sick note is no part of another kind of leave: the scan opens its own form.
    const otherLeave = pendingInjection?.document_type === 'sick_leave' &&
      !!draft?.leave_type && draft.leave_type !== 'Sick Leave'
    const restores = !!draft && !otherLeave &&
      (isAdminCategory || (draft.__employeeId ?? null) === (selectedEmployee ?? resumeEmployee))
    return { draft, resumeEmployee, restores }
  }

  // A draft may still carry the mark of a Save that had not ended when its page
  // was left. The job is asked first, once per visit, when this form would
  // restore that draft, or has a scan from Intake that any draft would keep out.
  const [checkingJob, setCheckingJob] = useState<string | null>()
  if (checkingJob === undefined && selectedTemplate) {
    const { draft, restores } = readRestore(mayDraft ? loadDraft(draftIdOf(selectedTemplate)) : null)
    const asks = restores || (!!pendingAttachment && !handedOver?.moved)
    setCheckingJob(asks && typeof draft?.__job === 'string' ? draft.__job : null)
  }
  // Without an answer the mark stays, and the restored form says so.
  const endJobCheck = (job?: JobStatusResponse): void => {
    if (job && selectedTemplate) settleDraftJob(draftIdOf(selectedTemplate), job.job_id, job.status === 'done')
    setCheckingJob(null)
  }

  // Never overwrite an unread draft while loading a schema, asking about a
  // request vs. draft conflict, or revising a record.
  const schemaReady = !!schemaQuery.data
  const requestBlocked = !!fromRequest && requestChoice === 'asked'
  const draftTemplate = schemaReady && mayDraft && !checkingJob && !requestBlocked ? selectedTemplate : null
  const writeDraft = useCallback((
    values: Record<string, unknown>,
    employeeId: string | null,
    options?: { attachments?: AttachmentsState; fresh?: boolean },
  ) => {
    if (!draftTemplate) return
    const draftId = draftIdOf(draftTemplate)
    // A shared draft keeps what only the other paper has a field for.
    const others = !options?.fresh && paperPairOf(draftTemplate) &&
      paperValues(loadDraft(draftId) ?? {}, schemaQuery.data?.fields ?? [], false)
    heldVersionRef.current = saveDraft(draftId, {
      ...(others || {}), ...values, __ownerId: operator?.id, __employeeId: employeeId,
      __attachments: options?.attachments ?? attachmentsState,
      __stationery: pickedStationery, __confidentiality: confidentiality,
      __classification: pickedClassificationCode, __template: templateName,
    }) ?? heldVersionRef.current
  }, [draftTemplate, schemaQuery.data, operator?.id, attachmentsState, pickedStationery, confidentiality, pickedClassificationCode, templateName])

  // JobStatus calls this with the final job payload once polling resolves.
  // Save-mode toasts the new ref + clears the draft; preview-mode is silent
  // beyond the inline PDF render. Books-list invalidation always runs so
  // Records refreshes immediately after a save (no-op for preview).
  const handleJobDone = useCallback(
    (job: JobStatusResponse) => {
      setPreviewJobStatus(job.status)
      if (job.status === 'failed') {
        if (pendingCommitRef.current) {
          toast.error(t('application.toast.generateFailed'), {
            id: pendingCommitToastRef.current,
            description: job.error_code === 'STAGED_ATTACHMENT_MISSING'
              ? t('application.attachments.stagedMissing')
              : job.error_message ?? undefined,
          })
          pendingCommitRef.current = false
          pendingCommitToastRef.current = undefined
          pendingNotificationRef.current = undefined
          if (selectedTemplate) settleDraftJob(draftIdOf(selectedTemplate), job.job_id, false)
        }
        return
      }
      if (!pendingCommitRef.current && !job.documents?.length) {
        setPreviewJobStatus('failed')
        return
      }
      const saved = savedGenerationFromJob(job)
      void qc.invalidateQueries({ queryKey: ['books'] })
      // A generated superseding leave removes the absence days it covers.
      // The rows are deleted on the FIRST job that covers them (usually the
      // preview), so this announcement and invalidation are not gated on the committed save.
      const superseded = job.superseded_absence_dates ?? []
      const [firstDay, lastDay] = [superseded[0], superseded[superseded.length - 1]]
      if (firstDay && lastDay) {
        const dayFmt = (iso: string): string =>
          new Date(`${iso}T00:00:00`).toLocaleDateString(i18n.language, {
            year: 'numeric',
            month: 'short',
            day: 'numeric',
            numberingSystem: 'latn',
          })
        toast.warning(
          t('absences.overwritten', {
            count: superseded.length,
            from: dayFmt(firstDay),
            to: dayFmt(lastDay),
          }),
        )
        void qc.invalidateQueries({ queryKey: ['employee-absences'] })
        void qc.invalidateQueries({ queryKey: ['employee-detail'] })
        void qc.invalidateQueries({ queryKey: [ACTIVITY_STATEMENT_QUERY] })
        void qc.invalidateQueries({ queryKey: ['absence-register'] })
      }
      // The form moved on while this preview was being made.
      if (!pendingCommitRef.current && retireOutdatedPreview()) return
      if (pendingCommitRef.current && selectedTemplate) {
        setSaveComplete(true)
        if (saved) {
          setLastSaved({ ...saved, notification: pendingNotificationRef.current })
          toast.success(t('application.toast.saved'), { id: pendingCommitToastRef.current, reference: saved.ref })
        } else {
          toast.success(t('application.toast.generated'), {
            id: pendingCommitToastRef.current,
            reference: job.documents?.find((document) => document.role === 'primary')?.ref_number ?? undefined,
          })
        }
        removeSentDraft(selectedTemplate)
        settleDraftJob(draftIdOf(selectedTemplate), job.job_id, true)
        setDraftRestored(false)
        // The committed doc carries the merged attachments — clear the block
        // alongside the draft so a follow-up save can't re-send dead tokens.
        settleDraft()
        setAttachmentsState(emptyAttachmentsState())
        // Save complete — flip the pending flag back so the Save-book hint
        // and button label reflect "this preview is the committed doc"
        // rather than "still saving".
        pendingCommitRef.current = false
        pendingCommitToastRef.current = undefined
        pendingNotificationRef.current = undefined
        if (saved && ledgerReturn && 'draftId' in ledgerReturn) {
          navigate(booksLedgerHref(ledgerReturn), { replace: true, state: createdRecordState(ledgerReturn, saved.bookId) })
        }
        // Revise mode is one-shot: after a successful committed save the book
        // is back to approval_state="none", so threading revise_of_book_id on a
        // SECOND save would hit the BOOK_NOT_REVISABLE guard. Clear it now (only
        // for committed saves, not previews) so subsequent saves behave normally.
        if (saved && reviseBookId !== null) {
          onRevisionFiled()
          setReviseParam(null)
          // Its fields go with it; the form still on screen keeps the choice.
          setPickedStationery(stationery)
          setFiledEmployees(recordEmployees)
        }
      }
    },
    [qc, selectedTemplate, t, i18n.language, setReviseParam, onRevisionFiled, reviseBookId, stationery, recordEmployees, ledgerReturn, navigate,
      removeSentDraft, settleDraft, retireOutdatedPreview],
  )

  // Restore the draft once the template + schema-query are in hand. Running
  // after the schema query resolves means RHF's defaultValues machinery is
  // ready and the fields are registered. Depending on schemaQuery.data
  // (not the derived ``schema`` object — that's recomputed every render and
  // would loop) keeps the effect stable.
  const reviseAppliedRef = useRef(false)
  useEffect(() => {
    if (!selectedTemplate || !schemaReady || saveComplete || checkingJob) return
    // In revise mode the version snapshot is authoritative — apply it once the
    // schema is ready (fields registered) and don't fall through to a stale
    // localStorage draft. `reviseFields` is a dep so a snapshot that resolves
    // after the schema still gets applied.
    if (reviseBookId !== null) {
      if (reviseFields && !reviseAppliedRef.current) {
        form.reset(reviseFields)
        reviseAppliedRef.current = true
      }
      return
    }
    if (requestInitRef.current) return
    const saved = loadDraft(draftIdOf(selectedTemplate))
    const { draft, resumeEmployee, restores } = readRestore(saved)
    // An accepted request never blends into a saved draft. Ask first and leave
    // the stored draft untouched until the operator chooses which one this form
    // holds — including a draft kept for another employee.
    if (fromRequest && requestChoice === null && draft) {
      setRequestChoice('asked')
      return
    }
    if (fromRequest && requestChoice === 'asked') return
    const useRequest = !!fromRequest && requestChoice !== 'resume'
    if (fromRequest && requestChoice === 'resume' && draft) {
      const draftEmployee = typeof draft.__employeeId === 'string' ? draft.__employeeId : null
      if (draftEmployee !== (selectedEmployee ?? null)) {
        // Resume the draft's own employee, not the request's.
        const params = new URLSearchParams(searchParams)
        if (draftEmployee) params.set('employee_id', draftEmployee)
        else params.delete('employee_id')
        navigate({ pathname: location.pathname, search: params.toString() }, { replace: true })
        return
      }
    }
    if (resumeEmployee) setSelectedEmployee(resumeEmployee)
    let base: AttachmentsState | null = null
    let restoredValues: Record<string, unknown> | null = null
    if (!useRequest && draft && (restores || requestChoice === 'resume')) {
      // Metadata is not part of the document's fields.
      const { __attachments, __stationery, __confidentiality, __classification, __template, ...values } = draft
      delete values.__employeeId
      delete values.__ownerId
      delete values.__job
      delete values.__sent
      // An unfinished leave with no type yet keeps the one the sick note set.
      if (pendingInjection?.document_type === 'sick_leave') delete values.leave_type
      // The other paper's own fields stay in storage, out of this form and its requests.
      restoredValues = paperPair ? paperValues(values, schemaQuery.data?.fields ?? []) : values
      if (__stationery === null || __stationery === 'gssg' || __stationery === 'protect') setPickedStationery(__stationery)
      const level = CONFIDENTIALITY_LEVELS.find((value) => value === __confidentiality)
      if (level) setConfidentiality(level)
      if (typeof __classification === 'string') setClassificationCode(__classification)
      if (typeof __template === 'string') {
        setTemplateName(__template)
        setTemplateSince(visitedAt)
      }
      base = parseAttachmentsState(__attachments)
      // Beside a scan that only came along, the form's own corrections are not
      // saved: they would put the scan in this draft with nothing done.
      if (!handedOver?.moved) openedRef.current = true
      restoredRef.current = true
      heldVersionRef.current = draftVersion(draftIdOf(selectedTemplate))
      // A Save of it went out and nothing has said how it ended.
      const unanswered = !!draft.__sent
      setMaybeSaved(unanswered)
      if (!carriedDraft || unanswered) setDraftRestored(true)
    }
    // A request seeds only the simple fields the employee's form asked for.
    if (useRequest && fromRequest) {
      const allowed: Record<string, true> = { date: true, text: true, textarea: true, select: true, time: true }
      const seeded: Record<string, string> = {}
      for (const field of schemaQuery.data?.fields ?? []) {
        if (!allowed[field.type]) continue
        const value = fromRequest.values[field.id]
        if (value) seeded[field.id] = value
      }
      restoredValues = Object.keys(seeded).length > 0 ? seeded : null
    }
    // Restore the draft into the form (if any), then prefill the Resignation
    // Letter's date to today — restoreThenSeedResignationDate owns that
    // ordering as one call, so there is no separate restore/seed sequence
    // left here for a future edit to reorder or make unconditional.
    // Field controls have already filled their defaults (child effects run
    // first); the draft wins over them, and they fill what it never held.
    restoreThenSeedResignationDate(
      form,
      restoredValues && { ...form.getValues(), ...restoredValues },
      !!schemaQuery.data?.fields?.some((f) => f.id === 'resignation_date'),
      todayIso(),
    )
    // Inmate Conduct Violations: report_date/report_time pre-fill with "now"
    // on open and stay editable before generating (mockup spec) — seeded
    // AFTER the draft restore above so a resumed draft's own values win.
    // seedReportDateTime owns that ordering as one call, same pattern as
    // restoreThenSeedResignationDate just above.
    seedReportDateTime(
      form,
      !!schemaQuery.data?.fields?.some((f) => f.id === 'report_date'),
      !!schemaQuery.data?.fields?.some((f) => f.id === 'report_time'),
      todayIso(),
      nowHM(),
    )
    // Seed the intake-staged scan on top of the restored draft (or onto an
    // empty state). attachmentsWithSeed is a pure function so draft content
    // is never dropped even when a pendingAttachment is present.
    const slots = schemaQuery.data?.attachment_slots ?? []
    // A scan that only came along never takes the place of this employee's own file.
    scanLeftOutRef.current = !!(handedOver?.moved && pendingAttachment && base?.slots[pendingAttachment.slotKey])
    const papers = useRequest ? (fromRequest?.papers ?? []) : []
    let nextAttachments: AttachmentsState | null = base
    if (base || pendingAttachment || papers.length > 0) {
      nextAttachments = papers.reduce<AttachmentsState>(
        (state, paper) => attachmentsWithSeed(state, slots, paper),
        attachmentsWithSeed(base, slots, scanLeftOutRef.current ? undefined : pendingAttachment),
      )
      setAttachmentsState(nextAttachments)
    }
    if (pendingAttachment) {
      // A scan handed over by Intake is the officer's work: keep it from the
      // start, unless that would replace a draft this form does not hold, or
      // the scan only came along with an employee change.
      if (!handedOver?.moved && (restoredRef.current || !saved) && slots.some((slot) => slot.key === pendingAttachment.slotKey)) {
        changedRef.current = true
      }
      setPendingAttachment(undefined)
    }
    if (useRequest && fromRequest) {
      // The accepted request's seeded answers and papers become this form's
      // draft before the handover is cleared, so a refresh restores both for
      // the same employee even before the officer edits anything.
      openedRef.current = true
      changedRef.current = true
      requestInitRef.current = true
      writeDraft(form.getValues() as Record<string, unknown>, selectedEmployee, {
        attachments: nextAttachments ?? emptyAttachmentsState(),
        fresh: true,
      })
      clearRequestHandover()
    } else if (fromRequest) {
      requestInitRef.current = true
      clearRequestHandover()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedTemplate, schemaReady, reviseFields, checkingJob, requestChoice])

  // Leaving inside the autosave delay must not lose the last words. A reload, a
  // closed tab or a phone putting the page away runs no cleanup, so those write
  // at once too; localStorage finishes inside the event.
  useEffect(() => {
    const flushWhenHidden = (): void => {
      if (document.visibilityState === 'hidden') flushDraftWrite()
    }
    window.addEventListener('pagehide', flushDraftWrite)
    document.addEventListener('visibilitychange', flushWhenHidden)
    return () => {
      window.removeEventListener('pagehide', flushDraftWrite)
      document.removeEventListener('visibilitychange', flushWhenHidden)
      flushDraftWrite()
    }
  }, [flushDraftWrite])

  useEffect(() => {
    if (!draftTemplate) return
    const persist = (values: Record<string, unknown>): void => {
      cancelDraftWrite()
      const run = (): void => {
        draftWrite.current = null
        writeDraft(values, selectedEmployee)
      }
      draftWrite.current = { timer: window.setTimeout(run, 400), run }
    }
    baselineRef.current ??= snapshot(form.getValues())
    const subscription = form.watch((values, { type }) => {
      // An input reporting the user: all the rich editor's frame shows of them.
      if (type === 'change') openedRef.current = true
      if (!changedRef.current) {
        const now = snapshot(values as Record<string, unknown>)
        if (!openedRef.current) {
          baselineRef.current = now
          return
        }
        // An action alone changes nothing, so it replaces no stored draft.
        if (!differs(baselineRef.current!, now)) return
        changedRef.current = true
      }
      persist(values as Record<string, unknown>)
    })
    // Attach/remove and a choice outside the fields re-run this effect. Persist right
    // away — but only for USER changes, so the post-save programmatic clear
    // doesn't write a fresh draft over the one clearDraft just removed.
    if (changedRef.current) {
      persist(form.getValues() as Record<string, unknown>)
    }
    // A waiting write stays: a newer one replaces it, or leaving runs it.
    return () => subscription.unsubscribe()
  }, [draftTemplate, form, selectedEmployee, writeDraft, cancelDraftWrite])

  const handleSelectEmployee = (id: string | null): void => {
    if (id === selectedEmployee) return
    // Another employee gets their own form, as by a link, and the stored draft
    // waits until that one is changed. So does a form with nothing of its own
    // beside a stored draft: giving it an employee must not replace that.
    const untouched = mayDraft && !changedRef.current && !restoredRef.current
    if (selectedEmployee || (untouched && selectedTemplate && loadDraft(draftIdOf(selectedTemplate)))) {
      const params = new URLSearchParams(searchParams)
      // Empty, not absent: a cleared picker does not resume the draft's employee.
      params.set('employee_id', id ?? '')
      params.delete('tab')
      const scan = changedRef.current && !scanLeftOutRef.current ? undefined : unfiledScanRef.current
      setSearchParams(params, { replace: true, state: scan && { ...scan, moved: true } })
      if ((id ?? '') === employeeIdFromUrl) restart()
    } else {
      // The first pick is not a form field. Save the current values with it
      // before changing the selection cancels any pending field autosave.
      changedRef.current = true
      writeDraft(form.getValues(), id)
      setSelectedEmployee(id)
      // The address still says "cleared", and changing it would start the form over.
      if (employeeIdFromUrl === '') {
        setSearchParams(searchParams, { replace: true, state: { ...location.state as object | null, employeePicked: true } })
      }
    }
  }

  const redirectToArabicPaper = paperChoice && selectedTemplate === paperChoice.en && preferArabicPaper && searchParams.get('paper') !== 'en'
    ? paperChoice.ar : null
  // An unknown service, one they may not use, and a paper they could not finish. Correcting
  // a paper, which never owns the draft, opens the same form without starting a new one.
  const unavailable = !!slug && !capabilitiesLoading && templatesQuery.isSuccess &&
    (!selectedTemplate || (!scoped && mayDraft && !canStartService(selectedTemplate, has)))
  useEffect(() => {
    if (redirectToArabicPaper) {
      navigate({ pathname: serviceHref(redirectToArabicPaper), search: location.search }, { replace: true })
    }
  }, [redirectToArabicPaper, location.search, navigate])

  const openService = useCallback(
    (id: string) => {
      const search = employeeIdFromUrl ? `?employee_id=${encodeURIComponent(employeeIdFromUrl)}` : ''
      navigate({ pathname: serviceHref(id), search })
    },
    [employeeIdFromUrl, navigate],
  )

  // Language tab: both papers share one draft, so nothing is copied. Leaving this
  // one writes what is still waiting, and the other restores it.
  const switchPaper = (id: string): void => {
    if (!selectedTemplate || id === selectedTemplate) return
    const params = new URLSearchParams(searchParams)
    params.delete('tab')
    if (id === paperChoice?.en) params.set('paper', 'en')
    else params.delete('paper')
    navigate({ pathname: serviceHref(id), search: params.toString() }, { replace: true, state: { carriedDraft: ownsDraft() } })
  }
  const openGallery = useCallback(() => {
    if (!approvedImportBusy && !busy) navigate('/services')
  }, [approvedImportBusy, busy, navigate])

  // Ctrl+N — clear and pick again from the gallery.
  useShortcutAction('newItem', openGallery)

  const isMobile = useIsMobile()
  const reviewEmployeeId = review?.employee_id
  const previewTabLabel = t('application.tabs.preview')
  const workspaceWidth = !selectedTemplate || activeTab !== 'fields' || inmateEntryMode !== 'create'
    ? 'max-w-[1320px]'
    : formWidthClass(schema?.fields)
  const errors = form.formState.errors
  const invalidFields = schema?.fields.filter((field) => errors[field.id]) ?? []
  // A two-paper service is titled by its English entry's catalog name.
  const titleMeta =
    (paperPair && templates.find((tpl) => tpl.id === paperPair.en)) || selectedMeta
  const selectedTemplateName = titleMeta ? (isAr ? titleMeta.name_ar : titleMeta.name_en) : ''
  const selectedTemplateArtwork = selectedTemplate
    ? artworkForTemplate(selectedTemplate)
    : undefined

  // Gallery tiles: the Arabic paper of a two-paper service hides behind its
  // English tile (when both are allowed) and is reached through the form's tab.
  const galleryTemplates = useMemo(
    () => selectedTemplate ? [] : templates.filter(
        (tpl) =>
          (scoped || canStartService(tpl.id, has)) &&
          !PAPER_LANGUAGES.some(
            (p) => p.ar === tpl.id && templates.some((other) => other.id === p.en),
          ),
      ),
    [templates, selectedTemplate, scoped, has, operator],
  )

  // Every tile the user can open, by id. Synthetic tiles (record shortcuts and the
  // Inmate Conduct Violations entry modes) show only when their destination would
  // let the user act. Insertion order is the flat search-result order.
  const tileMap = new Map<string, GalleryTile>()
  const dlTitle = t('dutyLocations.tile.name')
  const absTitle = t('absences.tile.name')
  if (canViewFridayDuty(has)) {
    tileMap.set(FRIDAY_DUTY_ID, {
      id: FRIDAY_DUTY_ID,
      name: t('fridayDuty.title'),
      searchText: '',
      category: t('application.serviceGroups.leave'),
      artwork: 'friday-duty',
      onSelect: () => navigate(fridayDutyHref()),
    })
  }
  if (has(TRAINING_VIEW_CAP)) {
    tileMap.set(TRAINING_ID, {
      id: TRAINING_ID,
      name: t('training.title'),
      searchText: t('training.title'),
      category: t('application.serviceGroups.leave'),
      emoji: '🎖️',
      artwork: 'national-service',
      onSelect: () => navigate(TRAINING_PATH),
    })
  }
  if (isQuickActionAllowed('General Book', has) && has('documents.duty_transfer')) {
    tileMap.set(DUTY_LOCATIONS_ID, {
      id: DUTY_LOCATIONS_ID,
      name: dlTitle,
      searchText: dlTitle,
      category: t('dutyLocations.tile.category'),
      emoji: '🚚',
      artwork: 'duty-locations',
      onSelect: () => navigate('/duty-locations'),
    })
  }
  if (has('leaves.view') && has('leaves.edit')) {
    tileMap.set(EMPLOYEE_ABSENCE_ID, {
      id: EMPLOYEE_ABSENCE_ID,
      name: absTitle,
      searchText: absTitle,
      category: t('dutyLocations.tile.category'),
      emoji: '🚫',
      artwork: 'employee-absence',
      onSelect: () => navigate('/absences'),
    })
  }
  if (canViewDutyCover(has)) {
    const coverTitle = t('dutyLocations.cover.title')
    tileMap.set(DUTY_COVER_SERVICE_ID, {
      id: DUTY_COVER_SERVICE_ID,
      name: coverTitle,
      searchText: `${coverTitle} ${t('dutyLocations.cover.title', { lng: isAr ? 'en' : 'ar' })}`,
      category: t('application.serviceGroups.leave'),
      artwork: 'duty-resumption',
      onSelect: () => navigate(DUTY_COVER_SERVICE_PATH),
      onPrefetch: () => prefetchRouteForPath(DUTY_COVER_SERVICE_PATH),
    })
  }
  for (const tpl of galleryTemplates) {
    const name = isAr ? tpl.name_ar : tpl.name_en
    tileMap.set(tpl.id, {
      id: tpl.id,
      name,
      searchText: `${tpl.name_en} ${tpl.name_ar} ${tpl.id} ${tpl.form_number ?? ''} ${serviceHref(tpl.id).split('/').pop()}`,
      category: t(`application.formList.${tpl.category}`),
      emoji: emojiForTemplate(tpl.id),
      artwork: artworkForTemplate(tpl.id),
      basketCount: canSendMail ? (basketCounts[tpl.id] ?? 0) : 0,
      hasCode: tpl.has_code,
      onSelect: () => openService(tpl.id),
    })
    if (tpl.id === 'Inmate Conduct Violations') {
      // The entry modes that used to hide behind this form's tabs are services of their own.
      const inmateHref = serviceHref(tpl.id)
      const importTitle = t('application.importSignedViolation')
      tileMap.set(INMATE_IMPORT_SIGNED_ID, {
        id: INMATE_IMPORT_SIGNED_ID,
        name: importTitle,
        searchText: importTitle,
        category: t('application.formList.admin'),
        emoji: '📥',
        artwork: 'inmate-approved-upload',
        onSelect: () => navigate(`${inmateHref}?mode=upload`),
      })
      if (has(RECORDS_CAP)) {
        const statsTitle = t('application.approvedViolation.monthlyStatistics')
        tileMap.set(INMATE_MONTHLY_STATS_ID, {
          id: INMATE_MONTHLY_STATS_ID,
          name: statsTitle,
          searchText: statsTitle,
          category: t('application.formList.admin'),
          emoji: '📊',
          artwork: 'inmate-monthly-statistics',
          onSelect: () => navigate(`${inmateHref}?mode=stats&stats_month=${currentMonth}`),
        })
      }
    }
  }

  // Configured groups with at least one openable tile, then an "Other"
  // folder for any tile no group lists so a new service is never invisible.
  const galleryGroups = SERVICE_GROUPS.map((g) => ({
    id: g.id,
    icon: g.icon,
    tiles: g.items.flatMap((id) => tileMap.get(id) ?? []),
  })).filter((g) => g.tiles.length > 0)
  const groupedIds = new Set(SERVICE_GROUPS.flatMap((g) => g.items))
  const ungroupedTiles = [...tileMap.values()].filter((tile) => !groupedIds.has(tile.id))
  if (ungroupedTiles.length > 0) {
    galleryGroups.push({ id: OTHER_GROUP_ID, icon: OTHER_GROUP_ICON, tiles: ungroupedTiles })
  }
  const activeGroup = galleryGroups.find((g) => g.id === groupId) ?? null
  const terms = searchKey(query).split(/\s+/).filter(Boolean)
  const searching = terms.length > 0
  const results = searching
    ? galleryGroups.flatMap((group) => group.tiles.filter((tile) => {
        const text = searchKey(`${tile.searchText} ${taskTerms[tile.id] ?? ''} ${tile.category} ${t(`application.serviceGroups.${group.id}`)}`)
        return terms.every((term) => text.includes(term))
      }))
    : activeGroup?.tiles
  const renderTile = (tile: GalleryTile) => <ServiceCell key={tile.id} {...tile} />

  if (unavailable) return <NotFoundPage />
  // Do not expose the wrong language form while the router replaces a
  // language-neutral destination.
  if (redirectToArabicPaper) {
    return <p role="status" className="p-6 text-sm text-muted-foreground">{t('common.loading')}</p>
  }

  return (
    <div className="flex flex-1 flex-col overflow-auto bg-background">
      <div className={`mx-auto w-full flex-1 px-3 pb-10 pt-3 sm:px-6 sm:pt-5 ${workspaceWidth}`}>
        {selectedTemplate === null ? (
          /* ───────────────── Services gallery ───────────────── */
          <div key="gallery">
            <header className="mb-5 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-baseline gap-3">
                <h1 className="text-2xl font-bold text-foreground">{t('application.servicesTitle')}</h1>
                {!templatesQuery.isLoading && !templatesQuery.isError && !capabilitiesLoading && (
                  <span role="status" className="text-sm tabular-nums text-muted-foreground">
                    {t('application.groupCount', { count: results?.length ?? tileMap.size })}
                  </span>
                )}
              </div>
              <label className="relative w-full sm:max-w-md">
                <Search className="pointer-events-none absolute start-3 top-3.5 size-4 text-muted-foreground" aria-hidden />
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t('application.searchServices')}
                  aria-label={t('application.searchServices')}
                  className="h-11 w-full rounded-md border bg-surface pe-3 ps-10 text-sm text-foreground placeholder:text-muted-foreground"
                />
              </label>
            </header>
            {canUseDocumentCatalog && templatesQuery.isError && <LoadError retry={() => void templatesQuery.refetch()} />}
            {capabilitiesLoading || templatesQuery.isLoading ? (
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {Array.from({ length: 9 }, (_, i) => <Skeleton key={i} className="h-14" />)}
              </div>
            ) : tileMap.size === 0 ? (
              templatesQuery.isError && canUseDocumentCatalog ? null : <p className="py-10 text-center text-muted-foreground">{t('application.noServices')}</p>
            ) : results ? (
              <>
                {activeGroup && !searching && (
                  <div className="mb-3 flex flex-wrap items-center gap-3">
                    <Button variant="ghost" size="sm" onClick={() => setGroupId(null)}>
                      <ChevronLeft className="size-4 rtl:rotate-180" aria-hidden />
                      {t('application.backToAllServices')}
                    </Button>
                    <img src={activeGroup.icon} alt="" className="size-8" />
                    <h2 className="font-semibold">{t(`application.serviceGroups.${activeGroup.id}`)}</h2>
                  </div>
                )}
                {results.length ? (
                  <div className="grid gap-x-5 rounded-md border bg-surface px-3 sm:grid-cols-2 lg:grid-cols-3">
                    {results.map(renderTile)}
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center justify-center gap-3 py-10 text-sm">
                    {t('application.noServicesMatch')}
                    <Button variant="outline" onClick={() => setQuery(null)}>{t('application.clearSearch')}</Button>
                  </div>
                )}
              </>
            ) : (
              <div className="gap-7 rounded-md border bg-surface px-3 py-2 sm:columns-2 sm:px-5 lg:columns-3">
                {galleryGroups.map((group) => {
                  const expanded = !collapsedGroups.has(group.id)
                  return (
                    <ServiceGroupSection
                      key={group.id}
                      label={t(`application.serviceGroups.${group.id}`)}
                      count={t('application.groupCount', { count: group.tiles.length })}
                      expanded={expanded}
                      onToggle={() => setServiceGroupCollapsed(operator?.id, group.id, expanded)}
                    >
                      {group.tiles.map(renderTile)}
                    </ServiceGroupSection>
                  )
                })}
              </div>
            )}
          </div>
        ) : (
          /* ───────────────── Form detail ───────────────── */
          <div key="form">
            <header className="mb-3 sm:mb-5">
              <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 sm:mb-2.5">
                <button
                  type="button"
                  onClick={ledgerReturn ? returnToDesk : openGallery}
                  disabled={approvedImportBusy || busy}
                  className="inline-flex min-h-9 items-center gap-1.5 text-[0.86em] font-medium text-primary transition-colors hover:underline pointer-coarse:min-h-[44px] sm:min-h-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                >
                  {isAr ? (
                    <ChevronRight className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden />
                  ) : (
                    <ChevronLeft className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden />
                  )}
                  {t(ledgerReturn ? ('draftId' in ledgerReturn ? 'ledger.desk.backToDraft' : 'ledger.booksDesk.backToList') : 'application.servicesTitle')}
                </button>
                <div className="flex flex-wrap items-center gap-1.5">
                  {paperChoice && selectedTemplate && (
                    <Tabs value={selectedTemplate} onValueChange={(id) => { if (!busy) switchPaper(id) }}>
                      <TabsList
                        aria-label={t('application.paperLanguage')}
                        className="inline-flex gap-1 rounded-lg border border-border bg-surface-tinted p-0.5 sm:p-1 [[data-theme=dark]_&]:bg-background"
                      >
                        <TabsTrigger value={paperChoice.en} lang="en" className={paperTabCls}>
                          English
                        </TabsTrigger>
                        <TabsTrigger value={paperChoice.ar} lang="ar" className={paperTabCls}>
                          العربية
                        </TabsTrigger>
                      </TabsList>
                    </Tabs>
                  )}
                </div>
              </div>
              <div className="flex items-start gap-2.5 sm:items-center sm:gap-3">
                <span
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-surface text-[1.25em] leading-none ring-1 ring-hairline sm:h-11 sm:w-11 sm:text-[1.5em]"
                  aria-hidden
                >
                  {selectedTemplateArtwork ? (
                    <ServiceArtwork artwork={selectedTemplateArtwork} size="gallery" />
                  ) : (
                    emojiForTemplate(selectedTemplate)
                  )}
                </span>
                <div className="min-w-0 flex-1">
                  <h1 className="break-words text-xl font-bold leading-snug text-foreground sm:text-2xl">
                    {selectedTemplateName || t('application.formCard.fallbackTitle')}
                  </h1>
                  {reviseBookQuery.data?.ref_number && (
                    <p className="text-sm text-muted-foreground">
                      {t('application.revising')} <bdi dir="ltr">{reviseBookQuery.data.ref_number}</bdi>
                    </p>
                  )}
                </div>
              </div>
            </header>

            {isInmateService && (
              <div data-print-hide className="mb-3 flex max-w-full flex-wrap gap-1 rounded-xl border border-border bg-surface-tinted p-1 sm:mb-4 sm:inline-flex">
                <Button
                  type="button"
                  size="sm"
                  className="pointer-coarse:min-h-[44px]"
                  variant={inmateEntryMode === 'create' ? 'default' : 'ghost'}
                  aria-pressed={inmateEntryMode === 'create'}
                  disabled={approvedImportBusy || busy}
                  onClick={() => switchEntryMode('create')}
                >
                  {t('application.approvedViolation.createForm')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  className="pointer-coarse:min-h-[44px]"
                  variant={inmateEntryMode === 'upload' ? 'default' : 'ghost'}
                  aria-pressed={inmateEntryMode === 'upload'}
                  disabled={approvedImportBusy || busy}
                  onClick={() => switchEntryMode('upload')}
                >
                  {t('application.approvedViolation.uploadApproved')}
                </Button>
                {has(RECORDS_CAP) && (
                  <Button
                    type="button"
                    size="sm"
                    className="pointer-coarse:min-h-[44px]"
                    variant={inmateEntryMode === 'stats' ? 'default' : 'ghost'}
                    aria-pressed={inmateEntryMode === 'stats'}
                    disabled={approvedImportBusy || busy}
                    onClick={() => switchEntryMode('stats')}
                  >
                    {t('application.approvedViolation.monthlyStatistics')}
                  </Button>
                )}
              </div>
            )}
            {isInmateService && has('messages.broadcast') && <InmateViolationGroupPicker />}

            {isInmateService && inmateEntryMode === 'upload' && (
              <section className="rounded-2xl bg-surface px-3 py-4 sm:px-7 sm:py-6">
                {approvedImport ? (
                  <div data-testid="approved-import-success" className="space-y-4">
                    <h3
                      ref={approvedImportSuccessRef}
                      tabIndex={-1}
                      className="rounded-sm text-base font-semibold text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
                    >
                      {t('application.approvedViolation.successTitle')}
                    </h3>
                    <SavedRecordActions
                      bookId={approvedImport.book_id}
                      refNumber={approvedImport.ref_number}
                      detail={t('application.approvedViolation.approvedCopyFiled')}
                    />
                    <div className="flex flex-wrap justify-end gap-2">
                      {has(RECORDS_CAP) && (
                        <Button
                          type="button"
                          variant="link"
                          onClick={() => switchEntryMode('stats')}
                        >
                          {t('application.approvedViolation.openRegister')}
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => setApprovedImport(null)}
                      >
                        {t('application.approvedViolation.newUpload')}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <ApprovedViolationUpload
                    onSaved={(result, reportMonth) => setApprovedImport({ ...result, reportMonth })}
                    onSaveBusyChange={setApprovedImportBusy}
                  />
                )}
              </section>
            )}
            {isInmateService && inmateEntryMode === 'stats' && has(RECORDS_CAP) && (
              <section className="rounded-2xl bg-surface px-3 py-4 sm:px-7 sm:py-6">
                <StatisticsTab />
              </section>
            )}
            <section
              hidden={isInmateService && inmateEntryMode !== 'create'}
              className="rounded-md border bg-surface px-3 py-3 sm:px-6 sm:py-5 max-md:min-w-0"
            >
              {/* Service tabs share the form's horizontally scrollable strip;
                  preview actions drop cleanly onto their own row on phones so
                  labels are never chopped at the viewport edge. */}
              <div className="mb-3 flex flex-col gap-2 border-b border-hairline pb-2.5 sm:mb-5 sm:flex-row sm:items-center sm:pb-4">
                <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [-webkit-overflow-scrolling:touch] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                  <TabButton
                    active={activeTab === 'fields'}
                    disabled={busy}
                    onClick={() => setActiveTab('fields')}
                  >
                    {t('application.tabs.fields')}
                  </TabButton>
                  {!startsWord && (
                    <TabButton
                      active={activeTab === 'preview'}
                      onClick={() => setActiveTab('preview')}
                      disabled={!activeJobId || busy}
                    >
                      {previewTabLabel}
                    </TabButton>
                  )}
                  {hasNotificationTab && (
                    <TabButton
                      active={activeTab === 'notification'}
                      disabled={busy}
                      onClick={() => setActiveTab('notification')}
                    >
                      {t('msgTemplates.tabs.notification')}
                    </TabButton>
                  )}
                  {hasDraftTab && (
                    <TabButton
                      active={activeTab === 'email-draft'}
                      disabled={busy}
                      onClick={() => setActiveTab('email-draft')}
                    >
                      {t('msgTemplates.tabs.emailDraft')}
                    </TabButton>
                  )}
                </div>

                {/* Preview-only actions on the right of the tab strip (below on mobile) */}
                {activeTab === 'preview' && activeJobId && !busy && (
                  <div className="flex shrink-0 flex-wrap items-center gap-2 sm:ms-auto sm:flex-nowrap">
                    <PreviewActions
                      onEditFields={() => setActiveTab('fields')}
                      onNewForm={!scoped && !canStartService(selectedTemplate, has) ? undefined : () => {
                        discardDraft(selectedTemplate)
                        const params = new URLSearchParams(searchParams)
                        params.delete('tab')
                        params.delete('employee_id')
                        params.delete('revise')
                        setSearchParams(params, { replace: true })
                        restart()
                      }}
                    />
                  </div>
                )}
              </div>

              {/* Tab content */}
              <RecordEmployeesContext.Provider value={recordEmployees}>
              {activeTab === 'notification' && selectedTemplate && (
                <ServiceNotificationTab service={selectedTemplate} />
              )}
              {activeTab === 'email-draft' && selectedTemplate && (
                <ServiceDraftTab service={selectedTemplate} />
              )}
              {activeTab === 'fields' && (
                <div>
                  {failedQuery ? (
                    <LoadError retry={() => void failedQuery.refetch()} />
                  ) : schemaQuery.isLoading || awaitingRevision || checkingJob ? (
                    <>
                      <p role="status" className="py-6 text-sm text-muted-foreground">{t('common.loading')}</p>
                      {checkingJob && (
                        // It asks as it does on the preview; only the answer is used.
                        <div hidden>
                          <JobStatus
                            jobId={checkingJob}
                            onDone={endJobCheck}
                            onFailed={endJobCheck}
                            onPollingStopped={() => endJobCheck()}
                          />
                        </div>
                      )}
                    </>
                  ) : requestChoice === 'asked' ? (
                    <div className="rounded-md border border-hairline bg-surface-tinted p-4">
                      <p role="status" className="text-sm text-foreground">
                        {t('application.draft.requestConflict')}
                      </p>
                      <div className="mt-3 flex flex-wrap gap-2">
                        <Button
                          type="button"
                          variant="outline"
                          className="pointer-coarse:min-h-[44px]"
                          onClick={() => setRequestChoice('resume')}
                        >
                          {t('application.draft.requestResume')}
                        </Button>
                        <Button
                          type="button"
                          variant="commit"
                          className="pointer-coarse:min-h-[44px]"
                          onClick={() => setRequestChoice('replace')}
                        >
                          {t('application.draft.requestStart')}
                        </Button>
                      </div>
                    </div>
                  ) : schema && (
                    <form
                      noValidate
                      onInputCapture={openDraftGate}
                      onKeyDownCapture={openDraftGate}
                      onPointerDownCapture={openDraftGate}
                      onClickCapture={openDraftGate}
                      onDropCapture={openDraftGate}
                      onSubmit={(event) => {
                        event.preventDefault()
                        if (busy || startsWord) return
                        setSubmitError(null)
                        void handlePreview(event)
                      }}
                    >
                      <fieldset disabled={generateMutation.isPending || wordSessionMutation.isPending} className="min-w-0">
                      {draftRestored && draftTemplate && (
                        <div className="mb-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-md border border-hairline bg-surface-tinted px-3 py-1.5">
                          <p role="status" className="min-w-0 text-sm text-foreground">
                            {t(maybeSaved ? 'application.draft.maybeSaved' : 'application.draft.restored')}
                          </p>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            className="pointer-coarse:min-h-[44px]"
                            onClick={() => {
                              discardDraft(draftTemplate)
                              restart()
                            }}
                          >
                            {t('application.draft.discard')}
                          </Button>
                        </div>
                      )}
                      {!isAdminCategory && (
                        <EmployeeHeader selectedId={selectedEmployee} onSelect={handleSelectEmployee} />
                      )}
                      {ownSigner && <OwnReportSigner user={ownSigner} />}
                      <FieldDefaultContext.Provider value={noteFieldDefault}>
                      <FieldLoadingContext.Provider value={holdForm}>
                        <TemplateForm
                          templateId={selectedTemplate}
                          schema={schema}
                          form={form}
                          employeeId={isAdminCategory ? null : selectedEmployee}
                          initialExtraction={pendingInjection}
                          onExtractionConsumed={() => setPendingInjection(undefined)}
                          classificationCode={classificationCode}
                          onClassificationChange={(code) => {
                            if (code !== classificationCode) {
                              invalidateReview()
                              changedRef.current = true
                            }
                            setClassificationCode(code)
                          }}
                          isClassificationAllowed={(code) => canWriteCategory(has, code)}
                          bodyMode={bodyMode}
                          onBodyModeChange={(mode) => {
                            invalidateReview()
                            setBodyMode(mode)
                            if (mode !== 'word') setTemplateName(null)
                          }}
                          templateName={templateName}
                          templateSince={templateSince}
                          onTemplateNameChange={(name) => {
                            changedRef.current = true
                            setTemplateName(name)
                            setTemplateSince(0)
                          }}
                        />
                      </FieldLoadingContext.Provider>
                      </FieldDefaultContext.Provider>

                      {/* Attachments — named slots from the form policy plus
                          free-form extras, on EVERY form (spec 2026-06-11 §6).
                          Preview includes supplied papers; required slots gate
                          Save book and Create & open in Word, not Preview. */}
                      <AttachmentsBlock
                        slots={visibleSlots}
                        state={attachmentsState}
                        onChange={handleAttachmentsChange}
                        onBusyChange={setUploading}
                      />
                      {!scoped && (
                        <div className="mt-5 flex flex-wrap gap-4">
                          {reviseBookId === null && (
                            <ConfidentialitySelect value={confidentiality} onChange={(level) => {
                              if (level !== confidentiality) invalidateReview()
                              changedRef.current = true
                              setConfidentiality(level)
                            }} className="w-full sm:w-64" />
                          )}
                          <StationerySelect value={stationery} onChange={(choice) => {
                            invalidateReview()
                            changedRef.current = true
                            setPickedStationery(choice)
                          }} automatic={automaticStationery} className="w-full sm:w-64" />
                        </div>
                      )}
                      {invalidFields.length > 0 && (
                        <p role="alert" className="mt-4 text-sm font-medium text-destructive-text">
                          {t('application.checkFields')} {invalidFields.map((field) => isAr ? field.label_ar : field.label_en).join(isAr ? '، ' : ', ')}
                        </p>
                      )}
                      {/* The notice above already says that a Save is in doubt. */}
                      {submitError && !(draftRestored && submitError === t('application.draft.maybeSaved')) && (
                        <p role="alert" className="mt-4 text-sm text-destructive-text">{submitError}</p>
                      )}
                      <div className="mt-5 flex flex-wrap items-center justify-between gap-4 border-t pt-4">
                        <p role="status" className="min-w-0 flex-[1_1_16rem] text-sm leading-relaxed text-muted-foreground">
                          {uploading ? t('application.attachments.uploading')
                            : loadingFields > 0 ? t('common.loading')
                            : !isAdminCategory && !selectedEmployee ? t('application.noEmployeeSelected')
                            : startsWord && firstMissingSlot ? t('application.attachments.requiredHint', { slot: firstMissingSlotLabel })
                            : startsWord ? t('application.wordHint')
                            : previewChanged ? t('application.previewChanged')
                            : t('application.previewFirstHint')}
                        </p>
                        {(!startsWord || scoped || canStartWordPaper(has)) && <Button
                          type={startsWord ? 'button' : 'submit'}
                          onClick={startsWord ? () => { setSubmitError(null); void handlePreview() } : undefined}
                          variant="commit"
                          size="commit"
                          disabled={busy || (!isAdminCategory && !selectedEmployee)}
                          className="min-h-11 w-full sm:w-auto"
                        >
                          {!startsWord && <Eye className="size-4" aria-hidden />}
                          {generateMutation.isPending || wordSessionMutation.isPending ? t('common.loading')
                            : startsWord ? t('application.startWord') : t('application.actions.preview')}
                          {isAr ? <ArrowLeft className="size-4" aria-hidden /> : <ArrowRight className="size-4" aria-hidden />}
                        </Button>}
                      </div>
                      </fieldset>
                    </form>
                  )}
                </div>
              )}

              {activeTab === 'preview' && activeJobId && (
                <div className="min-h-[400px]">
                  <h2 tabIndex={-1} ref={reviewHeading} className="sr-only">{previewTabLabel}</h2>
                  {isMobile && !isAdminCategory && reviewEmployeeId && <EmployeeHeader selectedId={reviewEmployeeId} />}
                  {submitError && <p role="alert" className="mb-3 text-sm text-destructive-text">{submitError}</p>}
                  <div className={previewJobStatus === 'done' && !saveComplete ? 'grid gap-5 lg:grid-cols-[minmax(0,1fr)_21rem]' : ''}>
                    <div className="min-w-0">
                      <JobStatus
                        key={activeJobId}
                        jobId={activeJobId}
                        onDone={handleJobDone}
                        onFailed={handleJobDone}
                        onExitPreview={generateMutation.variables?.commit === false ? exitPreview : undefined}
                        canCheckRecords={canOpenPapers(has)}
                        checkRecordsHref={has(RECORDS_CAP) ? '/books' : '/ledger'}
                        onPollingStopped={() => {
                          if (pendingCommitToastRef.current !== undefined) {
                            toast.warning(t('application.jobStatus.unknown'), { id: pendingCommitToastRef.current })
                            pendingCommitToastRef.current = undefined
                          }
                        }}
                      />
                    </div>
                    {previewJobStatus === 'done' && !saveComplete && review && (
                    <GeneratedSaveActions
                      signingPath={schemaQuery.data?.signing_path}
                      showNotify={showNotifyEmployee}
                      notifyEmployee={notifyEmployee}
                      notifyOffByDefault={notifyChoice === null && notifyDefault === false}
                      onNotifyDefault={setNotifyDefault}
                      previewBody={notifyPayload ? {
                        template_id: notifyPayload.template_id,
                        employee_id: notifyPayload.employee_id ?? null,
                        fields: notifyPayload.fields,
                        revise_of_book_id: reviseBookId,
                      } : null}
                      notifyDisabled={generateMutation.isPending}
                      saveDisabled={
                        (!isAdminCategory && !selectedEmployee) ||
                        generateMutation.isPending ||
                        missingSlotKeys.length > 0
                      }
                      saving={generateMutation.isPending && pendingCommitRef.current}
                      hint={
                        missingSlotKeys.length > 0
                          ? t('application.attachments.requiredHint', {
                              slot: firstMissingSlotLabel,
                            })
                          : t('application.saveReadyHint')
                      }
                      onNotifyChange={setNotifyChoice}
                      onSave={handleSave}
                      employeeId={review.employee_id}
                      attachments={filterStateToSlots(attachmentsState, visibleSlots)}
                      revising={reviseBookId !== null}
                    />
                    )}
                  </div>

                  {lastSaved && (
                    <SavedRecordActions
                      bookId={lastSaved.bookId}
                      refNumber={lastSaved.ref}
                      notification={lastSaved.notification}
                    />
                  )}

                  {lastSaved && canSendMail && !isAdminCategory && selectedEmployee && employeeOnForm && (
                    <div className="mt-4 flex justify-end">
                      <Button
                        type="button"
                        variant="secondary"
                        onClick={() => {
                          const v = form.getValues()
                          const leaveType =
                            typeof v.leave_type === 'string'
                              ? v.leave_type.split(' ')[0]
                              : undefined
                          const detail =
                            v.start_date && v.end_date
                              ? `${String(v.start_date)} → ${String(v.end_date)}`
                              : selectedTemplate
                          const { violations, notes: violationNotes } = violationDetailsAr(
                            selectedTemplate,
                            v,
                          )
                          const item: EmailBasketItem = {
                            bookId: lastSaved.bookId,
                            docId: lastSaved.docId,
                            ref: lastSaved.ref,
                            employeeId: selectedEmployee,
                            nameEn: employeeOnForm.name_en,
                            nameAr: employeeOnForm.name_ar ?? null,
                            formKind: selectedTemplate,
                            classificationCode: isGeneralBookForm
                              ? classificationCode
                              : typeof v.classification_code === 'string' ? v.classification_code : null,
                            leaveType:
                              selectedTemplate === 'Leave Application Form'
                                ? leaveType
                                : undefined,
                            detail,
                            ...(violations.length > 0 && { violations }),
                            ...(violationNotes && { violationNotes }),
                          }
                          const { added, key } = addToBasket(item)
                          const kind = basketLabel(key, (k: string) => t(k))
                          if (added) {
                            toast.success(t('basket.tray.added', { kind }))
                          } else {
                            toast(t('basket.tray.alreadyIn', { kind }))
                          }
                        }}
                      >
                        {t('basket.add')}
                      </Button>
                    </div>
                  )}
                </div>
              )}
              </RecordEmployeesContext.Provider>
            </section>
          </div>
        )}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

function LoadError({ retry }: { retry: () => void }): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <div role="alert" className="flex flex-wrap items-center justify-center gap-3 py-8 text-sm">
      {t('common.loadError')}
      <Button type="button" variant="outline" onClick={retry}>{t('common.retry')}</Button>
    </div>
  )
}

/** One Services folder: the whole header row expands or collapses its services. */
function ServiceGroupSection({ label, count, expanded, onToggle, children }: {
  label: string
  count: string
  expanded: boolean
  onToggle: () => void
  children: React.ReactNode
}): React.JSX.Element {
  const panel = useId()
  return (
    <section className="break-inside-avoid pb-3">
      <h2>
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={panel}
          onClick={onToggle}
          className="flex min-h-12 w-full items-center gap-2 rounded-md px-1.5 text-start font-semibold text-primary-text transition-colors hover:bg-surface-tinted"
        >
          <ChevronDown
            aria-hidden
            className={`size-4 shrink-0 transition-transform motion-reduce:transition-none ${expanded ? '' : '-rotate-90 rtl:rotate-90'}`}
          />
          <span className="min-w-0 flex-1 break-words leading-snug rtl:leading-relaxed">{label}</span>
          <span className="shrink-0 text-xs font-medium tabular-nums text-muted-foreground">{count}</span>
        </button>
      </h2>
      <div id={panel} hidden={!expanded} className="pb-2">
        {children}
      </div>
    </section>
  )
}

function ServiceCell({ name, emoji, artwork, basketCount, hasCode, onSelect, onPrefetch }: GalleryTile): React.JSX.Element {
  return (
    <button
      type="button"
      onClick={onSelect}
      onPointerEnter={onPrefetch}
      onFocus={onPrefetch}
      className="group flex min-h-14 w-full items-center gap-3 border-t px-1.5 py-2 text-start text-sm text-foreground transition-colors hover:bg-surface-tinted focus-visible:bg-primary-soft"
    >
      <span className="grid size-8 shrink-0 place-items-center text-xl" aria-hidden>
        {artwork ? <ServiceArtwork artwork={artwork} size="row" /> : emoji}
      </span>
      <span className="min-w-0 flex-1 break-words font-medium leading-snug rtl:leading-relaxed">{name}</span>
      {!!basketCount && <BasketMarker count={basketCount} />}
      {hasCode !== undefined && <CodeBadge hasCode={hasCode} />}
    </button>
  )
}

/** A solid primary chip
 *  means the generated form carries a scannable ref code; a muted, slashed chip
 *  marks any form that can't (none today, but kept for future forms with no
 *  clear corner), so "does this scan back deterministically?" reads at a glance. */
function CodeBadge({ hasCode }: { hasCode: boolean }): React.JSX.Element {
  const { t } = useTranslation()
  const label = hasCode ? t('application.code.has') : t('application.code.none')
  return (
    <span
      title={label}
      className={[
        'relative grid size-5 shrink-0 place-items-center',
        hasCode ? 'text-muted-foreground' : 'text-faint',
      ].join(' ')}
    >
      <QrCode className="h-[13px] w-[13px]" strokeWidth={1.8} aria-hidden />
      {!hasCode && (
        // Diagonal strike — the unambiguous "no QR" signal. Direction-agnostic,
        // so it reads the same in LTR and RTL.
        <span
          aria-hidden
          className="absolute h-[1.5px] w-[17px] -rotate-45 rounded-full bg-muted-foreground/70"
        />
      )}
      <span className="sr-only">{label}</span>
    </span>
  )
}

function BasketMarker({ count }: { count: number }): React.JSX.Element {
  const { t } = useTranslation()
  const label = t('basket.tile.pending', { count })
  return (
    <span title={label} className="inline-flex items-center gap-1 text-xs font-semibold text-primary-text">
      <Mail className="size-4" aria-hidden />
      <bdi aria-hidden>{count}</bdi>
      <span className="sr-only">{label}</span>
    </span>
  )
}

function TabButton({
  children,
  active,
  onClick,
  disabled,
}: {
  children: React.ReactNode
  active: boolean
  onClick: () => void
  disabled?: boolean
}): React.JSX.Element {
  return (
    <button
      type="button"
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      className={[
        'relative inline-flex min-h-11 shrink-0 items-center whitespace-nowrap rounded-full px-3.5 py-1.5 text-[0.78em] font-medium transition-colors md:min-h-0',
        active
          ? 'bg-primary-soft text-primary-text'
          : 'text-muted-foreground hover:bg-surface-tinted hover:text-foreground',
        disabled ? 'cursor-not-allowed opacity-40' : '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {children}
    </button>
  )
}

function PreviewActions({
  onEditFields,
  onNewForm,
}: {
  onEditFields: () => void
  /** Absent for someone who corrects this form but cannot start one. */
  onNewForm?: () => void
}): React.JSX.Element {
  const { t } = useTranslation()

  return (
    <>
      <button
        type="button"
        onClick={onEditFields}
        className="inline-flex min-h-11 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-hairline bg-surface px-3 py-1.5 text-[0.78em] font-medium text-muted-foreground hover:bg-surface-tinted hover:text-foreground md:min-h-0"
      >
        <Pencil className="h-3 w-3 shrink-0" />
        {t('application.editFields')}
      </button>
      {onNewForm && <button
        type="button"
        onClick={onNewForm}
        className="inline-flex min-h-11 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-hairline bg-surface px-3 py-1.5 text-[0.78em] font-medium text-muted-foreground hover:bg-surface-tinted hover:text-foreground md:min-h-0"
      >
        <RotateCcw className="h-3 w-3 shrink-0" />
        {t('application.newForm')}
      </button>}
    </>
  )
}
