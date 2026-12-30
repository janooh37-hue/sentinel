import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { zodResolver } from '@hookform/resolvers/zod'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ChevronLeft, Plus } from 'lucide-react'
import { FormProvider, useForm, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { Link, useBlocker, useLocation, useNavigate, useSearchParams } from 'react-router-dom'

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { SavedRecordActions } from '@/components/books/SavedRecordActions'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ServiceArtwork } from '@/components/ui/service-artwork'
import { ApiError } from '@/lib/api'
import { useAuth } from '@/lib/authContext'
import {
  canIssueDutyCoverLetter,
  canOpenDutyCoverLetter,
  DUTY_COVER_MANAGE_CAP,
  dutyCoverApi,
  dutyCoverErrorEmployee,
  dutyCoverErrorMessage,
  type DutyCoverBatch,
  type DutyCoverLetter,
} from '@/lib/dutyCover'
import { unitLabel } from '@/lib/dutyUnits'
import { parseUtcMs } from '@/lib/time'
import { toast } from '@/lib/toast'
import { useCapabilities } from '@/lib/useCapabilities'
import { useUrlOverlay } from '@/lib/urlState'
import { cn, normalizeDigits } from '@/lib/utils'
import type { EmployeePickerSource } from '@/pages/application/EmployeePicker'
import { DutyCoverEmployees } from './DutyCoverEmployees'
import { DutyCoverLetterFields } from './DutyCoverLetterFields'
import { DutyCoverManagement } from './DutyCoverManagement'
import { DutyCoverTimingFields } from './DutyCoverTimingFields'
import { parseCoverTab, type CoverTab } from './dutyCoverList'
import { refreshAfterDutyCoverChange, useDutyCoverCrews } from './dutyCoverQueries'
import {
  buildCoverRequest,
  draftSchema,
  emptyDraft,
  rowTiming,
  timingWindow,
  type CoverDraft,
  type TimingWindow,
} from './temporaryDutyDraft'
import { coverLetterDefaultsKey, loadTransferDefaults, saveTransferDefaults } from './transferDefaults'
import { useDutyCoverDestinations } from './useDutyCoverDestinations'

const LEAVE_SERVICES = '/services?group=leave'
const HIGHLIGHT_MS = 4050
const EMPTY_HIGHLIGHT = new Set<number>()
const fieldClass = 'grid min-w-0 gap-1.5 text-sm font-medium'
const headingClass = 'text-base font-semibold text-foreground'
const hintClass = 'mt-1 max-w-prose text-sm text-muted-foreground'
const errorClass = 'text-sm text-destructive-text'

/** One form step: its title and guidance beside the fields on wide screens, above them on phones. */
function FormSection({ headingId, title, hint, first, children }: {
  headingId: string
  title: React.ReactNode
  hint?: React.ReactNode
  first?: boolean
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <section
      aria-labelledby={headingId}
      className={cn('grid gap-4 lg:grid-cols-[15rem_minmax(0,1fr)] lg:gap-10', !first && 'border-t border-hairline pt-6')}
    >
      <div className="min-w-0">
        <h2 id={headingId} className={headingClass}>{title}</h2>
        {hint}
      </div>
      <div className="min-w-0 space-y-4">{children}</div>
    </section>
  )
}

export function TemporaryDutyServicePage(): React.JSX.Element {
  const { user } = useAuth()
  const userId = user?.id ?? 0
  return <TemporaryDutyWorkspace key={userId} userId={userId} />
}

function TemporaryDutyWorkspace({ userId }: { userId: number }): React.JSX.Element {
  const { t } = useTranslation()
  const { has, isLoading: capsLoading } = useCapabilities()
  const id = useId()
  const location = useLocation()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const coverOverlay = useUrlOverlay('cover')
  const formOverlay = useUrlOverlay('view')

  const canManage = has(DUTY_COVER_MANAGE_CAP)
  const canOpenLetter = canOpenDutyCoverLetter(has)

  const wantsFormView = formOverlay.value === 'new'
  const isFormView = wantsFormView && canManage
  const tab = parseCoverTab(searchParams.get('tab'))
  const rawCover = coverOverlay.value
  const selectedCoverId = rawCover && /^\d+$/.test(rawCover) && Number(rawCover) > 0 ? Number(rawCover) : null
  const invalidCoverParam = rawCover !== null && selectedCoverId === null

  const [savedLetter, setSavedLetter] = useState<DutyCoverLetter | null>(null)
  const [highlightedIds, setHighlightedIds] = useState<ReadonlySet<number>>(EMPTY_HIGHLIGHT)
  const [formSubmitting, setFormSubmitting] = useState(false)
  const highlightTimerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current)
    }
  }, [])

  // Pin ?tab= on the list view with replace (and drop forbidden ?view=new or malformed ?cover).
  useEffect(() => {
    if (isFormView || (wantsFormView && capsLoading)) return
    const currentTabParam = searchParams.get('tab')
    const staleNewView = wantsFormView && !canManage
    if (currentTabParam === tab && !staleNewView && !invalidCoverParam) return
    const next = new URLSearchParams(searchParams)
    next.set('tab', tab)
    if (staleNewView) next.delete('view')
    if (invalidCoverParam) next.delete('cover')
    navigate({ search: `?${next}` }, { replace: true, state: location.state })
  }, [canManage, capsLoading, invalidCoverParam, isFormView, location.state, navigate, searchParams, tab, wantsFormView])

  const handleTabChange = useCallback((nextTab: CoverTab) => {
    const next = new URLSearchParams(location.search)
    next.set('tab', nextTab)
    next.delete('view')
    navigate({ search: `?${next}` }, { replace: true, state: location.state })
  }, [location.search, location.state, navigate])

  const handleOpenCover = useCallback((coverId: number) => {
    coverOverlay.open(String(coverId), { tab, view: null })
  }, [coverOverlay, tab])

  const handleCloseCover = useCallback(() => {
    coverOverlay.close()
  }, [coverOverlay])

  const handleClearUnavailableCover = useCallback(() => {
    const next = new URLSearchParams(location.search)
    next.delete('cover')
    next.set('tab', parseCoverTab(next.get('tab')))
    navigate({ search: `?${next}` }, { replace: true, state: null })
  }, [location.search, navigate])

  const openForm = useCallback(() => {
    if (!canManage) return
    formOverlay.open('new', { tab, cover: null })
  }, [canManage, formOverlay, tab])

  const closeForm = useCallback(() => {
    if (formSubmitting) return
    if ((location.state as { overlay?: boolean } | null)?.overlay === true) {
      navigate(-1)
      return
    }
    const next = new URLSearchParams(location.search)
    next.delete('view')
    const search = next.toString()
    navigate({ search: search ? `?${search}` : '' }, { replace: true, state: location.state })
  }, [formSubmitting, location.search, location.state, navigate])

  const handleCreated = useCallback((batch: DutyCoverBatch) => {
    if (batch.letter?.book_id != null && batch.letter.ref) {
      setSavedLetter(batch.letter)
    } else {
      setSavedLetter(null)
    }
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current)
    setHighlightedIds(new Set(batch.covers.map((cover) => cover.id)))
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedIds(EMPTY_HIGHLIGHT)
      highlightTimerRef.current = null
    }, HIGHLIGHT_MS)

    const now = Date.now()
    const allUpcoming = batch.covers.length > 0 && batch.covers.every((cover) => parseUtcMs(cover.starts_at) > now)
    const targetTab: CoverTab = allUpcoming ? 'upcoming' : 'current'
    const next = new URLSearchParams(location.search)
    next.delete('view')
    next.delete('cover')
    next.set('tab', targetTab)
    navigate({ search: `?${next}` }, { replace: true, state: null })
  }, [location.search, navigate])

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto bg-background">
      <div className={cn('mx-auto w-full px-3 pb-10 pt-3 sm:px-6 sm:pt-6', isFormView ? 'max-w-5xl' : 'max-w-7xl')}>
        <header className="mb-4 sm:mb-5">
          {isFormView ? (
            <button
              type="button"
              disabled={formSubmitting}
              onClick={closeForm}
              className="mb-1.5 inline-flex min-h-9 items-center gap-1.5 text-sm font-medium text-primary hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 pointer-coarse:min-h-[44px] sm:mb-2.5"
            >
              <ChevronLeft className="size-4 rtl:rotate-180" aria-hidden />
              {t('dutyLocations.cover.title')}
            </button>
          ) : (
            <Link
              to={LEAVE_SERVICES}
              className="mb-1.5 inline-flex min-h-9 items-center gap-1.5 text-sm font-medium text-primary hover:underline pointer-coarse:min-h-[44px] sm:mb-2.5"
            >
              <ChevronLeft className="size-4 rtl:rotate-180" aria-hidden />
              {t('application.serviceGroups.leave')}
            </Link>
          )}
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
            <div className="flex min-w-0 flex-1 items-start gap-2.5 sm:gap-3">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-surface ring-1 ring-hairline sm:size-11" aria-hidden>
                <ServiceArtwork artwork="duty-resumption" size="gallery" />
              </span>
              <div className="min-w-0">
                <h1 id={`${id}-title`} className="text-[1.15em] font-bold leading-snug text-foreground sm:text-[1.4em]">
                  {t(isFormView ? 'dutyLocations.cover.manage.assign' : 'dutyLocations.cover.title')}
                </h1>
                <p className="mt-0.5 max-w-prose text-sm text-muted-foreground">
                  {t('dutyLocations.cover.permanentUnchanged')}
                </p>
              </div>
            </div>
            {!isFormView && canManage && (
              <Button
                type="button"
                onClick={openForm}
                className="min-h-[44px] w-full shrink-0 sm:ms-auto sm:min-h-10 sm:w-auto"
              >
                <Plus className="size-4" strokeWidth={2} aria-hidden />
                {t('dutyLocations.cover.manage.assign')}
              </Button>
            )}
          </div>
        </header>

        {!isFormView && canOpenLetter && savedLetter?.book_id != null && savedLetter.ref && (
          <SavedRecordActions
            bookId={savedLetter.book_id}
            refNumber={savedLetter.ref}
            detail={t('dutyLocations.cover.letterIssued')}
            className="mb-4"
          />
        )}

        {isFormView ? (
          <TemporaryDutyForm
            userId={userId}
            titleId={`${id}-title`}
            onCancel={closeForm}
            onCreated={handleCreated}
            onSubmittingChange={setFormSubmitting}
          />
        ) : (
          <DutyCoverManagement
            tab={tab}
            onTabChange={handleTabChange}
            selectedCoverId={selectedCoverId}
            onOpenCover={handleOpenCover}
            onCloseCover={handleCloseCover}
            onClearUnavailableCover={handleClearUnavailableCover}
            onAssign={openForm}
            highlightedIds={highlightedIds}
            onLetterIssued={setSavedLetter}
          />
        )}
      </div>
    </div>
  )
}

function TemporaryDutyForm({ userId, titleId, onCancel, onCreated, onSubmittingChange }: {
  userId: number
  titleId: string
  onCancel: () => void
  onCreated: (batch: DutyCoverBatch) => void
  onSubmittingChange: (submitting: boolean) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const { has } = useCapabilities()
  const canLetter = canIssueDutyCoverLetter(has)
  const queryClient = useQueryClient()
  const id = useId()
  const submissionLocked = useRef(false)
  const mountedRef = useRef(true)
  const allowLeave = useRef(false)
  const [saving, setSaving] = useState(false)
  const [adding, setAdding] = useState(false)
  const [needsDepartment, setNeedsDepartment] = useState(false)
  const defaultsKey = coverLetterDefaultsKey(userId)
  const [letterDefaults] = useState(() => loadTransferDefaults(defaultsKey))

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      onSubmittingChange(false)
    }
  }, [onSubmittingChange])

  const methods = useForm<CoverDraft>({
    resolver: zodResolver(draftSchema),
    defaultValues: emptyDraft(letterDefaults),
  })
  const { register, control, handleSubmit, setError, formState: { errors, isDirty } } = methods
  const [unit, sharedMode, rows, letter] = useWatch({ control, name: ['unit', 'shared.mode', 'rows', 'letter'] })
  const { units, posts } = useDutyCoverDestinations(userId, unit)
  const crews = useDutyCoverCrews(
    sharedMode === 'replacement' || rows.some((row) => row.own && row.timing.mode === 'replacement'),
  )
  const everyoneOwnTime = rows.length > 0 && rows.every((row) => row.own)

  const employeeSource = useMemo(() => ({
    searchKey: ['duty-cover-employee-search', userId] as const,
    selectedKey: ['duty-cover-employee-selection', userId] as const,
    refetchInterval: 30_000,
    search: async (q: string | undefined) => ({
      items: (await dutyCoverApi.employees(q ? normalizeDigits(q) : undefined)).map(({ employee_id, name_en, name_ar, home_department }) => ({
        id: employee_id, name_en, name_ar, department: home_department,
      })),
    }),
    get: async (employeeId: string) => {
      const employee = await dutyCoverApi.employee(employeeId)
      return { ...employee, id: employee.employee_id }
    },
  }) satisfies EmployeePickerSource, [userId])

  const create = useMutation({
    mutationFn: dutyCoverApi.create,
    onMutate: () => {
      onSubmittingChange(true)
    },
    onSuccess: (batch, request) => {
      refreshAfterDutyCoverChange(queryClient, ...batch.covers.map((cover) => cover.employee_id))
      if (request.letter) {
        const { recipient_id, manager_id, cc } = request.letter
        saveTransferDefaults({ recipientId: recipient_id ?? null, managerId: manager_id ?? null, cc: cc ?? [] }, defaultsKey)
      }
      toast.success(t('dutyLocations.cover.createdCount', { count: batch.covers.length }))
      if (mountedRef.current) {
        allowLeave.current = true
        setSaving(false)
        onSubmittingChange(false)
        onCreated(batch)
      }
    },
    onError: (error) => {
      submissionLocked.current = false
      if (mountedRef.current) {
        setSaving(false)
        onSubmittingChange(false)
        if (error instanceof ApiError && error.code === 'DUTY_COVER_INVALID_DEPARTMENT') setNeedsDepartment(true)
      }
    },
  })
  const failedEmployee = create.error ? dutyCoverErrorEmployee(create.error) : null
  const rowError = failedEmployee ? { employeeId: failedEmployee, message: dutyCoverErrorMessage(create.error) } : null
  const pending = saving || create.isPending
  const shouldBlock = useCallback(() => !allowLeave.current && (isDirty || pending), [isDirty, pending])
  const blocker = useBlocker(shouldBlock)

  useEffect(() => {
    if (blocker.state === 'blocked' && pending) blocker.reset()
  }, [blocker, pending])

  useEffect(() => {
    if (!isDirty && !pending) return
    const warnBeforeUnload = (event: BeforeUnloadEvent): void => {
      if (allowLeave.current) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', warnBeforeUnload)
    return () => window.removeEventListener('beforeunload', warnBeforeUnload)
  }, [isDirty, pending])

  function submit(draft: CoverDraft): void {
    if (adding || submissionLocked.current) return
    const shared = draft.rows.some((row) => !row.own) ? timingWindow(draft.shared) : null
    const windows: TimingWindow[] = []
    for (const [index, row] of draft.rows.entries()) {
      const timing = rowTiming(draft, row)
      if (timing.mode === 'replacement' && timing.crewId && crews.isError) return
      const window = row.own ? timingWindow(timing) : shared
      if (!window) {
        setError(row.own ? `rows.${index}.timing.endDate` : 'shared.endDate', { type: 'range' }, { shouldFocus: true })
        return
      }
      windows.push(window)
    }
    submissionLocked.current = true
    setSaving(true)
    create.mutate(buildCoverRequest(draft, windows, canLetter))
  }

  return (
    <FormProvider {...methods}>
      <form
        aria-labelledby={titleId}
        aria-busy={adding || pending}
        onSubmit={(event) => void handleSubmit(submit)(event)}
        noValidate
        className="rounded-xl border border-hairline bg-surface p-4 sm:p-6"
      >
        <fieldset disabled={pending} className="min-w-0 space-y-6">
          <FormSection
            first
            headingId={`${id}-where`}
            title={t('dutyLocations.cover.temporaryLocation')}
            hint={<p className={hintClass}>{t('dutyLocations.cover.locationHint')}</p>}
          >
            <div className="grid gap-3 md:grid-cols-2">
              <div className={fieldClass}>
                <label htmlFor={`${id}-unit`}>{t('dutyLocations.cover.receivingUnit')}</label>
                <Input {...register('unit')} id={`${id}-unit`} dir="auto" required maxLength={128} list={`${id}-units`} aria-invalid={Boolean(errors.unit)} aria-describedby={errors.unit ? `${id}-unit-error` : undefined} />
                <datalist id={`${id}-units`}>{units.map((name) => <option key={name} value={name} label={unitLabel(name, t)} />)}</datalist>
                {errors.unit && <span id={`${id}-unit-error`} role="alert" className={errorClass}>{t('dutyLocations.cover.receivingUnitRequired')}</span>}
              </div>
              <label className={fieldClass}>
                {t('dutyLocations.cover.receivingPost')}
                <Input {...register('post')} dir="auto" maxLength={128} list={posts.length ? `${id}-posts` : undefined} />
                {posts.length > 0 && <datalist id={`${id}-posts`}>{posts.map((post) => <option key={post} value={post} />)}</datalist>}
              </label>
              {needsDepartment && (
                <label className={fieldClass}>
                  {t('dutyLocations.cover.receivingDepartment')}
                  <Input {...register('department')} dir="auto" maxLength={128} autoFocus />
                </label>
              )}
            </div>
          </FormSection>

          <FormSection
            headingId={`${id}-when`}
            title={t('dutyLocations.cover.sharedTiming')}
            hint={<p className={hintClass}>{t(everyoneOwnTime ? 'dutyLocations.cover.sharedTimingUnused' : 'dutyLocations.cover.sharedTimingHint')}</p>}
          >
            {!everyoneOwnTime && <DutyCoverTimingFields path="shared" crews={crews} />}
          </FormSection>

          <FormSection
            headingId={`${id}-who`}
            title={<>
              {t('dutyLocations.cover.employees')}
              {rows.length > 0 && <span className="ms-2 font-medium tabular-nums text-muted-foreground" aria-hidden>{rows.length}</span>}
            </>}
            hint={<p className={hintClass}>{t('dutyLocations.cover.employeesHint')}</p>}
          >
            <DutyCoverEmployees
              source={employeeSource}
              adding={adding}
              setAdding={setAdding}
              getEmployee={employeeSource.get}
              crews={crews}
              rowError={rowError}
            />
          </FormSection>

          {canLetter && (
            <FormSection
              headingId={`${id}-letter`}
              title={t('dutyLocations.cover.letterSection')}
              hint={<p id={`${id}-letter-hint`} className={hintClass}>{t('dutyLocations.cover.letterOrderHint')}</p>}
            >
              <label className="flex min-h-9 w-fit items-center gap-2.5 text-sm font-medium pointer-coarse:min-h-[44px]">
                <input {...register('letter')} type="checkbox" className="size-4 accent-primary" aria-describedby={`${id}-letter-hint`} />
                {t('dutyLocations.cover.letter')}
              </label>
              {letter && <DutyCoverLetterFields />}
            </FormSection>
          )}

          {create.error && !rowError && <p role="alert" className={errorClass}>{dutyCoverErrorMessage(create.error)}</p>}
        </fieldset>
        <div className="sticky bottom-0 z-10 -mx-4 -mb-4 mt-6 flex flex-wrap items-center justify-end gap-2 rounded-b-xl border-t border-hairline bg-surface px-4 py-3 sm:-mx-6 sm:-mb-6 sm:px-6">
          {rowError && <p className="me-auto text-sm text-destructive-text">{t('dutyLocations.cover.nothingSaved')}</p>}
          <Button type="button" variant="outline" disabled={create.isPending} onClick={onCancel}>{t('common.cancel')}</Button>
          <Button type="submit" disabled={adding || pending}>
            {create.isPending ? t('common.loading')
              : rows.length ? t('dutyLocations.cover.assignCount', { count: rows.length }) : t('dutyLocations.cover.create')}
          </Button>
        </div>
      </form>
      <AlertDialog
        open={blocker.state === 'blocked' && !pending}
        onOpenChange={(open) => {
          if (!open && blocker.state === 'blocked') blocker.reset()
        }}
      >
        <AlertDialogContent role="alertdialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{t('books.includedPapers.discardTitle')}</AlertDialogTitle>
            <AlertDialogDescription>{t('books.includedPapers.discardConfirm')}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => { if (blocker.state === 'blocked') blocker.reset() }}>
              {t('common.cancel')}
            </AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive active:bg-destructive hover:underline"
              onClick={() => { if (blocker.state === 'blocked') blocker.proceed() }}
            >
              {t('books.includedPapers.discard')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </FormProvider>
  )
}
