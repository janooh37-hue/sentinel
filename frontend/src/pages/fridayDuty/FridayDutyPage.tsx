import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Archive, BookOpen, CalendarDays, Check, ChevronLeft, ChevronRight, Clock3, Copy, Download, Eye, FilePenLine, FileSpreadsheet, Save, UsersRound } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link, useBeforeUnload, useBlocker, useNavigate, useSearchParams } from 'react-router-dom'

import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { ServiceArtwork } from '@/components/ui/service-artwork'
import { ApiError } from '@/lib/api'
import { FRIDAY_DUTY_MANAGE_CAP, fridayDutyHref } from '@/lib/fridayDutyAccess'
import {
  fridayAccessLost, fridayDutyApi, fridayNotIssued, fridayWeekKey,
  type FridayAccess, type FridayEdit, type FridayExport, type FridayWeek, type FridayWeekSelection, type FridayWrite,
} from '@/lib/fridayDutyApi'
import { saveOrShareBlob } from '@/lib/pwaFileTransfer'
import { useCapabilities } from '@/lib/useCapabilities'
import { cn } from '@/lib/utils'
import {
  FridayArchiveDialog, FridayCalendarDialog, FridayDuplicateDialog, FridayGuideDialog, FridayPaperDialog, type FridayCopy,
} from './FridayDutyDialogs'
import { FridayGroupsDialog } from './FridayGroupsDialog'
import {
  applyRosterEdits, canSetWorking, FIRST_FRIDAY, FRIDAY_HOURS, isRosterFriday, sameRosterEdits, shiftRosterDay, upcomingRosterDay,
} from './fridayRosterModel'
import { RosterError, rosterButtonClass } from './FridayRosterScaffold'
import { FridayRosterTable } from './FridayRosterTable'
import { useRosterFormats } from './useRosterFormats'

type RosterDialog = { employeeId: string } | 'groups' | 'calendar' | 'archive' | 'duplicate' | 'paper'
type EditingWeek = { basis: FridayWeek; observedToken: string; edits: FridayEdit[] | null }

export function FridayDutyPage() {
  const { t } = useTranslation()
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const client = useQueryClient()
  const { has, isLoading: capabilitiesLoading } = useCapabilities()
  const canManage = has(FRIDAY_DUTY_MANAGE_CAP)
  const access: FridayAccess = canManage ? 'manage' : 'view'
  const [copy, setCopy] = useState<FridayCopy | null>(null)
  const [guideOpen, setGuideOpen] = useState(false)
  const guideOpener = useRef<HTMLButtonElement>(null)
  const requestedDay = params.get('day') ?? ''
  const day = isRosterFriday(requestedDay) ? requestedDay : undefined
  const requestedRevision = params.get('revision') ?? ''
  const revisionNumber = /^\d+$/.test(requestedRevision) ? Number(requestedRevision) : 0
  const revision = day && revisionNumber > 0 && Number.isSafeInteger(revisionNumber) ? revisionNumber : undefined
  const selection = { day, revision }
  const queryKey = fridayWeekKey(selection, access)
  const week = useQuery({
    queryKey,
    queryFn: ({ signal }) => fridayDutyApi.week(selection, signal),
    enabled: !capabilitiesLoading,
    retry: (attempt, error) => attempt < 1 && !fridayNotIssued(error) && !fridayAccessLost(error),
    staleTime: 0,
  })
  useEffect(() => {
    if (capabilitiesLoading || canManage) return
    // eslint-disable-next-line react-hooks/set-state-in-effect -- drop an in-memory copied draft when manage access is lost
    setCopy(null)
    client.removeQueries({
      queryKey: ['friday-duty'],
      predicate: (query) => query.queryKey.at(-1) !== 'view',
    })
  }, [canManage, capabilitiesLoading, client])

  function openWeek(nextDay: string, nextRevision?: number) {
    if (day === nextDay && revision === nextRevision) return
    navigate(nextRevision === undefined ? fridayDutyHref(nextDay) : `${fridayDutyHref(nextDay)}&revision=${nextRevision}`)
  }

  async function recordWeek(next: FridayWeek) {
    await client.cancelQueries({ queryKey: ['friday-duty', 'week'] })
    await client.invalidateQueries({ queryKey: ['friday-duty'], refetchType: 'none' })
    // Saving groups during a revision changes the proposal, not the issued week.
    if (next.state === 'proposal' && week.data?.state === 'final') return
    client.setQueryData(fridayWeekKey({ day: next.day }, access), next)
    if (day === undefined) client.setQueryData(queryKey, next)
    setCopy(null)
  }

  return (
    <div className="min-w-0 flex-1 overflow-auto overscroll-contain bg-background" data-ptr-scroller>
      <div className="mx-auto grid w-full max-w-[78rem] gap-3 px-3 pb-6 pt-1 sm:gap-4 sm:px-6 sm:pt-3">
        <header className="min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-x-2">
            <Link to="/services?group=leave" className={cn(buttonVariants({ variant: 'link' }), rosterButtonClass, 'px-0 text-primary-text')}>
              <ChevronLeft className="size-4 shrink-0 rtl:rotate-180" aria-hidden />{t('application.serviceGroups.leave')}
            </Link>
            {canManage && <Button ref={guideOpener} variant="ghost" className={cn(rosterButtonClass, 'px-2 text-primary-text')} onClick={() => setGuideOpen(true)}>
              <BookOpen aria-hidden className="size-4 shrink-0" />{t('fridayDuty.guide.label')}
            </Button>}
          </div>
          <div className="flex items-center gap-3">
            <ServiceArtwork artwork="friday-duty" className="shrink-0" />
            <div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-0.5">
              <h1 className="text-2xl font-bold text-foreground">{t('fridayDuty.title')}</h1>
              <p className="flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground">
                {t('fridayDuty.officeOnly')}
                <span className="inline-flex items-center gap-1 font-medium text-foreground">
                  <Clock3 aria-hidden className="size-4" /><bdi dir="ltr" className="tabular-nums">{FRIDAY_HOURS}</bdi>
                </span>
              </p>
            </div>
          </div>
        </header>
        {canManage && guideOpen && <FridayGuideDialog onClose={() => setGuideOpen(false)} returnFocusRef={guideOpener} />}
        {capabilitiesLoading ? (
          <p role="status" className="rounded-lg border bg-surface p-4 text-sm text-muted-foreground">{t('common.loading')}</p>
        ) : week.error && (!week.data || fridayAccessLost(week.error)) ? (
          !canManage && fridayNotIssued(week.error) ? (
            <FridayIssuedEmpty day={day ?? upcomingRosterDay()} revision={revision} access={access} onOpenWeek={openWeek} />
          ) : <RosterError error={week.error} onRetry={() => void week.refetch()} />
        ) : !canManage && week.data && week.data.state !== 'final' ? (
          <FridayIssuedEmpty day={day ?? upcomingRosterDay()} revision={revision} access={access} onOpenWeek={openWeek} />
        ) : week.data ? (
          <FridayWeekWorkspace key={`${day ?? 'upcoming'}:${revision ?? 'current'}:${access}`} week={week.data} selection={selection} access={access}
            seed={canManage && copy?.week.day === day && revision === undefined ? copy : null}
            onOpenWeek={openWeek}
            onCopy={(value) => {
              client.setQueryData(fridayWeekKey({ day: value.week.day }, access), value.week)
              setCopy(value)
              openWeek(value.week.day)
            }}
            onDiscardCopy={() => setCopy(null)}
            onSaved={recordWeek}
            loadError={week.error}
            reload={() => void week.refetch()}
          />
        ) : (
          <p role="status" className="rounded-lg border bg-surface p-4 text-sm text-muted-foreground">{t('common.loading')}</p>
        )}
      </div>
    </div>
  )
}

function FridayIssuedEmpty({ day, revision, access, onOpenWeek }: {
  day: string
  revision?: number
  access: FridayAccess
  onOpenWeek: (day: string, revision?: number) => void
}) {
  const { t } = useTranslation()
  const { date, number } = useRosterFormats()
  const [dialog, setDialog] = useState<'calendar' | 'archive' | null>(null)
  const dialogOpener = useRef<HTMLElement>(null)
  function showDialog(name: 'calendar' | 'archive', event: React.MouseEvent<HTMLButtonElement>) {
    dialogOpener.current = event.currentTarget
    setDialog(name)
  }
  function closeDialog() {
    setDialog(null)
  }
  return (
    <>
      <section aria-labelledby="friday-week-heading" className="min-w-0 rounded-lg border bg-surface">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-3 py-2 sm:px-5 sm:py-4">
          <div className="flex min-w-0 items-center justify-between gap-2 max-sm:w-full sm:gap-4">
            <Button variant="outline" size="icon" className="shrink-0 max-sm:size-[44px]" disabled={day <= FIRST_FRIDAY}
              aria-label={t('fridayDuty.previousFriday')} onClick={() => onOpenWeek(shiftRosterDay(day, -7))}>
              <ChevronLeft aria-hidden className="size-4 rtl:rotate-180" />
            </Button>
            <div className="min-w-0 text-center wrap-anywhere">
              <h2 id="friday-week-heading" tabIndex={-1} className="text-balance text-lg font-bold leading-snug max-[360px]:text-base sm:text-2xl">
                <time dateTime={day}>{date.format(new Date(day))}</time>
              </h2>
              {revision !== undefined && <div className="mt-1 text-sm text-muted-foreground">{t('fridayDuty.revision', { revision: number.format(revision) })}</div>}
            </div>
            <Button variant="outline" size="icon" className="shrink-0 max-sm:size-[44px]"
              aria-label={t('fridayDuty.nextFriday')} onClick={() => onOpenWeek(shiftRosterDay(day, 7))}>
              <ChevronRight aria-hidden className="size-4 rtl:rotate-180" />
            </Button>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-2 max-sm:w-full max-sm:justify-center">
            <Button variant="ghost" className={cn(rosterButtonClass, 'min-w-11 px-2 text-foreground')} onClick={(event) => showDialog('calendar', event)}>
              <CalendarDays aria-hidden className="size-4 shrink-0" />{t('fridayDuty.calendar')}
            </Button>
            <Button variant="ghost" className={cn(rosterButtonClass, 'min-w-11 px-2 text-foreground')} onClick={(event) => showDialog('archive', event)}>
              <Archive aria-hidden className="size-4 shrink-0" />{t('fridayDuty.archive')}
            </Button>
          </div>
        </div>
        <div className="border-t px-4 py-6 text-center sm:px-5">
          <p className="font-medium text-foreground">{t('fridayDuty.noIssued')}</p>
          <p className="mt-1 text-sm text-muted-foreground">{t('fridayDuty.noIssuedHelp')}</p>
        </div>
      </section>
      {dialog === 'calendar' && <FridayCalendarDialog day={day} access={access} onClose={closeDialog} onSelect={onOpenWeek} returnFocusRef={dialogOpener} />}
      {dialog === 'archive' && <FridayArchiveDialog day={day} access={access} onClose={closeDialog} onSelect={onOpenWeek} returnFocusRef={dialogOpener} />}
    </>
  )
}

function FridayWeekWorkspace({ week, selection, access, seed, onOpenWeek, onCopy, onDiscardCopy, onSaved, loadError, reload }: {
  week: FridayWeek
  selection: FridayWeekSelection
  access: FridayAccess
  seed: FridayCopy | null
  onOpenWeek: (day: string, revision?: number) => void
  onCopy: (copy: FridayCopy) => void
  onDiscardCopy: () => void
  onSaved: (week: FridayWeek) => Promise<void>
  loadError: Error | null
  reload: () => void
}) {
  const { t } = useTranslation()
  const { date, stamp, number } = useRosterFormats()
  const canManage = access === 'manage'
  const [editing, setEditing] = useState<EditingWeek | null>(() => seed && !sameRosterEdits(seed.week, seed.edits)
    ? { basis: seed.week, observedToken: seed.week.token, edits: seed.edits }
    : null)
  const [dialog, setDialog] = useState<RosterDialog | null>(null)
  const assignmentId = dialog && typeof dialog === 'object' ? dialog.employeeId : undefined
  const [confirmation, setConfirmation] = useState<'finalize' | 'reload' | null>(null)
  const [groupDirty, setGroupDirty] = useState(false)
  const [weeklyDirty, setWeeklyDirty] = useState(false)
  const [notice, setNotice] = useState(seed ? 'fridayDuty.copyReady' : '')
  const dialogOpener = useRef<HTMLElement>(null)
  const finalizeOpener = useRef<HTMLButtonElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const basis = editing?.basis ?? week
  const edits = editing?.edits ?? null
  const dirty = edits !== null
  const payload = (finalize: boolean): FridayWrite => ({ token: basis.token, rows: edits ?? basis.rows.map((row) => row.edit), finalize })
  const save = useMutation({
    mutationFn: (finalize: boolean) => fridayDutyApi.save(basis.day, payload(finalize)),
    onSuccess: async (next) => {
      await onSaved(next)
      setEditing(null)
      setNotice(next.state === 'final' ? 'fridayDuty.finalized' : 'fridayDuty.draftSaved')
      if (next.state === 'final') heading.current?.focus()
    },
  })
  const revise = useMutation({
    mutationFn: () => fridayDutyApi.week({ day: week.day, revise: true }),
    onSuccess: (proposal) => {
      setEditing({ basis: proposal, observedToken: week.token, edits: null })
      setNotice('fridayDuty.revisionReady')
      heading.current?.focus()
    },
  })
  const download = useMutation({
    mutationFn: (kind: FridayExport) => fridayDutyApi.export(kind, week.day, week.revision),
    onSuccess: ({ blob, filename }) => saveOrShareBlob(blob, filename),
  })
  const busy = save.isPending || revise.isPending || download.isPending
  const guardNavigation = canManage && (dirty || groupDirty || weeklyDirty || busy)
  const blocker = useBlocker(guardNavigation)
  useBeforeUnload((event) => {
    if (guardNavigation) {
      event.preventDefault()
      event.returnValue = ''
    }
  })
  const error = save.error ?? revise.error ?? download.error ?? loadError
  const stale = (editing !== null && editing.observedToken !== week.token) || (error instanceof ApiError && error.code === 'FRIDAY_STALE')
  const editable = canManage && !stale && !week.holiday && week.editable && basis.editable && basis.state !== 'final' && selection.revision === undefined
  const rows = useMemo(() => applyRosterEdits(basis, edits), [basis, edits])
  useEffect(() => {
    // A saved assignment can move the opener to another branch or out of this filter.
    if (notice === 'fridayDuty.assignmentSaved' && dialogOpener.current && !dialogOpener.current.isConnected) {
      dialogOpener.current = heading.current
      if (document.activeElement === document.body) heading.current?.focus()
    }
  }, [notice, rows])
  const counts = { work: 0, off: 0, exceptions: 0, all: rows.length }
  let unassigned = 0
  let annual = 0
  let covers = 0
  for (const row of rows) {
    if (!canSetWorking(row)) counts.exceptions++
    else if (row.status === 'work') counts.work++
    else counts.off++
    if (row.status === 'annual') annual++
    if (row.status === 'unassigned') unassigned++
    if (row.cover) covers++
  }
  const working = counts.work
  const canPreview = canManage && (basis.state === 'final' || (editable && working > 0))
  const needsSetup = editable && !working && unassigned > 0
  const day = basis.day
  const savedAt = basis.saved_at && new Date(basis.saved_at)

  function showDialog(name: RosterDialog, event: React.MouseEvent<HTMLButtonElement>) {
    dialogOpener.current = event.currentTarget
    setDialog(name)
  }

  function closeDialog() {
    setDialog(null)
    setGroupDirty(false)
  }

  function changeEdits(transform: (current: FridayEdit[]) => FridayEdit[]) {
    setEditing((current) => {
      const origin = current?.basis ?? week
      const next = transform(current?.edits ?? origin.rows.map((row) => row.edit))
      return {
        basis: origin,
        observedToken: current?.observedToken ?? week.token,
        edits: sameRosterEdits(origin, next) ? null : next,
      }
    })
    setNotice('')
    if (save.error) save.reset()
  }

  function refresh() {
    setEditing(null)
    setNotice('')
    onDiscardCopy()
    save.reset()
    revise.reset()
    download.reset()
    reload()
  }

  if (fridayAccessLost(error)) return <RosterError error={error} />
  return (
    <>
      <section aria-labelledby="friday-week-heading" className="min-w-0 rounded-lg border bg-surface">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-3 py-2 sm:px-5 sm:py-4">
          <div className="flex min-w-0 items-center justify-between gap-2 max-sm:w-full sm:gap-4">
            <Button variant="outline" size="icon" className="shrink-0 max-sm:size-[44px]" disabled={busy || day <= FIRST_FRIDAY}
              aria-label={t('fridayDuty.previousFriday')} onClick={() => onOpenWeek(shiftRosterDay(day, -7))}>
              <ChevronLeft aria-hidden className="size-4 rtl:rotate-180" />
            </Button>
            <div className="min-w-0 text-center wrap-anywhere">
              <h2 ref={heading} id="friday-week-heading" tabIndex={-1} className="text-balance text-lg font-bold leading-snug max-[360px]:text-base sm:text-2xl">
                <time dateTime={day}>{date.format(new Date(day))}</time>
              </h2>
              <div className="mt-1 flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-sm">
                <span className="font-semibold text-primary-text">{t('fridayDuty.group', { group: basis.group })}</span>
                <span className={cn('inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs font-semibold',
                  basis.state === 'final' ? 'bg-primary-soft text-primary-on-soft' : 'bg-surface-tinted text-foreground')}>
                  {basis.state === 'final' && <Check aria-hidden className="size-3.5" />}
                  {t(`fridayDuty.state.${basis.state}`)}
                </span>
                {(basis.state !== 'proposal' || basis.revision > 1) && <span className="text-muted-foreground">{t('fridayDuty.revision', { revision: number.format(basis.revision) })}</span>}
              </div>
            </div>
            <Button variant="outline" size="icon" className="shrink-0 max-sm:size-[44px]" disabled={busy}
              aria-label={t('fridayDuty.nextFriday')} onClick={() => onOpenWeek(shiftRosterDay(day, 7))}>
              <ChevronRight aria-hidden className="size-4 rtl:rotate-180" />
            </Button>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-2 max-sm:w-full max-sm:justify-center">
            <Button variant="ghost" className={cn(rosterButtonClass, 'min-w-11 px-2 text-foreground')} disabled={busy} onClick={(event) => showDialog('calendar', event)}>
              <CalendarDays aria-hidden className="size-4 shrink-0" /><span className={editable ? 'max-sm:sr-only' : undefined}>{t('fridayDuty.calendar')}</span>
            </Button>
            <Button variant="ghost" className={cn(rosterButtonClass, 'min-w-11 px-2 text-foreground')} disabled={busy} onClick={(event) => showDialog('archive', event)}>
              <Archive aria-hidden className="size-4 shrink-0" />{t('fridayDuty.archive')}
            </Button>
            {editable && <Button variant={needsSetup ? 'default' : 'ghost'} className={cn(rosterButtonClass, 'px-2', !needsSetup && 'text-foreground')} disabled={dirty || busy} onClick={(event) => showDialog('groups', event)}>
              <UsersRound aria-hidden className="size-4 shrink-0" />{t('fridayDuty.groupsTitle')}
            </Button>}
          </div>
        </div>
        {week.holiday && <p role="status" className="border-t px-4 py-3 text-sm font-medium">{t('fridayDuty.holiday')}</p>}
        {(!week.holiday || savedAt || basis.state === 'final' || selection.revision !== undefined) && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t px-3 py-2 sm:px-5 sm:py-3">
            <div className="min-w-0 grow basis-64 text-sm leading-relaxed wrap-anywhere">
              {editable && dirty && <p className="font-medium text-warning">{t('fridayDuty.unsaved')}</p>}
              {unassigned > 0 && <p className="font-medium text-warning">
                {t('fridayDuty.countUnassigned', { total: number.format(unassigned) })}
                {editable && !dirty && <> · {t('fridayDuty.unassignedHelp')}</>}
              </p>}
              {editable && !working && <p>{t('fridayDuty.noWorkersYet')}</p>}
              {editable && working > 0 && !dirty && !unassigned && <p className="font-medium">
                {t(annual && counts.off ? 'fridayDuty.coverHint' : 'fridayDuty.reviewHint')}
              </p>}
              {!week.editable && !week.holiday && basis.state !== 'final' && <p>{t('fridayDuty.errors.closed')}</p>}
              {(annual > 0 || covers > 0) && <p className="flex flex-wrap gap-x-4 text-foreground">
                {annual > 0 && <span>{t('fridayDuty.countAnnual', { total: number.format(annual) })}</span>}
                {covers > 0 && <span>{t('fridayDuty.countCover', { total: number.format(covers) })}</span>}
              </p>}
              {savedAt && !Number.isNaN(savedAt.getTime()) && <p className="text-xs text-muted-foreground">
                <time dateTime={savedAt.toISOString()}>{stamp.format(savedAt)}</time>{basis.saved_by && <> · <bdi>{basis.saved_by}</bdi></>}
              </p>}
            </div>
            <div className="flex min-w-0 flex-wrap items-stretch gap-2 max-sm:w-full max-sm:*:flex-auto max-sm:*:px-2 max-sm:*:wrap-anywhere">
              {editable && <Button variant="outline" className={rosterButtonClass} disabled={busy || (basis.state === 'draft' && !dirty)} onClick={() => save.mutate(false)}>
                <Save aria-hidden className="size-4 shrink-0" />{t('fridayDuty.saveDraft')}
              </Button>}
              {canManage && basis.state === 'final' && week.editable && selection.revision === undefined && <Button variant="ghost" className={rosterButtonClass} disabled={busy || stale} onClick={() => revise.mutate()}>
                <FilePenLine aria-hidden className="size-4 shrink-0" />{t('fridayDuty.revise')}
              </Button>}
              {selection.revision !== undefined && <Button variant="outline" className={rosterButtonClass} disabled={busy} onClick={() => onOpenWeek(week.day)}>{t('fridayDuty.openCurrent')}</Button>}
              {canManage && basis.state === 'final' && <Button variant="ghost" className={rosterButtonClass} disabled={busy} onClick={(event) => showDialog('duplicate', event)}>
                <Copy aria-hidden className="size-4 shrink-0" />{t('fridayDuty.duplicate')}
              </Button>}
              {canPreview && <Button variant="outline" className={rosterButtonClass} disabled={busy} onClick={(event) => showDialog('paper', event)}>
                <Eye aria-hidden className="size-4 shrink-0" />{t('fridayDuty.preview')}
              </Button>}
              {editable && working > 0 && <Button ref={finalizeOpener} className={cn(rosterButtonClass, 'font-semibold max-sm:w-full')} disabled={busy} onClick={() => setConfirmation('finalize')}>
                <Check aria-hidden className="size-4 shrink-0" />{t('fridayDuty.finalize')}
              </Button>}
              {basis.state === 'final' && <>
                <Button variant="outline" className={rosterButtonClass} aria-label={t('fridayDuty.downloadExcel')} disabled={busy} onClick={() => download.mutate('xlsx')}>
                  <FileSpreadsheet aria-hidden className="size-4 shrink-0" />
                  <span className="sm:hidden">{t('fridayDuty.excel')}</span><span className="max-sm:hidden">{t('fridayDuty.downloadExcel')}</span>
                </Button>
                <Button className={rosterButtonClass} aria-label={t('fridayDuty.downloadPdf')} disabled={busy} onClick={() => download.mutate('pdf')}>
                  <Download aria-hidden className="size-4 shrink-0" />
                  <span className="sm:hidden">{t('fridayDuty.pdf')}</span><span className="max-sm:hidden">{t('fridayDuty.downloadPdf')}</span>
                </Button>
              </>}
            </div>
          </div>
        )}
        {notice && <p role="status" className="border-t px-4 py-2 text-sm font-medium text-primary-on-soft">{t(notice)}</p>}
      </section>
      {error ? <RosterError error={error} onRetry={stale || error === loadError ? () => { if (dirty) setConfirmation('reload'); else refresh() } : undefined} />
        : stale ? <RosterError error={new ApiError(409, 'FRIDAY_STALE', '')} onRetry={() => { if (dirty) setConfirmation('reload'); else refresh() }} /> : null}
      {!week.holiday && <FridayRosterTable week={basis} rows={rows} counts={counts} editable={editable && !busy}
        onWeeklyDirty={setWeeklyDirty}
        onAssign={editable && !busy && !dirty ? (employeeId, event) => showDialog({ employeeId }, event) : undefined}
        onEdit={(value) => changeEdits((old) => old.map((edit) => edit.employee_id === value.employee_id ? value : edit))}
        onMove={(employee, neighbor) => changeEdits((old) => {
          const from = old.findIndex((row) => row.employee_id === employee)
          const to = old.findIndex((row) => row.employee_id === neighbor)
          const next = old.slice()
          next[from] = old[to]
          next[to] = old[from]
          return next
        })}
      />}
      {canManage && (dialog === 'groups' || assignmentId) && <FridayGroupsDialog week={basis} employeeId={assignmentId}
        onDirty={() => setGroupDirty(true)} returnFocusRef={dialogOpener}
        onClose={(needsRefresh) => {
          closeDialog()
          if (needsRefresh) refresh()
        }}
        onSaved={async (next) => {
          await onSaved(next)
          setEditing(week.state === 'final'
            ? { basis: next, observedToken: week.token, edits: null }
            : null)
          closeDialog()
          setNotice(assignmentId ? 'fridayDuty.assignmentSaved' : 'fridayDuty.groupsSaved')
        }} />}
      {dialog === 'calendar' && <FridayCalendarDialog day={day} access={access} onClose={closeDialog} onSelect={onOpenWeek} returnFocusRef={dialogOpener} />}
      {dialog === 'archive' && <FridayArchiveDialog day={day} access={access} onClose={closeDialog} onSelect={onOpenWeek} returnFocusRef={dialogOpener} />}
      {canManage && dialog === 'duplicate' && <FridayDuplicateDialog source={basis} onClose={closeDialog} returnFocusRef={dialogOpener} onCopy={(value) => { closeDialog(); onCopy(value) }} />}
      {canManage && dialog === 'paper' && <FridayPaperDialog request={{ day, revision: basis.revision, draft: basis.state === 'final' ? undefined : payload(false) }}
        onClose={closeDialog} returnFocusRef={dialogOpener} />}
      <ConfirmDialog open={confirmation !== null} onOpenChange={(open) => { if (!open) setConfirmation(null) }}
        title={t(confirmation === 'finalize' ? 'fridayDuty.finalizeTitle' : 'fridayDuty.discardTitle')}
        description={t(confirmation === 'finalize' ? 'fridayDuty.finalizeHelp' : 'fridayDuty.discardHelp')}
        confirmLabel={t(confirmation === 'finalize' ? 'fridayDuty.finalize' : 'fridayDuty.discard')}
        onConfirm={() => { if (confirmation === 'finalize') save.mutate(true); else refresh() }}
        destructive={confirmation === 'reload'} returnFocusRef={confirmation === 'finalize' ? finalizeOpener : undefined} />
      <AlertDialog open={blocker.state === 'blocked'} onOpenChange={(open) => { if (!open) blocker.reset?.() }}>
        <AlertDialogContent role="alertdialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{t(busy ? 'fridayDuty.waitTitle' : 'fridayDuty.discardTitle')}</AlertDialogTitle>
            <AlertDialogDescription>{t(busy ? 'fridayDuty.waitHelp' : 'fridayDuty.discardHelp')}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className={rosterButtonClass} onClick={() => blocker.reset?.()}>{t('fridayDuty.keepEditing')}</AlertDialogCancel>
            {!busy && <AlertDialogAction className={cn(rosterButtonClass, 'bg-destructive text-destructive-foreground hover:bg-destructive hover:underline')}
              onClick={() => {
                onDiscardCopy()
                blocker.proceed?.()
              }}>{t('fridayDuty.discard')}</AlertDialogAction>}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
