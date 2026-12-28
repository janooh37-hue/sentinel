import { useEffect, useMemo, type RefObject } from 'react'
import { Ban, Check, Clock, CornerDownRight, FileText, Plus, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { unitLabel } from '@/lib/dutyUnits'
import { Link } from 'react-router-dom'

import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { Sheet, SheetClose, SheetContent, SheetTitle } from '@/components/ui/sheet'
import { Skeleton } from '@/components/ui/skeleton'
import type { DutyCover, DutyCoverEvent } from '@/lib/dutyCover'
import { pickEmployeeName } from '@/lib/employeeName'
import { parseUtcMs } from '@/lib/time'
import { cn } from '@/lib/utils'
import { inclusiveLastDayMs, isDubaiMidnight } from './dutyCoverDates'
import {
  allowedCoverActions,
  coverStatusOf,
  coverTabOf,
  formatDateTimeText,
  manageDateFormatters,
  pickCoverCrewName,
  type ManageDateFormatters,
} from './dutyCoverList'
import type { DutyCoverAction } from './DutyCoverLifecycleDialog'
import { useDutyCoverEvents } from './dutyCoverQueries'
import { DutyCoverStatusMark } from './DutyCoverStatusMark'

interface DutyCoverDetailSheetProps {
  cover: DutyCover | null
  now: number
  canManage: boolean
  canOpenLetter: boolean
  canIssueLetter: boolean
  returnFocusRef: RefObject<HTMLElement | null>
  headingRef?: RefObject<HTMLHeadingElement | null>
  resolveCloseFocus?: () => HTMLElement | null
  onClose: () => void
  onUnavailable: () => void
  onAction: (action: DutyCoverAction, trigger: HTMLElement | null) => void
  onShowLetter: (letterRef: string) => void
}

const EVENT_TITLE_KEY: Record<DutyCoverEvent['kind'], string> = {
  created: 'dutyLocations.cover.manage.eventCreated',
  extended: 'dutyLocations.cover.manage.eventExtended',
  returned: 'dutyLocations.cover.manage.eventReturned',
  cancelled: 'dutyLocations.cover.manage.eventCancelled',
  finished: 'dutyLocations.cover.manage.eventFinished',
}

/** Unit first, then post, then department, so mixed-script names wrap at their own line. */
function SheetLocation({ department, unit, post }: {
  department: string | null
  unit: string | null
  post: string | null
}): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <div className="mt-1 space-y-0.5 break-words">
      <p className="text-sm font-semibold text-foreground">{unit ? <bdi>{unitLabel(unit, t)}</bdi> : t('dutyLocations.unassigned')}</p>
      {post && <p className="text-xs text-muted-foreground"><bdi>{post}</bdi></p>}
      {department && <p className="text-xs text-muted-foreground"><bdi>{department}</bdi></p>}
    </div>
  )
}

function EventGlyph({ kind }: { kind: DutyCoverEvent['kind'] }): React.JSX.Element {
  const cls = 'size-4 shrink-0 text-primary-text'
  switch (kind) {
    case 'created':
      return <Plus className={cls} strokeWidth={2} aria-hidden />
    case 'extended':
      return <Clock className={cls} strokeWidth={1.8} aria-hidden />
    case 'returned':
      return <CornerDownRight className={cn(cls, 'rtl:-scale-x-100')} strokeWidth={1.8} aria-hidden />
    case 'cancelled':
      return <Ban className={cls} strokeWidth={1.8} aria-hidden />
    case 'finished':
      return <Check className={cls} strokeWidth={2} aria-hidden />
  }
}

const TOKEN_DATE = '__TDC_DATE__'
const TOKEN_TIME = '__TDC_TIME__'
const TOKEN_ACTOR = '__TDC_ACTOR__'

function ExactDateTime({ instantMs, formatters }: {
  instantMs: number
  formatters: ManageDateFormatters
}): React.JSX.Element {
  const { t } = useTranslation()
  const dateText = formatters.full.format(instantMs)
  const timeText = formatters.time.format(instantMs)
  const pattern = t('dutyLocations.cover.manage.at', { date: TOKEN_DATE, time: TOKEN_TIME })
  const parts = pattern.split(new RegExp(`(${TOKEN_DATE}|${TOKEN_TIME})`))
  return (
    <time dateTime={new Date(instantMs).toISOString()} className="tabular-nums">
      {parts.map((part, idx) => {
        if (part === TOKEN_DATE) {
          return <span key={idx} className="whitespace-nowrap">{dateText}</span>
        }
        if (part === TOKEN_TIME) {
          return <bdi key={idx} dir="ltr" className="whitespace-nowrap font-mono">{timeText}</bdi>
        }
        return <span key={idx}>{part}</span>
      })}
    </time>
  )
}

export function DutyCoverDetailSheet({
  cover,
  now,
  canManage,
  canOpenLetter,
  canIssueLetter,
  returnFocusRef,
  headingRef,
  resolveCloseFocus,
  onClose,
  onUnavailable,
  onAction,
  onShowLetter,
}: DutyCoverDetailSheetProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const formatters = useMemo(() => manageDateFormatters(i18n.language), [i18n.language])
  const { query: eventsQuery, events, unavailable } = useDutyCoverEvents(cover?.id ?? null)

  useEffect(() => {
    if (cover && unavailable) onUnavailable()
  }, [cover, onUnavailable, unavailable])

  if (!cover || unavailable) {
    return <Sheet open={false} onOpenChange={() => undefined}><span /></Sheet>
  }

  const name = pickEmployeeName(cover, i18n.language)
  const crewName = pickCoverCrewName(cover, i18n.language)
  const tab = coverTabOf(cover, now)
  const status = coverStatusOf(cover, now)
  const actions = allowedCoverActions(cover, now, { canManage, canOpenLetter, canIssueLetter })
  const canChange = actions.includes('extend')
  const canIssue = actions.includes('issue')
  const showLetterSection = canOpenLetter || canIssue

  const cancelledEvent = events.findLast((ev) => ev.kind === 'cancelled')
  const returnedEvent = events.findLast((ev) => ev.kind === 'returned')
  const finishedEvent = events.findLast((ev) => ev.kind === 'finished')

  function actorCaption(event: DutyCoverEvent | undefined): React.ReactNode {
    if (!event) return null
    if (event.kind === 'finished') return t('dutyLocations.cover.manage.automatic')
    if (!event.actor_name) return t('dutyLocations.cover.manage.unknown')
    const pattern = t('dutyLocations.cover.manage.by', { actor: TOKEN_ACTOR })
    const parts = pattern.split(TOKEN_ACTOR)
    return (
      <>
        {parts[0]}
        <bdi>{event.actor_name}</bdi>
        {parts[1]}
      </>
    )
  }

  const periodFacts: Array<{ key: string; label: string; value: React.ReactNode; caption?: React.ReactNode }> = []
  if (cover.outcome === 'cancelled') {
    periodFacts.push(
      {
        key: 'scheduledStart',
        label: t('dutyLocations.cover.manage.scheduledStart'),
        value: <ExactDateTime instantMs={parseUtcMs(cover.starts_at)} formatters={formatters} />,
      },
      {
        key: 'scheduledEnd',
        label: t('dutyLocations.cover.manage.scheduledEnd'),
        value: <ExactDateTime instantMs={parseUtcMs(cover.ends_at)} formatters={formatters} />,
      },
      {
        key: 'cancelledAt',
        label: t('dutyLocations.cover.manage.cancelledAt'),
        value: <ExactDateTime instantMs={parseUtcMs(cover.ended_at ?? cover.ends_at)} formatters={formatters} />,
        caption: actorCaption(cancelledEvent),
      },
    )
  } else if (cover.outcome === 'returned') {
    if (returnedEvent?.old_ends_at) {
      periodFacts.push({
        key: 'scheduledEnd',
        label: t('dutyLocations.cover.manage.scheduledEnd'),
        value: <ExactDateTime instantMs={parseUtcMs(returnedEvent.old_ends_at)} formatters={formatters} />,
      })
    }
    periodFacts.push({
      key: 'actualEnd',
      label: t('dutyLocations.cover.manage.actualEnd'),
      value: <ExactDateTime instantMs={parseUtcMs(cover.ended_at ?? cover.ends_at)} formatters={formatters} />,
    })
  } else if (cover.outcome === 'finished') {
    periodFacts.push(
      {
        key: 'start',
        label: t('dutyLocations.cover.manage.start'),
        value: <ExactDateTime instantMs={parseUtcMs(cover.starts_at)} formatters={formatters} />,
      },
      {
        key: 'finishedAt',
        label: t('dutyLocations.cover.manage.finishedAt'),
        value: <ExactDateTime instantMs={parseUtcMs(cover.ended_at ?? cover.ends_at)} formatters={formatters} />,
        caption: actorCaption(finishedEvent) ?? t('dutyLocations.cover.manage.automatic'),
      },
    )
  } else {
    if (cover.whole_days) {
      periodFacts.push(
        {
          key: 'firstDay',
          label: t('dutyLocations.cover.firstDay'),
          value: (
            <span className="whitespace-nowrap tabular-nums">
              {formatters.short.format(parseUtcMs(cover.starts_at))}
            </span>
          ),
        },
        {
          key: 'lastDay',
          label: t('dutyLocations.cover.lastDay'),
          value: (
            <span className="whitespace-nowrap tabular-nums">
              {formatters.short.format(inclusiveLastDayMs(cover.requested_end_at, true))}
            </span>
          ),
        },
      )
    }
    periodFacts.push(
      {
        key: 'starts',
        label: t('dutyLocations.cover.manage.starts'),
        value: <ExactDateTime instantMs={parseUtcMs(cover.starts_at)} formatters={formatters} />,
      },
      {
        key: 'ends',
        label: t('dutyLocations.cover.manage.ends'),
        value: <ExactDateTime instantMs={parseUtcMs(cover.ends_at)} formatters={formatters} />,
      },
    )
  }

  function extensionDetail(event: DutyCoverEvent): string | null {
    if (event.kind !== 'extended' || !event.old_ends_at) return null
    if (cover?.whole_days && isDubaiMidnight(event.old_ends_at) && isDubaiMidnight(event.new_ends_at)) {
      return t('dutyLocations.cover.manage.lastDayChange', {
        from: formatters.short.format(inclusiveLastDayMs(event.old_ends_at, true)),
        to: formatters.short.format(inclusiveLastDayMs(event.new_ends_at, true)),
      })
    }
    return t('dutyLocations.cover.manage.extensionRange', {
      from: formatDateTimeText(parseUtcMs(event.old_ends_at), formatters, t, false),
      to: formatDateTimeText(parseUtcMs(event.new_ends_at), formatters, t, false),
    })
  }

  return (
    <Sheet open onOpenChange={(open) => { if (!open) onClose() }}>
      <SheetContent
        returnFocusRef={returnFocusRef}
        onCloseAutoFocus={(event) => {
          const override = resolveCloseFocus?.()
          if (override?.isConnected) {
            event.preventDefault()
            override.focus()
          }
        }}
        aria-describedby={undefined}
        className="drawer-end start-auto end-0 w-full sm:w-[28rem] sm:max-w-[28rem]"
      >
        <header className="shrink-0 border-b border-hairline px-4 py-4 pt-[max(1rem,var(--safe-top))] sm:px-5">
          <div className="flex items-start justify-between gap-3">
            <SheetTitle asChild>
              <h2
                ref={headingRef}
                tabIndex={-1}
                className="min-w-0 break-words text-lg font-bold leading-snug text-primary-text focus:outline-none"
              >
                <bdi>{name}</bdi>
              </h2>
            </SheetTitle>
            <SheetClose
              aria-label={t('common.close')}
              className="-me-1.5 -mt-1.5 inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-surface-tinted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-9 sm:min-w-9"
            >
              <X className="size-4" strokeWidth={1.8} aria-hidden />
            </SheetClose>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <bdi dir="ltr" className="font-mono text-xs tabular-nums text-muted-foreground">
              {cover.employee_id}
            </bdi>
            <DutyCoverStatusMark status={status} />
          </div>
        </header>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 py-4 sm:px-5">
          <div className="grid grid-cols-2 gap-2.5 rounded-lg bg-surface-raised p-3">
            <div className="min-w-0">
              <h3 className="text-xs font-semibold text-muted-foreground">
                {t('dutyLocations.cover.manage.homeLocation')}
              </h3>
              <SheetLocation department={cover.home_department} unit={cover.home_unit} post={cover.home_post} />
            </div>
            <div className="min-w-0 border-s border-border ps-2.5">
              <h3 className="text-xs font-semibold text-muted-foreground">
                {t('dutyLocations.cover.temporaryLocation')}
              </h3>
              <SheetLocation department={cover.to_department} unit={cover.to_unit} post={cover.to_post} />
            </div>
          </div>

          <section className="border-t border-hairline pt-4">
            <h3 className="mb-2 text-sm font-semibold text-primary-text">
              {t('dutyLocations.cover.manage.period')}
            </h3>
            <dl className="grid grid-cols-2 gap-3 text-sm">
              {periodFacts.map((fact) => (
                <div key={fact.key} className="min-w-0">
                  <dt className="text-xs text-muted-foreground">{fact.label}</dt>
                  <dd className="mt-0.5 font-semibold text-foreground">{fact.value}</dd>
                  {fact.caption && (
                    <p className="mt-0.5 text-xs text-muted-foreground">{fact.caption}</p>
                  )}
                </div>
              ))}
            </dl>
            <p className="mt-2 text-xs text-muted-foreground">
              {t(cover.whole_days ? 'dutyLocations.cover.manage.whole' : 'dutyLocations.cover.manage.exact')}
            </p>
          </section>

          <section className="border-t border-hairline pt-4">
            <h3 className="mb-1.5 text-sm font-semibold text-primary-text">
              {t('dutyLocations.cover.mode')}
            </h3>
            <p className="text-sm text-foreground">
              {t(`dutyLocations.cover.${cover.mode}`)}
              {crewName && (
                <>
                  {' · '}
                  <bdi>{crewName}</bdi>
                </>
              )}
            </p>
          </section>

          {showLetterSection && (
            <section className="border-t border-hairline pt-4">
              <h3 className="mb-2 text-sm font-semibold text-primary-text">
                {t('dutyLocations.cover.manage.letter')}
              </h3>
              {cover.letter_book_id != null && canOpenLetter ? (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                    {cover.letter_ref && (
                      <bdi dir="ltr" className="font-mono text-sm font-medium tabular-nums text-foreground">
                        {cover.letter_ref}
                      </bdi>
                    )}
                    <Link
                      to={`/books/${cover.letter_book_id}`}
                      className={cn(
                        buttonVariants({ variant: 'secondary', size: 'sm' }),
                        'pointer-coarse:min-h-[44px]',
                      )}
                    >
                      <FileText className="size-4" strokeWidth={1.8} aria-hidden />
                      {t('dutyLocations.cover.openLetter')}
                    </Link>
                  </div>
                  {cover.letter_ref && (
                    <button
                      type="button"
                      onClick={() => onShowLetter(cover.letter_ref!)}
                      className="inline-flex min-h-9 items-center text-start text-sm font-semibold text-primary-text underline underline-offset-4 hover:text-primary-hover focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-[44px]"
                    >
                      {t('dutyLocations.cover.manage.showLetter')}
                    </button>
                  )}
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                  <span className="text-sm text-muted-foreground">
                    {t('dutyLocations.cover.manage.noLetter')}
                  </span>
                  {canIssue && (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      className="pointer-coarse:min-h-[44px]"
                      onClick={(event) => onAction('letter', event.currentTarget)}
                    >
                      {t('dutyLocations.cover.letter')}
                    </Button>
                  )}
                </div>
              )}
            </section>
          )}

          <section className="border-t border-hairline pt-4">
            <h3 className="mb-2.5 text-sm font-semibold text-primary-text">
              {t('dutyLocations.cover.manage.history')}
            </h3>
            {eventsQuery.isLoading ? (
              <div role="status" aria-label={t('common.loading')} className="space-y-3">
                <Skeleton className="h-10 w-full rounded-md" />
                <Skeleton className="h-10 w-4/5 rounded-md" />
              </div>
            ) : eventsQuery.isError ? (
              <div className="flex flex-wrap items-center gap-2">
                <p role="alert" className="text-sm text-destructive-text">
                  {t('dutyLocations.cover.manage.historyLoadError')}
                </p>
                <Button type="button" variant="outline" size="sm" onClick={() => void eventsQuery.refetch()}>
                  {t('common.retry')}
                </Button>
              </div>
            ) : (
              <ol className="space-y-0" role="list">
                {events.map((event, index) => {
                  const detail = extensionDetail(event)
                  const isLast = index === events.length - 1
                  return (
                    <li
                      key={`${event.kind}-${event.occurred_at}-${index}`}
                      className="relative grid grid-cols-[1.25rem_minmax(0,1fr)] gap-2.5 pb-3 pt-0.5 last:pb-0"
                    >
                      {!isLast && (
                        <span
                          aria-hidden
                          className="absolute bottom-0 start-[0.47rem] top-5 w-px bg-border-strong"
                        />
                      )}
                      <span className="mt-0.5 flex justify-center">
                        <EventGlyph kind={event.kind} />
                      </span>
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-foreground">
                          {t(EVENT_TITLE_KEY[event.kind])}
                        </p>
                        {detail && (
                          <p className="mt-0.5 text-xs text-muted-foreground">{detail}</p>
                        )}
                        <p className="mt-0.5 flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
                          <span>{actorCaption(event)}</span>
                          <span aria-hidden>·</span>
                          <ExactDateTime instantMs={parseUtcMs(event.occurred_at)} formatters={formatters} />
                        </p>
                      </div>
                    </li>
                  )
                })}
              </ol>
            )}
          </section>
        </div>

        {canChange && (
          <footer className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border bg-surface-raised px-4 py-3 pb-[max(0.75rem,var(--safe-bottom))] sm:px-5">
            <Button
              type="button"
              variant="secondary"
              className="pointer-coarse:min-h-[44px]"
              onClick={(event) => onAction('extend', event.currentTarget)}
            >
              {t('dutyLocations.cover.extend')}
            </Button>
            <Button
              type="button"
              variant="secondary"
              className="text-destructive-text hover:bg-accent-soft pointer-coarse:min-h-[44px] sm:ms-auto"
              onClick={(event) => onAction(tab === 'upcoming' ? 'cancel' : 'return', event.currentTarget)}
            >
              {t(tab === 'upcoming' ? 'dutyLocations.cover.cancel' : 'dutyLocations.cover.return')}
            </Button>
          </footer>
        )}
      </SheetContent>
    </Sheet>
  )
}
