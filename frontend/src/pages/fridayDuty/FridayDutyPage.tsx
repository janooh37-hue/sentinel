import { useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Archive, CalendarDays, ChevronLeft, ChevronRight, Download, Eye, FilePenLine } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link, useBeforeUnload, useBlocker, useNavigate, useSearchParams } from 'react-router-dom'

import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { ApiError } from '@/lib/api'
import { fridayDutyHref } from '@/lib/fridayDutyAccess'
import {
  fridayAccessLost, fridayDutyApi, fridayWeekKey,
  type FridayEdit, type FridayExport, type FridayWeek, type FridayWeekSelection, type FridayWrite,
} from '@/lib/fridayDutyApi'
import { saveOrShareBlob } from '@/lib/pwaFileTransfer'
import { cn } from '@/lib/utils'
import {
  FridayArchiveDialog, FridayCalendarDialog, FridayDuplicateDialog, FridayPaperDialog, type FridayCopy,
} from './FridayDutyDialogs'
import { FridayGroupsDialog } from './FridayGroupsDialog'
import {
  applyRosterEdits, canSetWorking, FIRST_FRIDAY, FRIDAY_HOURS, isRosterFriday, sameRosterEdits, shiftRosterDay,
} from './fridayRosterModel'
import { RosterError, rosterButtonClass } from './FridayRosterScaffold'
import { FridayRosterTable } from './FridayRosterTable'
import { useRosterFormats } from './useRosterFormats'

type DialogName = 'groups' | 'calendar' | 'archive' | 'duplicate' | 'paper'
type EditingWeek = { basis: FridayWeek; observedToken: string; edits: FridayEdit[] | null }

export function FridayDutyPage() {
  const { t } = useTranslation()
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const client = useQueryClient()
  const [copy, setCopy] = useState<FridayCopy | null>(null)
  const requestedDay = params.get('day') ?? ''
  const day = isRosterFriday(requestedDay) ? requestedDay : undefined
  const requestedRevision = params.get('revision') ?? ''
  const revisionNumber = /^\d+$/.test(requestedRevision) ? Number(requestedRevision) : 0
  const revision = day && revisionNumber > 0 && Number.isSafeInteger(revisionNumber) ? revisionNumber : undefined
  const selection = { day, revision }
  const queryKey = fridayWeekKey(selection)
  const week = useQuery({
    queryKey,
    queryFn: ({ signal }) => fridayDutyApi.week(selection, signal),
    staleTime: 0,
  })

  function openWeek(nextDay: string, nextRevision?: number) {
    if (day === nextDay && revision === nextRevision) return
    navigate(nextRevision === undefined ? fridayDutyHref(nextDay) : `${fridayDutyHref(nextDay)}&revision=${nextRevision}`)
  }

  async function recordWeek(next: FridayWeek) {
    await client.cancelQueries({ queryKey: ['friday-duty', 'week'] })
    await client.invalidateQueries({ queryKey: ['friday-duty'], refetchType: 'none' })
    // Saving groups during a revision changes the proposal, not the issued week.
    if (next.state === 'proposal' && week.data?.state === 'final') return
    client.setQueryData(fridayWeekKey({ day: next.day }), next)
    if (day === undefined) client.setQueryData(queryKey, next)
    setCopy(null)
  }

  return (
    <div className="min-w-0 flex-1 overflow-auto overscroll-contain bg-background" data-ptr-scroller>
      <div className="mx-auto grid w-full max-w-[78rem] gap-4 px-3 py-4 sm:px-6 sm:py-5">
        <header className="min-w-0">
          <Link to="/services?group=leave" className={cn(buttonVariants({ variant: 'link' }), rosterButtonClass, 'px-0')}>
            <ChevronLeft className="size-4 shrink-0 rtl:rotate-180" aria-hidden />{t('application.serviceGroups.leave')}
          </Link>
          <h1 className="mt-1 text-2xl font-semibold text-foreground">{t('fridayDuty.title')}</h1>
          <p className="mt-1 text-sm text-muted-foreground">{t('fridayDuty.officeOnly')}{' · '}<bdi dir="ltr" className="tabular-nums">{FRIDAY_HOURS}</bdi></p>
        </header>
        {week.error && (!week.data || fridayAccessLost(week.error)) ? (
          <RosterError error={week.error} onRetry={() => void week.refetch()} />
        ) : week.data ? (
          <FridayWeekWorkspace key={`${day ?? 'upcoming'}:${revision ?? 'current'}`} week={week.data} selection={selection}
            seed={copy?.week.day === day && revision === undefined ? copy : null}
            onOpenWeek={openWeek}
            onCopy={(value) => {
              client.setQueryData(fridayWeekKey({ day: value.week.day }), value.week)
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

function FridayWeekWorkspace({ week, selection, seed, onOpenWeek, onCopy, onDiscardCopy, onSaved, loadError, reload }: {
  week: FridayWeek
  selection: FridayWeekSelection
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
  const [editing, setEditing] = useState<EditingWeek | null>(() => seed && !sameRosterEdits(seed.week, seed.edits)
    ? { basis: seed.week, observedToken: seed.week.token, edits: seed.edits }
    : null)
  const [dialog, setDialog] = useState<DialogName | null>(null)
  const [confirmation, setConfirmation] = useState<'finalize' | 'reload' | null>(null)
  const [groupDirty, setGroupDirty] = useState(false)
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
  const blocker = useBlocker(dirty || groupDirty || busy)
  useBeforeUnload((event) => {
    if (dirty || groupDirty || busy) {
      event.preventDefault()
      event.returnValue = ''
    }
  })
  const error = save.error ?? revise.error ?? download.error ?? loadError
  const stale = (editing !== null && editing.observedToken !== week.token) || (error instanceof ApiError && error.code === 'FRIDAY_STALE')
  const editable = !stale && !week.holiday && week.editable && basis.editable && basis.state !== 'final' && selection.revision === undefined
  const rows = useMemo(() => applyRosterEdits(basis, edits), [basis, edits])
  let working = 0
  let available = 0
  let annual = 0
  let unavailable = 0
  let covers = 0
  let unassigned = 0
  for (const row of rows) {
    if (row.status === 'work') working++
    else if (row.status === 'off' && canSetWorking(row)) available++
    else if (row.status === 'annual') annual++
    else if (row.status === 'unassigned') unassigned++
    else unavailable++
    if (row.cover) covers++
  }
  const canPreview = basis.state === 'final' || (editable && working > 0)
  const day = basis.day
  const savedAt = basis.saved_at && new Date(basis.saved_at.endsWith('Z') || /[+-]\d\d:\d\d$/.test(basis.saved_at) ? basis.saved_at : `${basis.saved_at}Z`)

  function showDialog(name: DialogName, event: React.MouseEvent<HTMLButtonElement>) {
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
      <section aria-labelledby="friday-week-heading" className="grid min-w-0 gap-3 rounded-lg border bg-surface p-3 sm:gap-4 sm:p-5">
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-6 gap-y-3">
          <div className="min-w-0 space-y-1 wrap-anywhere">
            <h2 ref={heading} id="friday-week-heading" tabIndex={-1} className="text-xl font-semibold">
              <time dateTime={day}>{date.format(new Date(day))}</time>
            </h2>
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm text-muted-foreground">
              <span className="font-semibold text-primary-text">{t('fridayDuty.group', { group: basis.group })}</span>
              <span>{t(`fridayDuty.state.${basis.state}`)}</span>
              {basis.state !== 'proposal' || basis.revision > 1 ? <span>{t('fridayDuty.revision', { revision: number.format(basis.revision) })}</span> : null}
              {savedAt && !Number.isNaN(savedAt.getTime()) && <time dateTime={savedAt.toISOString()}>{stamp.format(savedAt)}</time>}
              {basis.saved_by && <bdi>{basis.saved_by}</bdi>}
            </div>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <Button variant="outline" size="icon" className="max-sm:size-11" disabled={busy || day <= FIRST_FRIDAY}
              aria-label={t('fridayDuty.previousFriday')} onClick={() => onOpenWeek(shiftRosterDay(day, -7))}>
              <ChevronLeft aria-hidden className="size-4 rtl:rotate-180" />
            </Button>
            <Button variant="outline" size="icon" className="max-sm:size-11" disabled={busy}
              aria-label={t('fridayDuty.nextFriday')} onClick={() => onOpenWeek(shiftRosterDay(day, 7))}>
              <ChevronRight aria-hidden className="size-4 rtl:rotate-180" />
            </Button>
            <Button variant="ghost" className={rosterButtonClass} disabled={busy} onClick={(event) => showDialog('calendar', event)}>
              <CalendarDays aria-hidden className="size-4 shrink-0" />{t('fridayDuty.calendar')}
            </Button>
            <Button variant="ghost" className={rosterButtonClass} disabled={busy} onClick={(event) => showDialog('archive', event)}>
              <Archive aria-hidden className="size-4 shrink-0" />{t('fridayDuty.archive')}
            </Button>
          </div>
        </div>
        {week.holiday ? <p role="status" className="border-t pt-3 text-sm font-medium">{t('fridayDuty.holiday')}</p> : (
          <div className="flex flex-wrap gap-x-5 gap-y-2 border-t pt-3 text-sm tabular-nums">
            <span className="font-semibold text-primary-text">{t('fridayDuty.countWork', { total: number.format(working) })}</span>
            <span>{t('fridayDuty.countAvailable', { total: number.format(available) })}</span>
            <span>{t('fridayDuty.countAnnual', { total: number.format(annual) })}</span>
            <span>{t('fridayDuty.countUnavailable', { total: number.format(unavailable) })}</span>
            {covers > 0 && <span>{t('fridayDuty.countCover', { total: number.format(covers) })}</span>}
            {unassigned > 0 && <span>{t('fridayDuty.countUnassigned', { total: number.format(unassigned) })}</span>}
          </div>
        )}
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {editable && <>
            <Button ref={finalizeOpener} className={rosterButtonClass} disabled={!working || busy} onClick={() => setConfirmation('finalize')}>
              {t('fridayDuty.finalize')}
            </Button>
            <Button variant="outline" className={rosterButtonClass} disabled={busy || (basis.state === 'draft' && !dirty)} onClick={() => save.mutate(false)}>
              {t('fridayDuty.saveDraft')}
            </Button>
          </>}
          {basis.state === 'final' && week.editable && selection.revision === undefined && <Button className={rosterButtonClass} disabled={busy || stale} onClick={() => revise.mutate()}>
            <FilePenLine aria-hidden className="size-4 shrink-0" />{t('fridayDuty.revise')}
          </Button>}
          {selection.revision !== undefined && <Button className={rosterButtonClass} disabled={busy} onClick={() => onOpenWeek(week.day)}>{t('fridayDuty.openCurrent')}</Button>}
          {canPreview && <Button variant="outline" className={rosterButtonClass} disabled={busy} onClick={(event) => showDialog('paper', event)}>
            <Eye aria-hidden className="size-4 shrink-0" />{t('fridayDuty.preview')}
          </Button>}
          {editable && <Button variant="ghost" className={rosterButtonClass} disabled={dirty || busy} onClick={(event) => showDialog('groups', event)}>
            {t('fridayDuty.groupsTitle')}
          </Button>}
          {basis.state === 'final' && <>
            {(['xlsx', 'pdf'] as const).map((kind) => <Button key={kind} variant="ghost" className={rosterButtonClass} disabled={busy} onClick={() => download.mutate(kind)}>
              <Download aria-hidden className="size-4 shrink-0" />{t(kind === 'xlsx' ? 'fridayDuty.downloadExcel' : 'fridayDuty.downloadPdf')}
            </Button>)}
            <Button variant="ghost" className={rosterButtonClass} disabled={busy} onClick={(event) => showDialog('duplicate', event)}>{t('fridayDuty.duplicate')}</Button>
          </>}
        </div>
        {editable && (dirty || !working || unassigned > 0) && <p className="text-sm text-muted-foreground">
          {dirty ? t('fridayDuty.unsaved') : !working ? t('fridayDuty.noWorkersYet') : t('fridayDuty.unassignedHelp')}
        </p>}
        {!week.editable && basis.state !== 'final' && !week.holiday && <p className="text-sm text-muted-foreground">{t('fridayDuty.errors.closed')}</p>}
        {notice && <p role="status" className="text-sm text-primary-text">{t(notice)}</p>}
      </section>
      {error ? <RosterError error={error} onRetry={stale || error === loadError ? () => { if (dirty) setConfirmation('reload'); else refresh() } : undefined} />
        : stale ? <RosterError error={new ApiError(409, 'FRIDAY_STALE', '')} onRetry={() => { if (dirty) setConfirmation('reload'); else refresh() }} /> : null}
      {!week.holiday && <FridayRosterTable week={basis} rows={rows} editable={editable && !busy}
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
      {dialog === 'groups' && <FridayGroupsDialog week={basis} onDirty={() => setGroupDirty(true)} returnFocusRef={dialogOpener}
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
          setNotice('fridayDuty.groupsSaved')
        }} />}
      {dialog === 'calendar' && <FridayCalendarDialog day={day} onClose={closeDialog} onSelect={onOpenWeek} returnFocusRef={dialogOpener} />}
      {dialog === 'archive' && <FridayArchiveDialog day={day} onClose={closeDialog} onSelect={onOpenWeek} returnFocusRef={dialogOpener} />}
      {dialog === 'duplicate' && <FridayDuplicateDialog source={basis} onClose={closeDialog} returnFocusRef={dialogOpener} onCopy={(value) => { closeDialog(); onCopy(value) }} />}
      {dialog === 'paper' && <FridayPaperDialog request={{ day, revision: basis.revision, draft: basis.state === 'final' ? undefined : payload(false) }}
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
