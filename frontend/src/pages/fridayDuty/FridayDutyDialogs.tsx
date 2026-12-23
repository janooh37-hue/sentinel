import { lazy, Suspense, useEffect, useId, useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { CalendarClock, Check, ChevronLeft, ChevronRight, Download, FileCheck2, UsersRound } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { DialogRoot } from '@/components/ui/dialog'
import type { DownloadedFile } from '@/lib/api'
import {
  fridayAccessLost, fridayDutyApi,
  type FridayAccess, type FridayEdit, type FridaySummary, type FridayWeek, type FridayWrite,
} from '@/lib/fridayDutyApi'
import { useFridayOverview } from '@/lib/fridayOverview'
import { saveOrShareBlob } from '@/lib/pwaFileTransfer'
import { cn } from '@/lib/utils'
import { duplicateRoster, duplicateTarget, FIRST_FRIDAY, isRosterFriday, monthSpan, upcomingRosterDay } from './fridayRosterModel'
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

/** One status per Friday. Everything else is on the roster it opens. */
function FridayWeekList({ weeks, selected, onSelect }: {
  weeks: FridaySummary[]
  selected: string
  onSelect: SelectWeek
}) {
  const { t } = useTranslation()
  const { date } = useRosterFormats()
  const upcoming = upcomingRosterDay()
  return (
    <ul className="grid gap-1">
      {weeks.map((item) => {
        const done = item.state === 'final'
        const current = item.day === selected
        return (
          <li key={item.day}>
            <button type="button" aria-current={current ? 'date' : undefined}
              className={cn('flex min-h-12 w-full flex-wrap items-center justify-between gap-x-4 gap-y-0.5 rounded-md px-3 py-2 text-start',
                current ? 'bg-primary-soft text-primary-on-soft' : 'hover:bg-surface-tinted')}
              onClick={() => onSelect(item.day)}>
              <span className="flex flex-wrap items-baseline gap-x-2">
                <time className="font-semibold" dateTime={item.day}>{date.format(new Date(item.day))}</time>
                {item.day === upcoming && <span className="text-sm font-medium">{t('fridayDuty.thisFriday')}</span>}
              </span>
              <span className={cn('inline-flex items-center gap-1 text-sm', !current && (done ? 'text-success' : 'text-muted-foreground'))}>
                {done && !item.holiday && <Check aria-hidden className="size-4" />}
                {t(item.holiday ? 'fridayDuty.holidayShort' : item.recording && item.state !== 'draft' ? `fridayDuty.recordState.${item.state}` : `fridayDuty.pickState.${item.state}`)}
              </span>
            </button>
          </li>
        )
      })}
    </ul>
  )
}

export function FridayCalendarDialog({ day, onSelect, onClose, returnFocusRef, access }: DialogProps & { day: string; access: FridayAccess; onSelect: SelectWeek }) {
  const { t } = useTranslation()
  const { month } = useRosterFormats()
  const [offset, setOffset] = useState(0)
  const { start, end } = monthSpan(day, offset)
  const upcoming = upcomingRosterDay()
  const overview = useFridayOverview(true, start, end)
  const weeks = overview.data?.weeks.filter((week) => (access === 'manage' || week.state === 'final') && week.day >= FIRST_FRIDAY && week.day >= start && week.day <= end)
    .sort((a, b) => a.day.localeCompare(b.day))
  return (
    <DialogRoot open onOpenChange={(open) => { if (!open) onClose() }}>
      <RosterDialogBody title={t('fridayDuty.pickFriday')} description={t(access === 'manage' ? 'fridayDuty.calendarHelp' : 'fridayDuty.calendarViewHelp')} returnFocusRef={returnFocusRef}
        footer={upcoming < start || upcoming > end ? <Button variant="outline" onClick={() => { onClose(); onSelect(upcoming) }}>{t('fridayDuty.goThisFriday')}</Button> : undefined}>
        <div className="grid gap-3">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <Button variant="outline" size="icon" className="max-sm:size-11" disabled={start.slice(0, 7) <= FIRST_FRIDAY.slice(0, 7)}
              aria-label={t('fridayDuty.previousMonth')} onClick={() => setOffset(offset - 1)}>
              <ChevronLeft className="size-4 rtl:rotate-180" aria-hidden />
            </Button>
            <h3 className="font-semibold" aria-live="polite">{month.format(new Date(start))}</h3>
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

/** A finished Friday is recorded from its scans, never from another week's plan. */
function canCopyInto(week: FridayWeek): boolean {
  return week.editable && !week.holiday && !week.recording && week.state !== 'final'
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
      if (canCopyInto(week)) {
        onCopy({ week, edits: duplicateRoster(source, week, withOverrides) })
      }
    },
  })
  const unavailable = !!copy.data && !canCopyInto(copy.data)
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
