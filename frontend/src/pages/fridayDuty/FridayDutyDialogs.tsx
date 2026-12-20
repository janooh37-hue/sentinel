import { lazy, Suspense, useEffect, useId, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { CalendarClock, ChevronLeft, ChevronRight, Download, FileCheck2, UsersRound } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { DialogRoot } from '@/components/ui/dialog'
import type { DownloadedFile } from '@/lib/api'
import {
  fridayAccessLost, fridayDutyApi, fridayHistoryKey,
  type FridayAccess, type FridayEdit, type FridaySummary, type FridayWeek, type FridayWrite,
} from '@/lib/fridayDutyApi'
import { useFridayOverview } from '@/lib/fridayOverview'
import { saveOrShareBlob } from '@/lib/pwaFileTransfer'
import { duplicateRoster, duplicateTarget, FIRST_FRIDAY, isRosterFriday, monthSpan } from './fridayRosterModel'
import { RosterDialogBody, RosterError, rosterButtonClass, rosterFieldClass } from './FridayRosterScaffold'
import { useRosterFormats } from './useRosterFormats'

const DocPdfCanvas = lazy(() => import('@/pages/application/DocPdfCanvas'))
type DialogProps = { onClose: () => void; returnFocusRef: React.RefObject<HTMLElement | null> }
type SelectWeek = (day: string, revision?: number) => void
export type FridayCopy = { week: FridayWeek; edits: FridayEdit[] }

export function FridayGuideDialog({ onClose, returnFocusRef }: DialogProps) {
  const { t } = useTranslation()
  return (
    <DialogRoot open onOpenChange={(open) => { if (!open) onClose() }}>
      <RosterDialogBody title={t('fridayDuty.guide.title')} description={t('fridayDuty.guide.rotation')} returnFocusRef={returnFocusRef}>
        <ol className="divide-y">
          {([
            ['setup', UsersRound],
            ['review', CalendarClock],
            ['issue', FileCheck2],
          ] as const).map(([step, Icon]) => (
            <li key={step} className="flex gap-3 py-4 first:pt-0 last:pb-0">
              <Icon aria-hidden className="mt-0.5 size-5 shrink-0 text-primary-on-soft" />
              <div>
                <h3 className="font-semibold">{t(`fridayDuty.guide.${step}`)}</h3>
                <p className="mt-1 text-sm leading-relaxed">{t(`fridayDuty.guide.${step}Body`)}</p>
              </div>
            </li>
          ))}
        </ol>
      </RosterDialogBody>
    </DialogRoot>
  )
}

function FridayWeekList({ weeks, selected, archive, onSelect }: {
  weeks: FridaySummary[]
  selected: string
  archive?: boolean
  onSelect: SelectWeek
}) {
  const { t } = useTranslation()
  const { date, number } = useRosterFormats()
  return (
    <ul className="divide-y rounded-md border">
      {weeks.map((item) => (
        <li key={`${item.day}:${item.state}:${item.revision}`}>
          <button type="button" className="grid min-h-11 w-full gap-1 px-3 py-2.5 text-start hover:bg-surface-tinted sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center sm:gap-4"
            aria-current={!archive && item.day === selected ? 'date' : undefined}
            onClick={() => onSelect(item.day, archive && item.state === 'final' ? item.revision : undefined)}>
            <span className="min-w-0">
              <time className="block font-semibold" dateTime={item.day}>{date.format(new Date(item.day))}</time>
              <span className="text-sm text-muted-foreground">
                {t('fridayDuty.group', { group: item.group })}{' · '}{t(item.holiday ? 'fridayDuty.holidayShort' : `fridayDuty.state.${item.state}`)}
                {item.state !== 'proposal' && ` · ${t('fridayDuty.revision', { revision: number.format(item.revision) })}`}
              </span>
            </span>
            {!item.holiday && <span className="text-sm tabular-nums text-muted-foreground">
              {t('fridayDuty.countWork', { total: number.format(item.working) })}{' · '}
              {t('fridayDuty.countAnnual', { total: number.format(item.annual) })}
            </span>}
          </button>
        </li>
      ))}
    </ul>
  )
}

export function FridayCalendarDialog({ day, onSelect, onClose, returnFocusRef, access }: DialogProps & { day: string; access: FridayAccess; onSelect: SelectWeek }) {
  const { t } = useTranslation()
  const { month } = useRosterFormats()
  const [offset, setOffset] = useState(0)
  const { start, end } = monthSpan(day, offset)
  const overview = useFridayOverview(true, start, end)
  const weeks = overview.data?.weeks.filter((week) => (access === 'manage' || week.state === 'final') && week.day >= FIRST_FRIDAY && week.day >= start && week.day <= end)
    .sort((a, b) => a.day.localeCompare(b.day))
  return (
    <DialogRoot open onOpenChange={(open) => { if (!open) onClose() }}>
      <RosterDialogBody title={t('fridayDuty.calendar')} description={t('fridayDuty.calendarHelp')} returnFocusRef={returnFocusRef}>
        <div className="grid gap-3">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <Button variant="outline" size="icon" className="max-sm:size-11" disabled={start.slice(0, 7) <= FIRST_FRIDAY.slice(0, 7)}
              aria-label={t('fridayDuty.previousMonth')} onClick={() => setOffset(offset - 1)}>
              <ChevronLeft className="size-4 rtl:rotate-180" aria-hidden />
            </Button>
            <h3 className="text-sm font-semibold" aria-live="polite">{month.format(new Date(start))}</h3>
            <Button variant="outline" size="icon" className="max-sm:size-11" aria-label={t('fridayDuty.nextMonth')} onClick={() => setOffset(offset + 1)}>
              <ChevronRight className="size-4 rtl:rotate-180" aria-hidden />
            </Button>
          </div>
          {overview.error ? <RosterError error={overview.error} onRetry={() => void overview.refetch()} /> : overview.isPending ? (
            <p role="status" className="text-sm text-muted-foreground">{t('common.loading')}</p>
          ) : weeks?.length ? <FridayWeekList weeks={weeks} selected={day} onSelect={(value) => { onClose(); onSelect(value) }} />
            : <p className="text-sm text-muted-foreground">{t(access === 'manage' ? 'fridayDuty.noWeeks' : 'fridayDuty.noIssuedWeeks')}</p>}
        </div>
      </RosterDialogBody>
    </DialogRoot>
  )
}

export function FridayArchiveDialog({ day, onSelect, onClose, returnFocusRef, access }: DialogProps & { day: string; access: FridayAccess; onSelect: SelectWeek }) {
  const { t } = useTranslation()
  const history = useQuery({ queryKey: fridayHistoryKey(access), queryFn: ({ signal }) => fridayDutyApi.history(signal) })
  const weeks = history.data?.filter((item) => access === 'manage' || item.state === 'final')
  return (
    <DialogRoot open onOpenChange={(open) => { if (!open) onClose() }}>
      <RosterDialogBody title={t('fridayDuty.archive')} description={t('fridayDuty.archiveHelp')} returnFocusRef={returnFocusRef}>
        {history.error ? <RosterError error={history.error} onRetry={() => void history.refetch()} /> : history.isPending ? (
          <p role="status" className="text-sm text-muted-foreground">{t('common.loading')}</p>
        ) : weeks?.length ? <FridayWeekList weeks={weeks} archive selected={day} onSelect={(day, revision) => { onClose(); onSelect(day, revision) }} />
          : <p className="text-sm text-muted-foreground">{t(access === 'manage' ? 'fridayDuty.noHistory' : 'fridayDuty.noIssuedHistory')}</p>}
      </RosterDialogBody>
    </DialogRoot>
  )
}

export function FridayDuplicateDialog({ source, onCopy, onClose, returnFocusRef }: DialogProps & {
  source: FridayWeek; onCopy: (copy: FridayCopy) => void
}) {
  const { t } = useTranslation()
  const [day, setDay] = useState(() => duplicateTarget(source.day))
  const [withOverrides, setWithOverrides] = useState(false)
  const valid = isRosterFriday(day) && day !== source.day
  const copy = useMutation({
    mutationFn: () => fridayDutyApi.week({ day }),
    onSuccess: (week) => {
      if (week.editable && !week.holiday && week.state !== 'final') {
        onCopy({ week, edits: duplicateRoster(source, week, withOverrides) })
      }
    },
  })
  const unavailable = !!copy.data && (!copy.data.editable || copy.data.holiday || copy.data.state === 'final')
  return (
    <DialogRoot open onOpenChange={(open) => { if (!open && !copy.isPending) onClose() }}>
      <RosterDialogBody title={t('fridayDuty.duplicate')} description={t('fridayDuty.duplicateHelp')} returnFocusRef={returnFocusRef}
        footer={<><Button variant="outline" disabled={copy.isPending} onClick={onClose}>{t('common.cancel')}</Button>
          <Button disabled={!valid || copy.isPending} onClick={() => copy.mutate()}>{t('fridayDuty.reviewCopy')}</Button></>}
      >
        <div className="grid gap-4" aria-busy={copy.isPending}>
          <label className="grid gap-1 text-sm font-medium">
            {t('fridayDuty.destinationFriday')}
            <input className={rosterFieldClass} dir="ltr" type="date" min={FIRST_FRIDAY} value={day} disabled={copy.isPending}
              onChange={(event) => { setDay(event.target.value); copy.reset() }} aria-invalid={!!day && !valid} />
          </label>
          {!!day && !valid && <p role="alert" className="text-sm text-destructive-text">{t('fridayDuty.otherFriday')}</p>}
          <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm">
            <input type="checkbox" className="size-4 shrink-0 accent-primary" checked={withOverrides} disabled={copy.isPending}
              onChange={(event) => setWithOverrides(event.target.checked)} />
            {t('fridayDuty.copyOverrides')}
          </label>
          {unavailable && <p role="alert" className="text-sm text-destructive-text">{t('fridayDuty.copyUnavailable')}</p>}
          {copy.error && <RosterError error={copy.error} />}
        </div>
      </RosterDialogBody>
    </DialogRoot>
  )
}

type PreviewRequest = { day: string; revision: number; draft?: FridayWrite }

export function FridayPaperDialog({ request, onClose, returnFocusRef }: DialogProps & { request: PreviewRequest }) {
  const { t } = useTranslation()
  const sourceId = useId()
  const [preview] = useState(request)
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<
    | { file: DownloadedFile; error?: never }
    | { error: unknown; file?: never }
    | null
  >(null)
  useEffect(() => {
    const controller = new AbortController()
    const promise = preview.draft
      ? fridayDutyApi.preview(preview.day, preview.draft, controller.signal)
      : fridayDutyApi.export('pdf', preview.day, preview.revision, controller.signal)
    void promise.then(
      (file) => { if (!controller.signal.aborted) setResult({ file }) },
      (error: unknown) => { if (!controller.signal.aborted) setResult({ error }) },
    )
    return () => controller.abort()
  }, [attempt, preview])
  const loading = <p role="status" className="text-sm text-muted-foreground">{t('fridayDuty.loadingPaper')}</p>
  return (
    <DialogRoot open onOpenChange={(open) => { if (!open) onClose() }}>
      <RosterDialogBody wide title={t('fridayDuty.preview')} description={t(preview.draft ? 'fridayDuty.previewDraftHelp' : 'fridayDuty.previewFinalHelp')} returnFocusRef={returnFocusRef}
        footer={result?.file && !preview.draft ? (
          <Button variant="outline" className={rosterButtonClass} onClick={() => saveOrShareBlob(result.file.blob, result.file.filename)}>
            <Download className="size-4 shrink-0" aria-hidden />{t('fridayDuty.downloadPdf')}
          </Button>
        ) : undefined}
      >
        {result?.file ? <Suspense fallback={loading}>
          <div className="min-h-[45dvh]" dir="ltr">
            <DocPdfCanvas pdfBlob={result.file.blob} sourceKey={`${sourceId}:${attempt}`} sizing="fit" bare />
          </div>
        </Suspense> : result ? <RosterError error={result.error} onRetry={fridayAccessLost(result.error) ? undefined : () => { setResult(null); setAttempt(attempt + 1) }} /> : loading}
      </RosterDialogBody>
    </DialogRoot>
  )
}
