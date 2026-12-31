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
import { CheckCheck, SkipForward } from 'lucide-react'

import { DocumentState } from '@/components/books/DocumentState'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Kbd } from '@/components/ui/kbd'
import { api, type ApprovalLogItem } from '@/lib/api'
import {
  APPROVALS_LOG_PATH,
  approvalItemKey,
  fetchPendingSignatureRun,
  previousReturnFor,
} from '@/lib/approvals'
import { useAuth } from '@/lib/authContext'
import { purgePdfCaches } from '@/lib/pdfCachePurge'
import { scopedRoleOf } from '@/lib/scopedRole'
import { useShortcutAction } from '@/lib/useKeyboardShortcuts'
import { cn } from '@/lib/utils'
import { lostAccess } from '@/pages/employees/useScopedRead'
import {
  ApprovalPreviewActions,
  type ApprovalActionOutcome,
  type ApprovalPreviewActionsHandle,
} from './ApprovalPreviewActions'
import RecordPaperViewer from './RecordPaperViewer'
import { approvalItemPapers, defaultPaperKey, paperKey, type PaperKey } from './recordPapers'

type Outcome = ApprovalActionOutcome | 'unavailable'

const EMPTY_ITEMS: ApprovalLogItem[] = []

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
  const headingRef = useRef<HTMLHeadingElement>(null)
  const paperScrollRef = useRef<HTMLElement>(null)
  const focusNextRef = useRef(false)

  const queue = items.filter((item) => {
    const key = approvalItemKey(item)
    return outcomes[key] === undefined && !skipped.has(key)
  })
  const current = queue[0]
  const currentKey = current ? approvalItemKey(current) : undefined
  const processed = items.length - queue.length
  const position = current
    ? Math.max(1, items.findIndex((item) => approvalItemKey(item) === currentKey) + 1)
    : 0

  const detailQuery = useQuery({
    queryKey: ['books', 'detail', current?.book_id, current?.version_id ?? null],
    queryFn: () => api.getBook(current!.book_id, current!.version_id ?? undefined),
    enabled: current != null,
    meta: { dropOnRefusal: true },
  })
  // The next paper is not read ahead: opening a record marks its delivery as read.
  const accessLost = current != null && lostAccess(detailQuery.error)
  const previousReturn = accessLost ? null : previousReturnFor(detailQuery.data, current?.version_id, user?.id)

  // Closed to this person now: forget what the list and the viewer kept about it.
  useEffect(() => {
    if (!accessLost || !currentKey) return
    queryClient.setQueryData<ApprovalLogItem[]>(['approval-run', user?.id ?? 0], (list) =>
      list?.map((item) => approvalItemKey(item) === currentKey
        ? { ...item, subject: null, ref_number: '', document_id: null }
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

  // After advancing, put focus on the new paper's heading once it is rendered.
  useEffect(() => {
    if (!focusNextRef.current) return
    focusNextRef.current = false
    headingRef.current?.focus()
  }, [currentKey])

  useEffect(() => {
    const el = paperScrollRef.current
    if (el && typeof el.scrollTo === 'function') el.scrollTo({ top: 0 })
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
    focusNextRef.current = true
  }

  /** Asks first when typed text would be lost; waits while a decision is being sent. */
  function leaveBy(go: () => void): void {
    if (actionsRef.current) actionsRef.current.leave(go)
    else go()
  }

  function skipCurrent(): void {
    if (!currentKey || actionState.busy || actionState.formOpen) return
    leaveBy(() => {
      setSkipped((prev) => new Set(prev).add(currentKey))
      setActionState({ busy: false, formOpen: false })
      focusNextRef.current = true
    })
  }

  useShortcutAction('signConfirm', () => {
    if (!current || actionState.busy || actionState.formOpen) return false
    return actionsRef.current?.openSign() ?? false
  })
  useShortcutAction('returnDecision', () => {
    if (!current || actionState.busy || actionState.formOpen) return false
    return actionsRef.current?.openReturn() ?? false
  })
  useShortcutAction('laterDecision', () => {
    if (!current || actionState.busy || actionState.formOpen) return false
    skipCurrent()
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

  const goThroughAgain = (): void => {
    setSkipped(new Set())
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
        <div className="m-auto w-full max-w-lg rounded-lg border border-hairline bg-surface p-8 text-center">
          <CheckCheck className="mx-auto h-10 w-10 text-success" aria-hidden />
          <h1
            ref={headingRef}
            tabIndex={-1}
            className="mt-3 rounded-sm text-xl font-semibold text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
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
  return (
    <div className="flex h-full w-full flex-col overflow-hidden px-3 pb-2 pt-3 sm:px-6 sm:pt-5">
      <header className="mb-3 flex shrink-0 flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-[1.25em] font-bold tracking-tight text-foreground sm:text-[1.45em]">
            {t('books.approval.runTitle')}
          </h1>
          <p className="mt-0.5 text-[0.78em] text-muted-foreground tabular-nums sm:text-[0.8em]">
            {t('books.approval.runPaperOf', { current: position, total: items.length })}
          </p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={stopHere}
          disabled={actionState.busy}
        >
          {t('books.approval.runStop')}
        </Button>
      </header>

      <div
        className="mb-3 h-1.5 shrink-0 overflow-hidden rounded-full bg-surface-tinted"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={items.length}
        aria-valuenow={processed}
        aria-label={t('books.approval.runProgress')}
      >
        <div
          className="h-full bg-success transition-[inline-size] motion-reduce:transition-none"
          style={{ inlineSize: `${items.length ? (processed / items.length) * 100 : 0}%` }}
        />
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3 lg:grid lg:grid-cols-[minmax(0,1fr)_23rem] lg:items-start">
        <article
          ref={paperScrollRef}
          aria-label={paperHeading}
          className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-hairline bg-surface-tinted lg:h-full"
        >
          <div className="shrink-0 border-b border-hairline bg-surface px-3 py-2.5 sm:px-4">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <h2
                ref={headingRef}
                tabIndex={-1}
                dir="auto"
                className="min-w-0 break-words rounded-sm text-sm font-semibold text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
              >
                {paperHeading}
              </h2>
              {!accessLost && paperItem?.subject && (
                <span className="shrink-0 font-mono text-xs font-semibold text-primary">
                  <bdi dir="ltr">{paperItem.ref_number}</bdi>
                </span>
              )}
            </div>
          </div>
          {/* The viewer's toolbar is drawn for this dark ground, as in the preview dialog. */}
          <div className="flex min-h-0 flex-1 flex-col bg-[#0f131b] p-2 md:p-4">
            {accessLost ? null : detailQuery.isPending ? (
              <DocumentState kind="loading" className="min-h-[200px] text-white/80" />
            ) : papers.length > 0 ? (
              <RecordPaperViewer
                key={currentKey}
                papers={papers}
                selectedKey={selectedKey}
                onSelectKey={setPicked}
                mode="dialog"
                onPaperShown={handlePaperShown}
              />
            ) : (
              <DocumentState
                kind="empty"
                title={t('books.record.noDocument')}
                body=""
                className="min-h-[200px] text-white/80"
              />
            )}
          </div>
        </article>

        <aside
          className={cn(
            'flex max-h-[46dvh] shrink-0 flex-col overflow-y-auto rounded-lg border border-hairline bg-surface p-3 shadow-sm',
            'lg:max-h-full lg:shadow-none',
          )}
        >
          {previousReturn && (
            <section
              className="mb-3 rounded-md bg-caution-soft p-3 text-xs"
              aria-label={t('books.approval.runReturnedBefore')}
            >
              <h2 className="font-semibold text-foreground">
                {t('books.approval.runReturnedBefore')}
              </h2>
              {previousReturn.note && (
                <p className="mt-1 text-foreground">
                  <span className="font-medium">{t('books.approval.runReturnReason')}:</span>{' '}
                  <bdi>{previousReturn.note}</bdi>
                </p>
              )}
              {previousReturn.decidedAt && (
                <p className="mt-1 text-muted-foreground">
                  {t('books.approval.runReturnedOn', {
                    date: formatReturnDate(previousReturn.decidedAt, i18n.language),
                  })}
                </p>
              )}
            </section>
          )}

          <ApprovalPreviewActions
            key={currentKey}
            ref={actionsRef}
            item={current}
            onClose={() => undefined}
            onResolved={(outcome) => resolveCurrent(outcome)}
            onNextPaper={() => resolveCurrent('unavailable')}
            onInteractionChange={handleInteraction}
            pagesShown={pagesShown}
            className="max-h-none overflow-visible border-0 p-0"
          />

          <div className="mt-2 shrink-0 border-t border-hairline pt-2">
            <Button
              type="button"
              variant="secondary"
              className="w-full"
              onClick={skipCurrent}
              disabled={actionState.busy || actionState.formOpen}
            >
              <SkipForward className="h-4 w-4 rtl:-scale-x-100" aria-hidden />
              {t('books.approval.runLater')}
              <Kbd className="max-md:hidden">N</Kbd>
            </Button>
          </div>
        </aside>
      </div>
    </div>
  )
}
