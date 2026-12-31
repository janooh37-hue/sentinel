/**
 * Signing run — one paper at a time over a snapshotted list of the caller's
 * pending signature items (oldest first, every page of the approvals API).
 * Decisions reuse ApprovalPreviewActions / useBookApprovalActions and advance
 * only after the server confirms. Nothing here is optimistic, and there is no
 * undo or sign-all: a signature is final.
 */
import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useLocation, useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, Check, CheckCheck, ChevronLeft, ChevronRight, CornerUpLeft, FilePenLine, FileText, Maximize2, X } from 'lucide-react'

import type { WordReopenTrigger } from '@/components/books/BookWordActions'
import { DocumentState } from '@/components/books/DocumentState'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Hint } from '@/components/ui/hint'
import { IconAction } from '@/components/ui/icon-action'
import { api, type ApprovalLogItem } from '@/lib/api'
import {
  APPROVALS_LOG_PATH,
  approvalItemKey,
  approvalRecordUrl,
  fetchPendingSignatureRun,
  previousReturnFor,
  type ApprovalContext,
} from '@/lib/approvals'
import { useAuth } from '@/lib/authContext'
import { pickEmployeeName } from '@/lib/employeeName'
import { purgePdfCaches } from '@/lib/pdfCachePurge'
import { scopedRoleOf } from '@/lib/scopedRole'
import { useIsMobile } from '@/lib/useIsMobile'
import { useShortcutAction } from '@/lib/useKeyboardShortcuts'
import { cn } from '@/lib/utils'
import { lostAccess } from '@/pages/employees/useScopedRead'
import {
  ApprovalPreviewActions,
  type ApprovalActionOutcome,
  type ApprovalPreviewActionsHandle,
} from './ApprovalPreviewActions'
import RecordPaperViewer from './RecordPaperViewer'
import { FullscreenViewer } from './record/FullscreenViewer'
import { paperLabels } from './recordPaperLabels'
import { relativeAgo } from './recordNextStep'
import { approvalItemPapers, defaultPaperKey, paperKey, type PaperKey } from './recordPapers'

type Outcome = ApprovalActionOutcome | 'unavailable'

const EMPTY_ITEMS: ApprovalLogItem[] = []

/** Where "Open full record" leads back to. */
const RUN_CONTEXT: ApprovalContext = { tab: 'received', kind: 'sign', status: 'pending', sort: 'oldest', page: 1 }

/** How a paper stands in this run, as drawn in the progress line and the list. */
type Mark = 'signed' | 'returned' | 'rejected' | 'unavailable' | 'skipped' | 'current' | 'waiting'

const SEGMENT: Record<Mark, string> = {
  signed: 'bg-success',
  returned: 'bg-warning',
  rejected: 'bg-accent',
  unavailable: 'bg-muted-foreground/40',
  skipped: 'bg-primary/30',
  current: 'bg-primary',
  waiting: 'bg-border',
}

const BADGE: Record<Mark, string> = {
  signed: 'bg-success text-background',
  returned: 'bg-warning text-background',
  rejected: 'bg-accent text-background',
  unavailable: 'bg-surface-tinted text-muted-foreground',
  skipped: 'border-2 border-dashed border-primary/40 text-muted-foreground',
  current: 'bg-primary text-primary-foreground',
  waiting: 'border border-border bg-surface text-foreground',
}

const MARK_LABEL: Record<Outcome, string> = {
  signed: 'books.approval.stateApproved',
  returned: 'books.approval.stateReturned',
  rejected: 'books.approval.stateRejected',
  forwarded: 'books.approval.runForwarded',
  unavailable: 'books.approval.runNoLonger',
}

function isUrgent(item: ApprovalLogItem): boolean {
  return item.priority === 'High'
}

/** The office's calendar day, wherever this device is. */
function formatReturnDate(iso: string, lang: string): string {
  return new Intl.DateTimeFormat(lang.startsWith('ar') ? 'ar' : 'en-GB', {
    // Arabic 'medium' is digits only, where day and month are easily confused.
    dateStyle: lang.startsWith('ar') ? 'long' : 'medium', timeZone: 'Asia/Dubai', numberingSystem: 'latn',
  }).format(new Date(iso))
}

/** Another account in this tab starts its own run: nothing decided or skipped carries over. */
export function SignRunPage(): React.JSX.Element {
  const { user } = useAuth()
  return <SignRun key={user?.id ?? 0} />
}

function SignRun(): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const location = useLocation()
  const queryClient = useQueryClient()
  const { user } = useAuth()
  const isScoped = scopedRoleOf(user) !== null
  const isMobile = useIsMobile()

  const snapshotQuery = useQuery<ApprovalLogItem[]>({
    queryKey: ['approval-run', user?.id ?? 0],
    queryFn: fetchPendingSignatureRun,
    // One snapshot per visit. Once it is here nothing may read it again, not even
    // "refresh everything": that would renumber the run or drop a typed reason.
    enabled: (query) => Boolean(user) && query.state.data === undefined,
    gcTime: 0,
  })
  const items = snapshotQuery.data ?? EMPTY_ITEMS

  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({})
  const [skipped, setSkipped] = useState<ReadonlySet<string>>(new Set())
  const [actionState, setActionState] = useState({ busy: false, formOpen: false })
  const [picked, setPicked] = useState<PaperKey | null>(null)
  const [pickedFor, setPickedFor] = useState<string | null>(null)
  const actionsRef = useRef<ApprovalPreviewActionsHandle>(null)
  const [wordTrigger, setWordTrigger] = useState<WordReopenTrigger | null>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const focusNextRef = useRef(false)
  const hereRef = useRef<HTMLButtonElement>(null)
  const [fullscreen, setFullscreen] = useState(false)
  const [cameBack, setCameBack] = useState(false)
  const [now] = useState(() => Date.now())

  const queue = items.filter((item) => {
    const key = approvalItemKey(item)
    return outcomes[key] === undefined && !skipped.has(key)
  })
  const current = queue[0]
  const currentKey = current ? approvalItemKey(current) : undefined
  const decided = Object.keys(outcomes).length
  const position = current ? items.indexOf(current) + 1 : 0
  // Everything before the current paper is decided or passed over, so the last one passed over is next to it.
  const previousKey = items.slice(0, current ? position - 1 : items.length)
    .map(approvalItemKey)
    .findLast((key) => skipped.has(key))

  function markOf(key: string): Mark {
    const outcome = outcomes[key]
    if (outcome) return outcome === 'forwarded' ? 'signed' : outcome
    return key === currentKey ? 'current' : skipped.has(key) ? 'skipped' : 'waiting'
  }

  const detailQuery = useQuery({
    queryKey: ['books', 'detail', current?.book_id, current?.version_id ?? null],
    queryFn: () => api.getBook(current!.book_id, current!.version_id ?? undefined),
    enabled: current != null,
    meta: { dropOnRefusal: true },
  })
  // The next paper is not read ahead: opening a record marks its delivery as read.
  const book = detailQuery.data
  const accessLost = current != null && lostAccess(detailQuery.error)
  const previousReturn = accessLost ? null : previousReturnFor(detailQuery.data, current?.version_id, user?.id)

  // Closed to this person now: forget what the list and the viewer kept about it.
  useEffect(() => {
    if (!accessLost || !currentKey) return
    queryClient.setQueryData<ApprovalLogItem[]>(['approval-run', user?.id ?? 0], (list) =>
      list?.map((item) => approvalItemKey(item) === currentKey
        ? { ...item, subject: null, ref_number: '', document_id: null, submitted_by_name: null, submitted_by_name_ar: null, submitted_at: null, priority: null }
        : item))
    purgePdfCaches()
  }, [accessLost, currentKey, queryClient, user?.id])

  // The pages on screen are the package that will be signed, so wait to learn which one it is.
  const detail = detailQuery.data
  const revision = detail?.included_papers_revision
  const version = detail?.versions?.find(({ id }) => id === current?.version_id)
  // A restored grant must reopen the authorized document, not trust the redacted snapshot.
  const paperItem = current && !accessLost && detail && version && (
    !current.ref_number || current.document_id !== version.document_id
  ) ? { ...current, ref_number: detail.ref_number, subject: detail.subject, document_id: version.document_id } : current
  const papers = paperItem && !accessLost && version && revision !== undefined
    ? approvalItemPapers(paperItem, { isScopedRole: isScoped, revision })
    : []
  // Signing waits for the pages themselves: a revision number alone says nothing was read.
  const [shownUrl, setShownUrl] = useState<string | null>(null)
  const pagesShown = papers.some((paper) => paper.url === shownUrl)
  if (pickedFor !== (currentKey ?? null)) {
    setPickedFor(currentKey ?? null)
    setPicked(null)
    setShownUrl(null)
    setFullscreen(false)
  }
  if (accessLost && shownUrl !== null) setShownUrl(null)
  const selectedKey =
    picked !== null && papers.some((paper) => paperKey(paper) === picked)
      ? picked
      : current
        ? defaultPaperKey({ approval_state: current.status }, papers)
        : null

  function handlePaperShown(url: string, shown: boolean): void {
    setShownUrl((now) => (shown ? url : now === url ? null : now))
    // The file may be refused because the record now is: the record itself says which.
    if (!shown) void detailQuery.refetch()
  }

  useEffect(() => {
    hereRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [currentKey])

  // After advancing, put focus on the new paper's heading once it is rendered.
  useEffect(() => {
    if (!focusNextRef.current) return
    focusNextRef.current = false
    headingRef.current?.focus()
  }, [currentKey])

  function handleInteraction(busy: boolean, formOpen: boolean): void {
    setActionState((prev) =>
      prev.busy === busy && prev.formOpen === formOpen ? prev : { busy, formOpen },
    )
  }

  function resolveCurrent(outcome: Outcome): void {
    if (!currentKey) return
    setOutcomes((prev) => (prev[currentKey] ? prev : { ...prev, [currentKey]: outcome }))
    setActionState({ busy: false, formOpen: false })
    setCameBack(false)
    focusNextRef.current = true
  }

  /** Asks first when typed text would be lost; waits while a decision is being sent. */
  function leaveBy(go: () => void): void {
    if (actionsRef.current) actionsRef.current.leave(go)
    else go()
  }

  /** Opens the paper at `index`. Undecided papers before it are passed over; those already passed over after it stay so. */
  function goTo(index: number): void {
    if (actionState.busy || actionState.formOpen) return
    leaveBy(() => {
      setSkipped((prev) => new Set(items.map(approvalItemKey).filter((key, i) =>
        i < index ? outcomes[key] === undefined : i > index && prev.has(key))))
      setCameBack(index < position - 1)
      setActionState({ busy: false, formOpen: false })
      focusNextRef.current = true
    })
  }

  function deferCurrent(): void {
    if (!currentKey) return
    setSkipped((prev) => new Set(prev).add(currentKey))
    setCameBack(false)
    setActionState({ busy: false, formOpen: false })
    focusNextRef.current = true
  }

  function skipCurrent(): void {
    if (!currentKey || actionState.busy || actionState.formOpen) return
    leaveBy(deferCurrent)
  }

  function goBack(): void {
    if (previousKey === undefined) return
    goTo(items.findIndex((item) => approvalItemKey(item) === previousKey))
  }

  useShortcutAction('signConfirm', () => {
    if (!current || actionState.busy || actionState.formOpen) return false
    return actionsRef.current?.openSign() ?? false
  })
  useShortcutAction('returnDecision', () => {
    if (!current || actionState.busy || actionState.formOpen) return false
    return actionsRef.current?.openReturn() ?? false
  })
  const goNextByKey = (): boolean => {
    if (!current || actionState.busy || actionState.formOpen) return false
    skipCurrent()
    return true
  }
  useShortcutAction('laterDecision', goNextByKey)
  useShortcutAction('recordNext', goNextByKey)
  useShortcutAction('recordPrev', () => {
    if (previousKey === undefined || actionState.busy || actionState.formOpen) return false
    goBack()
    return true
  })

  const stateFrom = (location.state as { from?: unknown } | null)?.from
  const returnTo =
    typeof stateFrom === 'string' && stateFrom.startsWith(APPROVALS_LOG_PATH)
      ? stateFrom
      : APPROVALS_LOG_PATH

  const stopHere = (): void => {
    // Replace so browser Back never reopens a finished or half-done run.
    leaveBy(() => { void navigate(returnTo, { replace: true }) })
  }

  useShortcutAction('escape', () => {
    if (actionState.busy || actionState.formOpen) return false
    stopHere()
  })
  const goThroughAgain = (): void => {
    setSkipped(new Set())
    setCameBack(false)
    setActionState({ busy: false, formOpen: false })
    focusNextRef.current = true
  }

  if (snapshotQuery.isPending) {
    return (
      <div className="flex h-full w-full items-center justify-center px-3 py-6">
        <DocumentState kind="loading" className="min-h-[240px]" />
      </div>
    )
  }

  if (snapshotQuery.isError) {
    return (
      <div className="flex h-full w-full flex-col overflow-y-auto px-3 pb-6 pt-3 sm:px-6 sm:pt-5">
        <div className="rounded-2xl border border-hairline bg-surface py-12">
          <EmptyState
            icon={CheckCheck}
            message={t('books.approvals.loadError')}
            actionLabel={t('common.retry')}
            onAction={() => void snapshotQuery.refetch()}
          />
        </div>
      </div>
    )
  }

  if (!current) {
    const counts = { signed: 0, returned: 0, rejected: 0, forwarded: 0, unavailable: 0 }
    for (const outcome of Object.values(outcomes)) counts[outcome] += 1
    const later = skipped.size
    const hasItems = items.length > 0
    const heading = !hasItems
      ? t('books.approval.runNothingWaiting')
      : later > 0
        ? t('books.approval.runEndOfList')
        : t('books.approval.runEndAllDone')
    const summary: Array<[string, number]> = [
      [t('books.approval.runCountSigned', { total: counts.signed }), counts.signed],
      [t('books.approval.runCountReturned', { total: counts.returned }), counts.returned],
      [t('books.approval.runCountLater', { total: later }), later],
    ]
    if (counts.rejected > 0) {
      summary.push([t('books.approval.runCountRejected', { total: counts.rejected }), counts.rejected])
    }
    if (counts.forwarded > 0) {
      summary.push([t('books.approval.runCountForwarded', { total: counts.forwarded }), counts.forwarded])
    }
    if (counts.unavailable > 0) {
      summary.push([t('books.approval.runCountUnavailable', { total: counts.unavailable }), counts.unavailable])
    }
    return (
      <div className="flex h-full w-full flex-col overflow-y-auto px-3 pb-6 pt-3 sm:px-6 sm:pt-5">
        <div className="m-auto w-full max-w-lg rounded-2xl border border-hairline bg-surface p-8 shadow-[0_14px_36px_-16px_rgba(13,40,69,.35)] text-center">
          <CheckCheck className="anim-check-settle mx-auto h-12 w-12 text-success motion-reduce:animate-none" aria-hidden />
          <h1
            ref={headingRef}
            tabIndex={-1}
            className="mt-3 rounded-sm text-2xl font-extrabold tracking-tight text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
          >
            {heading}
          </h1>
          {hasItems && (
            <p className="mt-1 flex flex-wrap justify-center gap-x-2 gap-y-1 text-sm text-muted-foreground tabular-nums">
              {summary.map(([label], index) => (
                <span key={label}>
                  {index > 0 && <span aria-hidden> · </span>}
                  {label}
                </span>
              ))}
            </p>
          )}
          <div className="mt-5 flex flex-wrap justify-center gap-2">
            {previousKey !== undefined && (
              <Button type="button" variant="secondary" onClick={goBack}>
                <ChevronLeft className="h-4 w-4 rtl:-scale-x-100" aria-hidden />
                {t('common.previous')}
              </Button>
            )}
            {later > 0 && (
              <Button type="button" variant="secondary" onClick={goThroughAgain}>
                {t('books.approval.runAgain')}
              </Button>
            )}
            <Button type="button" onClick={stopHere}>
              {t('books.approval.runBackToWorklist')}
            </Button>
          </div>
        </div>
      </div>
    )
  }

  const paperHeading = accessLost ? t('books.approval.runHiddenPaper') : paperItem?.subject || paperItem?.ref_number || ''
  const moving = actionState.busy || actionState.formOpen
  const sender = accessLost
    ? ''
    : pickEmployeeName({ name_en: current.submitted_by_name ?? '', name_ar: current.submitted_by_name_ar }, i18n.language)
  const rtl = i18n.dir() === 'rtl'
  const count = (
    <span className={cn('shrink-0 text-center font-bold tabular-nums text-foreground', isMobile ? 'text-[1.05em]' : 'min-w-12 px-1 text-[1em]')}>
      <span className="sr-only">{t('books.approval.runPaperOf', { current: position, total: items.length })}</span>
      <bdi dir="ltr" aria-hidden>{position}<span className="font-semibold text-muted-foreground">/{items.length}</span></bdi>
    </span>
  )
  const moveBtn = cn(
    'inline-flex h-12 items-center justify-center gap-1 rounded-xl text-[0.88em] font-semibold text-primary transition-colors hover:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 motion-reduce:transition-none',
    isMobile ? 'h-14 w-10 shrink-0' : 'px-2.5',
  )
  // Labels wait for room; their buttons keep their names either way.
  const wide = 'hidden min-[1280px]:inline'

  return (
    <section aria-label={t('books.approval.runTitle')} className="flex h-full w-full min-w-0 flex-col overflow-hidden bg-background">
      <header className="flex shrink-0 items-center gap-3 px-3 pb-2.5 pt-2.5 md:px-6 md:pb-3.5 md:pt-4">
        <IconAction
          aria-label={t('books.approval.runStop')}
          hint={t('books.approval.runStop')}
          shortcut="Esc"
          hintSide="bottom"
          onClick={stopHere}
          disabled={actionState.busy}
          className="h-11 w-11 rounded-full"
        >
          <ArrowLeft className="h-[18px] w-[18px] rtl:-scale-x-100" strokeWidth={2.2} aria-hidden />
        </IconAction>
        <div className="min-w-0 flex-1">
          <h1
            ref={headingRef}
            tabIndex={-1}
            dir="auto"
            className="w-fit max-w-full rounded-md text-start text-[1.15em] font-extrabold leading-tight tracking-tight text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:line-clamp-2 md:truncate md:text-[1.65em]"
          >
            {paperHeading}
          </h1>
          {!accessLost && (
            <p className="mt-0.5 flex min-w-0 items-center gap-x-2 truncate text-[0.8em] text-muted-foreground md:text-[0.88em]">
              {isUrgent(current) && (
                <span className="shrink-0 rounded-md bg-accent px-1.5 py-0.5 text-[0.85em] font-bold text-background">{t('books.approval.high')}</span>
              )}
              {sender && <bdi className="max-w-[70%] shrink-0 truncate font-semibold text-foreground">{sender}</bdi>}
              {current.submitted_at && <bdi className="min-w-0 truncate">{relativeAgo(current.submitted_at, now, i18n.language)}</bdi>}
              {paperItem?.subject && !isMobile && <bdi dir="ltr" className="shrink-0 font-mono text-[0.92em]">{paperItem.ref_number}</bdi>}
            </p>
          )}
        </div>
        {isMobile && (
          <div className="flex shrink-0 items-center gap-2">
            {papers.length > 0 && (
              <IconAction aria-label={t('books.record.expand')} onClick={() => setFullscreen(true)} className="h-11 w-11 rounded-full">
                <Maximize2 className="h-4 w-4" aria-hidden />
              </IconAction>
            )}
            {count}
          </div>
        )}
        {!isMobile && !accessLost && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={actionState.busy}
            onClick={() => leaveBy(() => { void navigate(approvalRecordUrl(current.book_id, current.version_id ?? null, RUN_CONTEXT)) })}
          >
            <FileText className="h-4 w-4" aria-hidden />
            {t('books.approvals.openRecord')}
          </Button>
        )}
      </header>

      <div
        className={cn('mx-3 mb-2 flex h-1.5 shrink-0 md:mx-6 md:mb-0', items.length > 40 ? 'gap-px' : 'gap-1')}
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={items.length}
        aria-valuenow={decided}
        aria-label={t('books.approval.runProgress')}
      >
        {items.map((item) => {
          const key = approvalItemKey(item)
          return (
            <span
              key={key}
              className={cn('flex-1 rounded-full transition-colors duration-300 motion-reduce:transition-none', SEGMENT[markOf(key)])}
            />
          )
        })}
      </div>

      <div className="flex min-h-0 flex-1">
        <nav aria-label={t('books.approval.runList')} className="hidden w-[17.5rem] shrink-0 flex-col gap-1 overflow-y-auto px-3 py-4 min-[1180px]:flex">
          {items.map((item, index) => {
            const key = approvalItemKey(item)
            const mark = markOf(key)
            const done = outcomes[key] !== undefined
            const here = key === currentKey
            const name = pickEmployeeName({ name_en: item.submitted_by_name ?? '', name_ar: item.submitted_by_name_ar }, i18n.language)
            return (
              <button
                key={key}
                ref={here ? hereRef : undefined}
                type="button"
                aria-current={here ? 'step' : undefined}
                disabled={done || (moving && !here)}
                onClick={() => { if (!here) goTo(index) }}
                className={cn(
                  'flex w-full shrink-0 items-center gap-3 rounded-xl px-2.5 py-2.5 text-start transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none',
                  here ? 'bg-surface shadow-[0_6px_20px_-10px_color-mix(in_srgb,var(--primary)_45%,transparent)]' : !done && 'hover:bg-surface-tinted',
                )}
              >
                <span className={cn('grid h-8 w-8 shrink-0 place-items-center rounded-full text-[0.8em] font-bold tabular-nums', BADGE[mark])} aria-hidden>
                  {mark === 'signed' ? <Check className="anim-check-settle h-4 w-4 motion-reduce:animate-none" strokeWidth={3} />
                    : mark === 'returned' ? <CornerUpLeft className="h-4 w-4" />
                      : mark === 'rejected' ? <X className="h-4 w-4" strokeWidth={2.6} />
                        : index + 1}
                </span>
                <span className="min-w-0 flex-1">
                  <span className={cn('line-clamp-2 text-[0.86em] leading-snug', here ? 'font-bold text-foreground' : done ? 'text-muted-foreground' : 'font-medium text-foreground')}>
                    <bdi>{item.subject || item.ref_number || t('books.approval.runHiddenPaper')}</bdi>
                  </span>
                  <span className="block truncate text-[0.76em] text-muted-foreground">
                    {done ? t(MARK_LABEL[outcomes[key]!]) : mark === 'skipped' ? t('books.approval.runSkipped') : <bdi>{name}</bdi>}
                  </span>
                </span>
                {isUrgent(item) && !done && <span className="h-2 w-2 shrink-0 rounded-full bg-accent" role="img" aria-label={t('books.approval.high')} />}
              </button>
            )
          })}
        </nav>

        <article aria-label={paperHeading} className="flex min-h-0 min-w-0 flex-1 flex-col">
          {previousReturn && (
            <section
              className="mx-3 mb-2 flex max-h-[25%] shrink-0 flex-wrap items-baseline gap-x-3 gap-y-0.5 overflow-y-auto rounded-xl bg-caution-soft px-3.5 py-2 text-[0.82em] text-foreground [overflow-wrap:anywhere] md:mx-auto md:mt-3 md:w-[calc(100%-2rem)] md:max-w-[58rem]"
              aria-label={t('books.approval.runReturnedBefore')}
            >
              <h2 className="font-bold">{t('books.approval.runReturnedBefore')}</h2>
              {previousReturn.note && (
                <p>
                  <span className="font-medium">{t('books.approval.runReturnReason')}:</span>{' '}
                  <bdi>{previousReturn.note}</bdi>
                </p>
              )}
              {previousReturn.decidedAt && (
                <p className="text-muted-foreground">
                  {t('books.approval.runReturnedOn', {
                    date: formatReturnDate(previousReturn.decidedAt, i18n.language),
                  })}
                </p>
              )}
            </section>
          )}

          <div
            key={currentKey}
            className={cn(
              'flex min-h-0 flex-1 flex-col animate-in fade-in-0 duration-300 ease-out motion-reduce:animate-none',
              // A page behind the full-screen viewer is not in the signer's view.
              fullscreen && '[&_[data-pdf-middle]]:hidden',
              // The next paper arrives from where reading goes, the previous one from where it came.
              (cameBack !== rtl) ? 'slide-in-from-left-10' : 'slide-in-from-right-10',
            )}
          >
            {accessLost ? null : detailQuery.isPending ? (
              <DocumentState kind="loading" className="m-auto min-h-[200px]" />
            ) : papers.length > 0 ? (
              <RecordPaperViewer
                papers={papers}
                selectedKey={selectedKey}
                onSelectKey={setPicked}
                mode="stage"
                onOpenFull={() => setFullscreen(true)}
                onPaperShown={handlePaperShown}
                unseen={!pagesShown}
              />
            ) : !book ? (
              // Not read, which is not the same as having no document. Retry is beside the decisions.
              <DocumentState kind="error" className="m-auto min-h-[200px]" />
            ) : (
              <DocumentState kind="empty" title={t('books.record.noDocument')} body="" className="m-auto min-h-[200px]" />
            )}
          </div>

          {/* Everything a signer reaches for, in one place and always in the same spot. */}
          <div
            role="group"
            aria-label={t('books.approval.runTitle')}
            className={cn(
              'flex shrink-0 flex-wrap items-center gap-1 border-hairline bg-surface',
              isMobile
                ? 'max-h-[60dvh] min-h-[72px] overflow-y-auto border-t px-1.5 py-2 shadow-[0_-8px_24px_-16px_rgba(13,40,69,.35)]'
                : 'mx-auto mb-4 mt-2 min-h-[66px] w-[calc(100%-2rem)] max-w-[58rem] rounded-2xl border p-2 shadow-[0_14px_36px_-16px_rgba(13,40,69,.35)]',
            )}
          >
            <Hint label={t('common.previous')} shortcut="K">
              <button type="button" aria-label={t('common.previous')} onClick={goBack} disabled={moving || previousKey === undefined} className={moveBtn}>
                <ChevronLeft className="h-5 w-5 rtl:-scale-x-100" strokeWidth={2.2} aria-hidden />
                {!isMobile && <span className={wide}>{t('common.previous')}</span>}
              </button>
            </Hint>
            {!isMobile && count}
            <span className={cn('inline-flex shrink-0', isMobile && 'order-3 ms-auto')}>
            <Hint label={t('books.approval.runSkip')} shortcut="J">
              <button type="button" aria-label={t('books.approval.runSkip')} onClick={skipCurrent} disabled={moving} className={moveBtn}>
                {!isMobile && <span>{t('books.approval.runSkip')}</span>}
                <ChevronRight className="h-5 w-5 rtl:-scale-x-100" strokeWidth={2.2} aria-hidden />
              </button>
            </Hint>
            </span>
            {!isMobile && wordTrigger && (
              <>
                <span className="mx-1 h-7 w-px bg-hairline" aria-hidden />
                <Hint label={`${t('books.word.edit')} · ${t('books.word.newVersionHint')}`}>
                  <button
                    type="button"
                    aria-label={t('books.word.edit')}
                    disabled={wordTrigger.disabled}
                    onClick={wordTrigger.onClick}
                    className={cn(moveBtn, 'gap-2 px-3')}
                  >
                    <FilePenLine className="h-[18px] w-[18px]" aria-hidden />
                    <span className={wide}>{t('books.word.edit')}</span>
                  </button>
                </Hint>
              </>
            )}
            <ApprovalPreviewActions
              key={currentKey}
              ref={actionsRef}
              item={current}
              layout="bar"
              onWordTrigger={setWordTrigger}
              onClose={() => undefined}
              onResolved={(outcome) => resolveCurrent(outcome)}
              onNextPaper={(status) => status === 'skipped' ? deferCurrent() : resolveCurrent(status)}
              onInteractionChange={handleInteraction}
              pagesShown={pagesShown}
            />
          </div>
        </article>
      </div>

      {fullscreen && papers.length > 0 && (
        <FullscreenViewer
          papers={papers}
          labels={paperLabels(t, papers)}
          selectedKey={selectedKey}
          onSelect={setPicked}
          onViewed={(url) => handlePaperShown(url, true)}
          onClose={() => setFullscreen(false)}
        />
      )}
    </section>
  )
}
